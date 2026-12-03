import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, runInContext } from "node:vm";

async function page({ expires, verify, initialError, hidden = false } = {}) {
  let now = 1_000_000;
  const expiresAt = now + 60_000;
  const calls = [];
  const intervals = new Map();
  const listeners = new Map();
  const nodes = new Map();
  const element = () => ({
    hidden: true, disabled: false, textContent: "", className: "",
    children: Array.from({ length: 3 }, () => ({ classList: { add() {}, toggle() {} } })),
    addEventListener() {}, append() {},
  });
  const get = (id) => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  };
  const document = {
    visibilityState: hidden ? "hidden" : "visible", documentElement: {}, getElementById: get,
    addEventListener: (name, fn) => listeners.set(name, fn), createElement: element,
  };
  const tg = {
    initData: "verified-by-platform", initDataUnsafe: { user: { language_code: "en" } },
    ready() {}, expand() {},
    BiometricManager: { isBiometricAvailable: true, init(fn) { fn(); }, isInited: true },
    Serverless: {
      call(name, input, cb) {
        calls.push({ name, input });
        if (name === "getVerification") {
          if (initialError) cb(initialError);
          else cb(null, { token: "a".repeat(64), expiresAt, serverTime: now, locale: "en", chatTitle: "Test", demo: true });
        } else {
          const result = name === "expireVerification"
            ? (expires?.(now) ?? { expired: true, requestClosed: true, retryAt: 0, serverTime: now, expiresAt })
            : (verify?.() ?? { verified: true, admitted: true });
          Promise.resolve(result).then((value) => cb(null, value), (error) => cb(error));
        }
      },
    },
  };
  let intervalId = 0;
  const context = createContext({
    window: { Telegram: { WebApp: tg } }, document,
    location: { search: `?token=${"a".repeat(64)}` }, URLSearchParams,
    Date: class extends Date { static now() { return now; } },
    setInterval(fn) { intervals.set(++intervalId, fn); return intervalId; },
    clearInterval(id) { intervals.delete(id); },
  });
  const source = (await readFile("web/app.js", "utf8")).replace(/init\(\);\s*$/, "globalThis.ready = init();");
  runInContext(source, context);
  await context.ready;
  return {
    calls, intervals, document, get, expiresAt,
    advance(ms) { now += ms; },
    check: () => runInContext("checkExpiry()", context),
    submit: () => runInContext('submit("verifyDemo", {})', context),
    visibility: () => listeners.get("visibilitychange")(),
  };
}

const expiryCalls = (h) => h.calls.filter((call) => call.name === "expireVerification");

test("visible Mini App checks at expiry, disables verification and stops after closure", async () => {
  const h = await page();
  await h.check();
  assert.equal(expiryCalls(h).length, 0);
  h.advance(60_000);
  await h.check();
  assert.equal(expiryCalls(h).length, 1);
  assert.deepEqual(Object.keys(expiryCalls(h)[0].input), ["token"], "no client-provided expiry or user ID");
  assert.equal(h.get("verification").hidden, true);
  assert.equal(h.get("demo").disabled, true);
  assert.match(h.get("message").textContent, /request is closed/);
  assert.equal(h.intervals.size, 0);
  h.visibility();
  await h.check();
  assert.equal(expiryCalls(h).length, 1, "closed pages must not keep calling the server");
});

test("hidden Mini App waits until visible to check expiry", async () => {
  const h = await page();
  h.advance(60_000);
  h.document.visibilityState = "hidden";
  await h.check();
  assert.equal(expiryCalls(h).length, 0);
  h.document.visibilityState = "visible";
  await h.check();
  assert.equal(expiryCalls(h).length, 1);
});

test("client expiry retries respect server backoff and stop after three attempts", async () => {
  const h = await page({ expires: (now) => ({
    expired: true, requestClosed: false, retryAt: now + 90_000, serverTime: now, expiresAt: 1,
  }) });
  h.advance(60_000);
  await h.check();
  assert.match(h.get("message").textContent, /Waiting for Telegram/);
  h.advance(30_000);
  await h.check();
  assert.equal(expiryCalls(h).length, 1);
  h.advance(60_000);
  await h.check();
  assert.equal(expiryCalls(h).length, 2);
  h.advance(90_000);
  await h.check();
  h.advance(90_000);
  await h.check();
  assert.equal(expiryCalls(h).length, 3);
  assert.equal(h.intervals.size, 0);
});

test("server expiry result overrides a premature client deadline", async () => {
  const h = await page({ expires: (now) => ({
    expired: false, requestClosed: true, retryAt: 0, serverTime: now, expiresAt: now + 60_000,
  }) });
  h.advance(60_000);
  await h.check();
  assert.equal(h.get("demo").disabled, false);
  assert.equal(h.get("verification").hidden, false);
  await h.check();
  assert.equal(expiryCalls(h).length, 1);
  h.advance(60_000);
  await h.check();
  assert.equal(expiryCalls(h).length, 2, "a demo's request_closed flag must not stop its future expiry check");
  for (let i = 0; i < 3; i += 1) {
    h.advance(60_000);
    await h.check();
  }
  assert.equal(expiryCalls(h).length, 5, "early checks must not consume the real expiry retry budget");
});

test("expiry checks never interrupt an active verification or an approved screen", async () => {
  let complete;
  const verification = new Promise((resolve) => { complete = resolve; });
  const h = await page({ verify: () => verification });
  const submission = h.submit();
  h.advance(60_000);
  await h.check();
  assert.equal(expiryCalls(h).length, 0);
  complete({ verified: true, admitted: true });
  await submission;
  await h.check();
  assert.equal(h.get("success").hidden, false);
  assert.equal(h.get("success-title").textContent, "Admission approved");
  assert.equal(h.get("continue").textContent, "Back to Telegram");
  assert.equal(h.intervals.size, 0);
  assert.equal(expiryCalls(h).length, 0);
});

test("an expired link first loaded while hidden is checked on return to foreground", async () => {
  const h = await page({ hidden: true, initialError: { parameters: { code: "EXPIRED" } } });
  assert.equal(expiryCalls(h).length, 0);
  h.document.visibilityState = "visible";
  h.visibility();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(expiryCalls(h).length, 1);
  assert.match(h.get("message").textContent, /request is closed/);
});
