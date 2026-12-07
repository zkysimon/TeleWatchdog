import { db, EndpointError, fetch } from "sdk";
import { getConfig, hasAi, hasTurnstile, OPERATION_LEASE_MS } from "./config.js";
import { findChallenge, storeBiometric } from "./store.js";
import { approveRequest, isChatMember } from "./admission.js";
import { runMaintenance } from "./maintenance.js";
import { sha256, bytesToHex, utf8ToBytes } from "./vendor/hash.js";

export function fail(code) {
  throw new EndpointError(code, { code });
}

export function caller(ctx) {
  const id = ctx?.initData?.user?.id;
  if (!Number.isSafeInteger(id) || id <= 0) fail("UNAUTHORIZED");
  return id;
}

export async function authorizedRecord(input, ctx) {
  const record = await findChallenge(input?.token);
  const userId = caller(ctx);
  if (!record || record.user_id !== userId) fail("INVALID_TOKEN");
  return record;
}

function completedResult(record) {
  if (record.status !== "admitted") return null;
  return { verified: true, admitted: true, demo: record.kind === "demo" };
}

export async function getVerification(input, ctx) {
  const userId = caller(ctx);
  if (!input?.token) {
    const records = await db.all(`SELECT token, chat_title, kind, status FROM pending_joins
      WHERE user_id=:user AND (status='admitted' OR (status='pending' AND expires_at>:now))
      ORDER BY created_at DESC LIMIT 10`, {
      ":user": userId, ":now": Date.now(),
    });
    return { entries: records.map((r) => ({ token: r.token, chatTitle: r.chat_title, demo: r.kind === "demo", admitted: r.status === "admitted" })) };
  }
  const record = await authorizedRecord(input, ctx);
  const result = completedResult(record);
  if (!result) {
    if (record.expires_at <= Date.now()) fail("EXPIRED");
    if (record.status === "failed") fail("REQUEST_FAILED");
    if (["preparing", "reviewing"].includes(record.status)) fail("PREPARING");
    if (["expired", "declining"].includes(record.status)) fail("EXPIRED");
  }
  const config = await getConfig();
  return {
    token: record.token,
    chatTitle: record.chat_title,
    displayName: record.display_name,
    locale: record.locale,
    demo: record.kind === "demo",
    expiresAt: record.expires_at,
    serverTime: Date.now(),
    turnstileSiteKey: hasTurnstile(config) ? config.TURNSTILE_SITE_KEY : null,
    aiEnabled: hasAi(config),
    ...result,
  };
}

// The visible Mini App can offer one more wake-up at its deadline. Never trust
// the client's clock or let it close a request before the server-side expiry.
export async function expireVerification(input, ctx) {
  let record = await authorizedRecord(input, ctx);
  const complete = completedResult(record);
  if (complete) return complete;
  if (record.expires_at <= Date.now()) {
    await runMaintenance({ limit: 3, token: record.token });
    record = await authorizedRecord(input, ctx);
  }
  const pause = await db.get("SELECT value FROM settings WHERE key='decline_pause_until'");
  const leaseUntil = ["preparing", "reviewing", "verifying", "approving", "declining", "reconciling"].includes(record.status)
    ? record.updated_at + OPERATION_LEASE_MS : 0;
  return {
    expired: record.expires_at <= Date.now(),
    requestClosed: Boolean(record.request_closed),
    retryAt: Math.max(record.cleanup_retry_at, Number(pause?.value) || 0, leaseUntil),
    expiresAt: record.expires_at,
    serverTime: Date.now(),
    ...completedResult(record),
  };
}

async function verifyAndComplete(input, ctx, validate) {
  const record = await authorizedRecord(input, ctx);
  const complete = completedResult(record);
  if (complete) return complete;
  const now = Date.now();
  if (record.expires_at <= now) fail("EXPIRED");
  if (record.status === "failed") fail("REQUEST_FAILED");
  if (["expired", "declining"].includes(record.status)) fail("EXPIRED");
  if (["preparing", "reviewing"].includes(record.status)) fail("PREPARING");
  const owner = Math.max(now, record.updated_at + 1);
  const lock = await db.run(`UPDATE pending_joins SET status='verifying', updated_at=:now
    WHERE token=:token AND expires_at>:now AND updated_at=:previous
      AND (status='pending' OR (status IN ('verifying','approving') AND updated_at<:stale))`, {
    ":token": record.token, ":now": owner, ":previous": record.updated_at, ":stale": now - OPERATION_LEASE_MS,
  });
  if (!lock.rowsAffected) fail("IN_PROGRESS");
  record.updated_at = owner;
  try {
    await validate(record);
    if (record.expires_at <= Date.now()) fail("EXPIRED");
    if (record.kind === "demo") {
      const completed = await db.run("UPDATE pending_joins SET status='admitted', request_closed=1, updated_at=:now WHERE token=:token AND status='verifying' AND updated_at=:owner", {
        ":token": record.token, ":now": Math.max(Date.now(), owner + 1), ":owner": owner,
      });
      if (!completed.rowsAffected) fail("IN_PROGRESS");
      return { verified: true, admitted: true, demo: true };
    }
    const result = await approveRequest(record);
    if (result === "admitted") return { verified: true, admitted: true };
    if (result === "processing") fail("IN_PROGRESS");
    // approveRequest already checked membership while holding its lease. Never
    // perform another unguarded lookup after releasing ownership of this token.
    fail("REQUEST_GONE");
  } catch (error) {
    await db.run("UPDATE pending_joins SET status=:status, updated_at=:now WHERE token=:token AND status='verifying' AND updated_at=:owner", {
      ":token": record.token, ":now": Math.max(Date.now(), owner + 1), ":owner": owner,
      ":status": record.status === "approving" ? "approving" : "pending",
    });
    throw error;
  }
}

export async function verifyTurnstile(input, ctx) {
  return await verifyAndComplete(input, ctx, async () => {
    const config = await getConfig();
    if (!hasTurnstile(config)) fail("TURNSTILE_NOT_CONFIGURED");
    if (typeof input.turnstileToken !== "string" || !input.turnstileToken.length || input.turnstileToken.length > 2048) fail("TURNSTILE_FAILED");
    let data;
    try {
      const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
        method: "POST",
        body: fetch.body.form({ secret: config.TURNSTILE_SECRET, response: input.turnstileToken }),
      });
      if (!response.ok) fail("TURNSTILE_FAILED");
      data = await response.json();
    } catch {
      fail("TURNSTILE_FAILED");
    }
    if (data?.success !== true || data.action !== "join" || data.hostname !== config.TURNSTILE_HOSTNAME) fail("TURNSTILE_FAILED");
  });
}

function digest(text) {
  return bytesToHex(sha256(utf8ToBytes(text)));
}

function equal(left, right) {
  let different = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) different |= (left.charCodeAt(i) || 0) ^ (right.charCodeAt(i) || 0);
  return different === 0;
}

export async function verifyBiometric(input, ctx) {
  return await verifyAndComplete(input, ctx, async (record) => {
    if (typeof input.deviceId !== "string" || !input.deviceId.length || input.deviceId.length > 256
      || typeof input.biometricToken !== "string" || input.biometricToken.length < 32 || input.biometricToken.length > 4096
      || !["auth", "enroll"].includes(input.mode)) fail("INVALID_BIOMETRIC_TOKEN");
    const key = `${record.kind === "demo" ? "demo:" : ""}${record.user_id}:${digest(input.deviceId)}`;
    const hash = digest(`${record.user_id}\n${input.deviceId}\n${input.biometricToken}`);
    const previous = await db.get("SELECT * FROM biometric_credentials WHERE key=:key", { ":key": key });
    if (input.mode === "auth") {
      if (!previous || previous.expires_at <= Date.now()) fail("BIOMETRIC_NOT_ENROLLED");
      if (!equal(previous.token_hash, hash)) fail("INVALID_BIOMETRIC_TOKEN");
    }
    await storeBiometric(key, hash);
  });
}

export async function verifyDemo(input, ctx) {
  return await verifyAndComplete(input, ctx, async (record) => {
    if (record.kind !== "demo") fail("DEMO_ONLY");
  });
}

// Compatibility endpoint: reconcile admission only when membership is confirmed.
// It must never approve an unverified request: this endpoint is reachable by the
// applicant themselves, so approving a `pending` record would skip verification.
export async function confirmAdmission(input, ctx) {
  const record = await authorizedRecord(input, ctx);
  if (record.kind === "demo") fail("REAL_REQUEST_REQUIRED");
  if (record.status === "admitted") return { verified: true, admitted: true };
  if (record.expires_at <= Date.now()) fail("EXPIRED");
  if (["approving", "verifying", "declining", "reconciling"].includes(record.status)) fail("IN_PROGRESS");
  if (await isChatMember(record.chat_id, record.user_id)) {
    const completed = await db.run(`UPDATE pending_joins SET status='admitted', request_closed=1, updated_at=:now
      WHERE token=:token AND status=:status AND updated_at=:owner AND expires_at>:now`, {
      ":token": record.token, ":now": Date.now(), ":status": record.status, ":owner": record.updated_at,
    });
    if (!completed.rowsAffected) {
      const current = await authorizedRecord(input, ctx);
      if (current.status !== "admitted") fail("IN_PROGRESS");
    }
    return { verified: true, admitted: true };
  }
  fail("VERIFICATION_REQUIRED");
}
