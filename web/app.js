const tg = window.Telegram?.WebApp;
const $ = (id) => document.getElementById(id);
let locale = tg?.initDataUnsafe?.user?.language_code?.startsWith("zh") ? "zh" : "en";
let token = new URLSearchParams(location.search).get("token") || tg?.initDataUnsafe?.start_param || "";
let record;
let busy = false;
let widgetId;
let clock;
let grant;
let enrollNext = false;
let serverOffset = 0;
let admissionCheck = false;
let expired = false;
let expiryCheck = false;
let expiryAttempts = 0;
let expiryRetryAt = 0;
let expiryPending = false;

const messages = {
  zh: {
    title: "入群验证", loading: "正在连接 Telegram…", verify: "选择验证方式", bio: "使用系统生物识别", face: "使用 Face ID 验证", finger: "使用指纹验证",
    unavailable: "当前设备不支持生物识别", unsupported: "请在支持指纹或面容识别的 Telegram 手机客户端打开。",
    bioNote: "首次使用会保存随机凭据，并要求一次指纹或面容认证。不会读取或上传生物特征。",
    instruction: "完成下方验证后，会自动批准你这一次入群申请。", demo: "演示：完成验证", demoNotice: "独立测试模式：不会批准或拒绝任何真实入群申请。",
    noTurnstile: "Turnstile 尚未配置。真实申请请使用系统生物识别。", verifyBusy: "正在验证…", verified: "验证通过，正在批准入群", continue: "返回 Telegram", continueDetail: "验证已通过，正在批准你这一次入群申请。通常几秒内完成。",
    confirmAdmission: "刷新入群状态", checkingAdmission: "正在批准入群…", waitingAdmission: "尚未批准。你的入群申请可能已被管理员处理。请向机器人重新申请加入。", admissionProcessing: "正在批准入群，请稍后重试。",
    demoDetail: "验证流程测试成功。真实入群时，验证后会直接批准你这—次申请。", demoContinue: "返回 Telegram（演示）", demoClicked: "这是演示，不会批准任何真实申请。",
    admitted: "已批准入群", admittedDetail: "你已通过审核。请返回 Telegram 打开群组。", close: "返回 Telegram",
    empty: "没有待验证记录。请回到机器人发送 /test，或先申请加入受保护的群组。", browser: "请从 Telegram 机器人发来的验证按钮打开此页面。", failed: "验证失败，请重试。", turnstile: "Turnstile 人机验证",
    expiry: "入群资格剩余", expiredTitle: "验证已超时", expiredClosed: "验证已超时，本次申请已关闭。需要入群时，请重新申请。", expiryWaiting: "验证已超时，正在等待 Telegram 关闭申请。若仍显示待审，请稍后再试或联系群管理员。", setup: "正在准备验证入口，请稍后重新打开。", denied: "生物识别未通过或权限被拒绝。", reenroll: "本机凭据需要重新初始化，请再次点击生物识别按钮。", network: "连接失败，请重试。",
    errors: { INVALID_TOKEN: "链接无效或不属于当前账号。", EXPIRED: "验证已超时，请重新申请入群。", PREPARING: "验证入口正在准备，请稍后重新打开。", IN_PROGRESS: "正在处理验证，请稍后重试。", REQUEST_FAILED: "无法发送验证入口，请重新申请入群。", REQUEST_GONE: "你的入群申请已不存在。请重新申请加入。", VERIFICATION_REQUIRED: "请先完成验证。", TURNSTILE_FAILED: "人机验证失败，请重试。", TURNSTILE_NOT_CONFIGURED: "尚未配置 Turnstile。", DEMO_ONLY: "演示功能不能用于真实入群。", REAL_REQUEST_REQUIRED: "演示模式不处理真实入群。", UNAUTHORIZED: "请从 Telegram 重新打开。", INVALID_BIOMETRIC_TOKEN: "生物识别凭据不匹配，请重新初始化。" },
  },
  en: {
    title: "Verify to join", loading: "Connecting to Telegram…", verify: "Choose verification", bio: "Verify with biometrics", face: "Verify with Face ID", finger: "Verify with fingerprint",
    unavailable: "Biometrics unavailable", unsupported: "Open in the Telegram mobile app on a device with fingerprint or face recognition.",
    bioNote: "First use saves a random credential and requires fingerprint or face authentication. No biometric data is read or uploaded.",
    instruction: "Complete the verification below and your join request is approved automatically.", demo: "Demo: complete verification", demoNotice: "Standalone demo: no real join request will be approved or declined.",
    noTurnstile: "Turnstile is not configured. Use biometrics for real join requests.", verifyBusy: "Verifying…", verified: "Verified — approving admission", continue: "Back to Telegram", continueDetail: "Verification passed. Your original join request is being approved now — usually within seconds.",
    confirmAdmission: "Refresh admission", checkingAdmission: "Approving admission…", waitingAdmission: "Not approved yet. Your join request may already have been handled by an admin. Please request to join again from the bot.", admissionProcessing: "Approval is in progress. Please retry shortly.",
    demoDetail: "The verification flow works. For a real request, verification approves that same join request.", demoContinue: "Back to Telegram (demo)", demoClicked: "This is a demo. No real request is approved.",
    admitted: "Admission approved", admittedDetail: "You passed review. Return to Telegram and open your group.", close: "Back to Telegram",
    empty: "No pending verification. Send /test to the bot, or request to join a protected group first.", browser: "Please open this page using the verification button in Telegram.", failed: "Verification failed. Please retry.", turnstile: "Turnstile verification",
    expiry: "Admission valid for", expiredTitle: "Verification expired", expiredClosed: "Verification expired and this request is closed. Request to join again when ready.", expiryWaiting: "Verification expired. Waiting for Telegram to close the request. If it still appears pending, try later or contact a group admin.", setup: "Preparing verification. Please reopen shortly.", denied: "Biometric authentication failed or permission was denied.", reenroll: "Your device credential needs initialization. Tap biometrics again.", network: "Connection failed. Please retry.",
    errors: { INVALID_TOKEN: "This link is invalid or belongs to another account.", EXPIRED: "Verification expired. Please request to join again.", PREPARING: "Preparing verification. Please reopen shortly.", IN_PROGRESS: "Verification is in progress. Please retry shortly.", REQUEST_FAILED: "Could not send the verification prompt. Please request to join again.", REQUEST_GONE: "Your join request no longer exists. Please request to join again.", VERIFICATION_REQUIRED: "Complete verification first.", TURNSTILE_FAILED: "Human verification failed. Please retry.", TURNSTILE_NOT_CONFIGURED: "Turnstile is not configured.", DEMO_ONLY: "The demo cannot admit real applicants.", REAL_REQUEST_REQUIRED: "The demo cannot confirm real admission.", UNAUTHORIZED: "Please reopen from Telegram.", INVALID_BIOMETRIC_TOKEN: "Biometric credential mismatch. Please initialize it again." },
  },
};
const text = (key) => messages[locale][key];

function show(message, error = false) {
  $("message").textContent = message;
  $("message").className = error ? "error" : "";
  $("message").hidden = false;
}

function call(name, input = {}) {
  return new Promise((resolve, reject) => {
    tg.Serverless.call(name, input, (error, result) => error ? reject(error) : resolve(result));
  });
}

function errorMessage(error) {
  return messages[locale].errors[error.parameters?.code] || text("network");
}

function setBusy(value) {
  busy = value;
  $("demo").disabled = value || expired;
  $("biometric").disabled = value || expired || !tg?.BiometricManager?.isBiometricAvailable;
}

async function submit(endpoint, input) {
  if (busy || expired) return;
  setBusy(true);
  show(text("verifyBusy"));
  try {
    done(await call(endpoint, { token, ...input }));
  } catch (error) {
    if (["BIOMETRIC_NOT_ENROLLED", "INVALID_BIOMETRIC_TOKEN"].includes(error.parameters?.code)) {
      enrollNext = true;
      show(text("reenroll"), true);
    } else show(errorMessage(error), true);
    if (widgetId !== undefined && window.turnstile) window.turnstile.reset(widgetId);
  } finally {
    setBusy(false);
  }
}

function done(result) {
  grant = result;
  clearInterval(clock);
  $("verification").hidden = true;
  $("message").hidden = true;
  $("notice").hidden = true;
  $("success").hidden = false;
  $("subtitle").textContent = result.admitted ? text("admitted") : text("verified");
  $("success-title").textContent = result.admitted ? text("admitted") : text("verified");
  $("success-detail").textContent = result.demo ? text("demoDetail") : result.admitted ? text("admittedDetail") : text("continueDetail");
  $("continue").textContent = result.demo ? text("demoContinue") : text("close");
  $("steps").children[1].classList.add("active");
  $("steps").children[2].classList.toggle("active", Boolean(result.admitted));
  $("confirm-admission").textContent = text("confirmAdmission");
  $("confirm-admission").hidden = Boolean(result.demo || result.admitted);
  // Admission is already complete on this screen; a countdown is meaningless.
  $("grant-expiry").hidden = true;
  if (tg.MainButton) {
    tg.MainButton.setText(result.demo ? text("demoContinue") : text("close"));
    tg.MainButton.show();
  }
}

function continueToGroup() {
  if (!grant) return tg.close();
  if (grant.demo) return show(text("demoClicked"));
  if (grant.admitted) return tg.close();
  confirmAdmission();
}

async function confirmAdmission() {
  if (!grant || grant.demo || grant.admitted || admissionCheck) return;
  admissionCheck = true;
  $("confirm-admission").disabled = true;
  show(text("checkingAdmission"));
  try {
    done(await call("confirmAdmission", { token }));
  } catch (error) {
    show(errorMessage(error), true);
  } finally {
    admissionCheck = false;
    $("confirm-admission").disabled = false;
  }
}

function countdown(expiresAt, target, prefix = "") {
  clearInterval(clock);
  const tick = () => {
    const seconds = Math.max(0, Math.ceil((expiresAt - Date.now() - serverOffset) / 1000));
    target.textContent = `${prefix} ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`.trim();
    if (!seconds) checkExpiry();
  };
  tick();
  clock = setInterval(tick, 1000);
}

async function checkExpiry() {
  if (!token || grant || busy || expiryCheck || (expired && record?.requestClosed) || expiryAttempts >= 3
    || document.visibilityState === "hidden" || Date.now() < expiryRetryAt
    || (record && record.expiresAt > Date.now() + serverOffset)) return;
  expiryCheck = true;
  expiryAttempts += 1;
  expiryRetryAt = Date.now() + 30_000;
  expired = true;
  setBusy(false);
  try {
    const result = await call("expireVerification", { token });
    if (result.admitted) return done(result);
    serverOffset = result.serverTime - Date.now();
    record = { ...record, expiresAt: result.expiresAt, requestClosed: result.requestClosed };
    if (!result.expired) {
      expired = false;
      expiryAttempts = 0;
      expiryRetryAt = 0;
      expiryPending = false;
      setBusy(false);
      countdown(record.expiresAt, $("countdown"));
      return;
    }
    $("verification").hidden = true;
    $("notice").hidden = true;
    $("subtitle").textContent = text("expiredTitle");
    show(text(result.requestClosed ? "expiredClosed" : "expiryWaiting"), true);
    if (result.requestClosed) clearInterval(clock);
    else {
      expiryRetryAt = Date.now() + Math.max(30_000, result.retryAt - result.serverTime);
      countdown(record.expiresAt, $("countdown"));
    }
  } catch (error) {
    show(errorMessage(error), true);
    if (["INVALID_TOKEN", "UNAUTHORIZED"].includes(error.parameters?.code)) expiryAttempts = 3;
    else if (!clock) clock = setInterval(() => checkExpiry(), 1000);
  } finally {
    expiryCheck = false;
    if (expiryAttempts >= 3) clearInterval(clock);
  }
}

function initBiometric() {
  const bm = tg.BiometricManager;
  $("biometric-note").textContent = text("bioNote");
  if (!bm) return bioUnavailable();
  bm.init(() => {
    if (!bm.isInited || !bm.isBiometricAvailable) return bioUnavailable();
    $("biometric").textContent = bm.biometricType === "face" ? text("face") : bm.biometricType === "finger" ? text("finger") : text("bio");
    $("biometric").disabled = busy || expired;
  });
}

function bioUnavailable() {
  $("biometric").textContent = text("unavailable");
  $("biometric").disabled = true;
  $("biometric-note").textContent = text("unsupported");
}

function biometric() {
  if (busy || expired) return;
  const bm = tg.BiometricManager;
  if (!bm?.isBiometricAvailable || !bm.deviceId) return bioUnavailable();
  const auth = (mode) => bm.authenticate({ reason: text("bio") }, (ok, biometricToken) => {
    if (!ok || !biometricToken) return show(text("denied"), true);
    enrollNext = false;
    submit("verifyBiometric", { mode, biometricToken, deviceId: bm.deviceId });
  });
  const start = () => {
    if (bm.isBiometricTokenSaved && !enrollNext) return auth("auth");
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const value = [...bytes].map((n) => n.toString(16).padStart(2, "0")).join("");
    bm.updateBiometricToken(value, (ok) => {
      if (!ok) return show(text("failed"), true);
      auth("enroll");
    });
  };
  if (bm.isAccessGranted) start();
  else bm.requestAccess({ reason: text("bio") }, (ok) => ok ? start() : show(text("denied"), true));
}

function initTurnstile(sitekey) {
  if (!sitekey) return;
  $("turnstile-section").hidden = false;
  const script = document.createElement("script");
  script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
  script.onload = () => {
    widgetId = window.turnstile.render("#turnstile", {
      sitekey, action: "join", language: locale === "zh" ? "zh-cn" : "en", theme: tg.colorScheme === "light" ? "light" : "dark", size: "flexible",
      callback: (turnstileToken) => submit("verifyTurnstile", { turnstileToken }),
      "error-callback": () => { show(messages[locale].errors.TURNSTILE_FAILED, true); },
    });
  };
  script.onerror = () => show(text("network"), true);
  document.head.append(script);
}

async function init() {
  $("title").textContent = text("title");
  $("subtitle").textContent = text("loading");
  if (!tg?.initData || !tg.Serverless?.call) {
    $("subtitle").textContent = text("browser");
    return;
  }
  tg.ready();
  tg.expand();
  try {
    record = await call("getVerification", token ? { token } : {});
    if (record.entries) {
      $("subtitle").textContent = record.entries.length ? text("verify") : text("empty");
      $("choices").hidden = false;
      for (const entry of record.entries) {
        const button = document.createElement("button");
        button.className = "button secondary";
        button.textContent = entry.chatTitle;
        button.onclick = () => {
          token = entry.token;
          expired = false;
          expiryAttempts = 0;
          expiryRetryAt = 0;
          record = undefined;
          $("choices").hidden = true;
          init();
        };
        $("choices").append(button);
      }
      return;
    }
    locale = record.locale;
    serverOffset = record.serverTime - Date.now();
    document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
    $("title").textContent = record.chatTitle;
    $("subtitle").textContent = text("instruction");
    $("method-title").textContent = text("verify");
    $("demo").textContent = text("demo");
    $("turnstile-label").textContent = text("turnstile");
    $("steps").innerHTML = locale === "zh" ? '<span class="active">01 验证</span><span>02 自动批准</span><span>03 入群</span>' : '<span class="active">01 Verify</span><span>02 Approve</span><span>03 Join</span>';
    if (record.verified) return done(record);
    $("verification").hidden = false;
    if (record.demo || !record.turnstileSiteKey) {
      $("notice").textContent = record.demo ? text("demoNotice") : text("noTurnstile");
      $("notice").hidden = false;
    }
    $("demo").hidden = !record.demo;
    countdown(record.expiresAt, $("countdown"));
    initBiometric();
    initTurnstile(record.turnstileSiteKey);
  } catch (error) {
    $("subtitle").textContent = errorMessage(error);
    show(errorMessage(error), true);
    if (error.parameters?.code === "EXPIRED") {
      expiryPending = true;
      await checkExpiry();
    }
  }
}

$("biometric").addEventListener("click", biometric);
$("demo").addEventListener("click", () => submit("verifyDemo", {}));
$("continue").addEventListener("click", continueToGroup);
$("confirm-admission").addEventListener("click", () => confirmAdmission());
tg?.MainButton?.onClick(continueToGroup);
document.addEventListener("visibilitychange", () => {
  if (!grant && (expiryPending || (record && record.expiresAt <= Date.now() + serverOffset))) checkExpiry();
});
init();
