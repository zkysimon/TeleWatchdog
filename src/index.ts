type RiskLevel = "high";
type PendingStatus = "pending" | "declined";
type VerificationMethod = "turnstile" | "biometric";

interface Env {
  PENDING_JOINS: KVNamespace;
  BOT_TOKEN: string;
  TG_WEBHOOK_SECRET: string;
  AI_BASE_URL: string;
  AI_API_KEY: string;
  TURNSTILE_SECRET: string;
  TURNSTILE_SITE_KEY: string;
  AI_MODEL?: string;
  VERIFICATION_ORIGIN?: string;
}

interface TelegramUpdate {
  update_id: number;
  chat_join_request?: TelegramJoinRequest;
}

interface TelegramJoinRequest {
  chat: {
    id: number;
    title: string;
    username?: string;
  };
  from: {
    id: number;
    is_bot: boolean;
    first_name: string;
    last_name?: string;
    username?: string;
    language_code?: string;
  };
  user_chat_id: number;
  date: number;
  bio?: string;
}

interface TelegramApiResponse<T> {
  ok: boolean;
  result: T;
  description?: string;
}

interface AiReview {
  decision: "challenge" | "reject";
}

interface PendingJoinRecord {
  token: string;
  chatId: number;
  chatTitle: string;
  chatUsername?: string;
  userId: number;
  userChatId: number;
  displayName: string;
  username?: string;
  bio?: string;
  hasAvatar: boolean;
  localReasons: string[];
  riskLevel: RiskLevel;
  status: PendingStatus;
  createdAt: number;
  expiresAt: number;
  locale: Locale;
  verificationMethod?: VerificationMethod;
  verifyMessageId?: number;
}

interface RequestContext {
  env: Env;
  request: Request;
}

const JOIN_PREFIX = "join:";
const ACTIVE_PREFIX = "active:";
const REJECT_PREFIX = "reject:";
const BIOMETRIC_PREFIX = "bio:";
const CHALLENGE_TTL_MS = 10 * 60 * 1000;
const RECORD_TTL_SECONDS = 30 * 60;
const REJECT_TTL_SECONDS = 60 * 60;
const REJECT_BAN_THRESHOLD = 5;
const BIOMETRIC_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60;
const INIT_DATA_MAX_AGE_SECONDS = 10 * 60;
type Locale = "zh" | "en";

interface BiometricCredentialRecord {
  userId: number;
  deviceId: string;
  tokenHash: string;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    try {
      const url = new URL(request.url);

      if (request.method === "GET" && url.pathname === "/") {
        return json({ ok: true, service: "telegram-join-guard" });
      }

      if (request.method === "POST" && url.pathname === "/telegram/webhook") {
        try {
          return await handleTelegramWebhook({ env, request });
        } catch (error) {
          console.error("webhook handler failed", error);
          return json({ ok: true, error: error instanceof Error ? error.message : "internal_error" });
        }
      }

      if (request.method === "GET" && url.pathname === "/verify") {
        return await handleVerifyPage({ env, request });
      }

      if (request.method === "POST" && url.pathname === "/api/verify/turnstile") {
        return await handleTurnstileVerification({ env, request });
      }

      if (request.method === "POST" && url.pathname === "/api/verify/biometric") {
        return await handleBiometricVerification({ env, request });
      }

      return new Response("Not Found", { status: 404 });
    } catch (error) {
      return handleError(error);
    }
  },

  async scheduled(controller, env): Promise<void> {
    await processExpiredRequests(env, controller.scheduledTime ?? Date.now());
  },
} satisfies ExportedHandler<Env>;

async function handleTelegramWebhook({ env, request }: RequestContext): Promise<Response> {
  verifyTelegramSecret(request, env);

  const update = (await request.json()) as TelegramUpdate;
  if (!update.chat_join_request) {
    console.log("ignored update", { updateId: update.update_id, hasJoinRequest: false });
    return json({ ok: true, ignored: true });
  }

  const join = update.chat_join_request;
  console.log("join request received", {
    updateId: update.update_id,
    chatId: join.chat.id,
    userId: join.from.id,
    username: join.from.username ?? null,
  });

  if (join.from.is_bot) {
    await declineJoinRequest(env, join.chat.id, join.from.id);
    console.log("join request declined", { chatId: join.chat.id, userId: join.from.id, reason: "bot_account" });
    return json({ ok: true, declined: true, reason: "bot_account" });
  }

  const displayName = [join.from.first_name, join.from.last_name].filter(Boolean).join(" ").trim();
  const avatar = await safelyFetchAvatarForUser(env, join.from.id);
  const hasAvatar = Boolean(avatar);
  const hasBio = Boolean(join.bio?.trim());
  const now = Date.now();
  const locale = detectLocale(join.from.language_code);

  if (!hasAvatar || !hasBio) {
    const localReasons = [
      ...(hasAvatar ? [] : ["missing avatar"]),
      ...(hasBio ? [] : ["missing bio"]),
    ];

    const token = crypto.randomUUID();
    const record: PendingJoinRecord = {
      token,
      chatId: join.chat.id,
      chatTitle: join.chat.title,
      chatUsername: join.chat.username,
      userId: join.from.id,
      userChatId: join.user_chat_id,
      displayName,
      username: join.from.username,
      bio: join.bio,
      hasAvatar,
      localReasons,
      riskLevel: "high",
      status: "pending",
      createdAt: now,
      expiresAt: now + CHALLENGE_TTL_MS,
      locale,
    };

    return await sendChallengeOrDecline(env, request, record, {
      source: "missing_profile_fields",
      hasBio,
    });
  }

  const aiReview = await safelyReviewWithAi(env, {
    displayName,
    bio: join.bio!,
    avatarBase64: avatar!.base64,
    avatarMimeType: avatar!.mimeType,
  });

  if (!aiReview) {
    const token = crypto.randomUUID();
    const record: PendingJoinRecord = {
      token,
      chatId: join.chat.id,
      chatTitle: join.chat.title,
      chatUsername: join.chat.username,
      userId: join.from.id,
      userChatId: join.user_chat_id,
      displayName,
      username: join.from.username,
      bio: join.bio,
      hasAvatar: true,
      localReasons: ["ai review unavailable"],
      riskLevel: "high",
      status: "pending",
      createdAt: now,
      expiresAt: now + CHALLENGE_TTL_MS,
      locale,
    };

    return await sendChallengeOrDecline(env, request, record, {
      source: "ai_unavailable",
      hasBio,
    });
  }

  if (aiReview.decision === "reject") {
    await rejectOrBanJoinRequest(env, join.chat.id, join.from.id, "ai_reject");
    console.log("join request rejected", { chatId: join.chat.id, userId: join.from.id, source: "ai_reject" });
    return json({ ok: true, decision: "rejected" });
  }

  const risk: RiskLevel = "high";

  const token = crypto.randomUUID();
  const record: PendingJoinRecord = {
    token,
    chatId: join.chat.id,
    chatTitle: join.chat.title,
    chatUsername: join.chat.username,
    userId: join.from.id,
    userChatId: join.user_chat_id,
    displayName,
    username: join.from.username,
    bio: join.bio,
    hasAvatar: true,
    localReasons: [],
    riskLevel: risk,
    status: "pending",
    createdAt: now,
    expiresAt: now + CHALLENGE_TTL_MS,
    locale,
  };

  return await sendChallengeOrDecline(env, request, record, {
    source: "ai_challenge",
  });
}

async function handleVerifyPage({ env, request }: RequestContext): Promise<Response> {
  const url = new URL(request.url);
  const token = url.searchParams.get("token");
  if (!token) {
    return new Response("Missing token", { status: 400 });
  }

  const record = await getPendingRecord(env, token);
  if (!record || record.status !== "pending") {
    return html(renderStatusPage(t("en", "invalidLink"), "en"), 404);
  }

  if (record.expiresAt <= Date.now()) {
    return html(renderStatusPage(t(record.locale, "expiredLink"), record.locale), 410);
  }

  return html(renderVerifyPage(record, env.TURNSTILE_SITE_KEY));
}

async function handleTurnstileVerification({ env, request }: RequestContext): Promise<Response> {
  const body = (await request.json()) as {
    token?: string;
    turnstileToken?: string;
    initData?: string;
  };
  if (!body.token || !body.turnstileToken || !body.initData) {
    return json({ ok: false, error: "missing_fields" }, 400);
  }

  const record = await getPendingRecord(env, body.token);
  if (!record || record.status !== "pending") {
    return json({ ok: false, error: "invalid_token" }, 404);
  }

  if (record.expiresAt <= Date.now()) {
    return json({ ok: false, error: "expired" }, 410);
  }

  await verifyTelegramWebAppInitData(env, body.initData, record.userId);
  await verifyTurnstile(env, request, body.turnstileToken);
  await finalizeVerification(env, record, "turnstile");
  console.log("verification approved", { chatId: record.chatId, userId: record.userId, method: "turnstile" });

  return json({ ok: true, approved: true });
}

async function handleBiometricVerification({ env, request }: RequestContext): Promise<Response> {
  const body = (await request.json()) as {
    token?: string;
    initData?: string;
    biometricToken?: string;
    biometricDeviceId?: string;
    biometricMode?: "auth" | "enroll";
  };
  if (!body.token || !body.initData || !body.biometricToken || !body.biometricDeviceId || !body.biometricMode) {
    return json({ ok: false, error: "missing_fields" }, 400);
  }

  const record = await getPendingRecord(env, body.token);
  if (!record || record.status !== "pending") {
    return json({ ok: false, error: "invalid_token" }, 404);
  }

  if (record.expiresAt <= Date.now()) {
    return json({ ok: false, error: "expired" }, 410);
  }

  await verifyTelegramWebAppInitData(env, body.initData, record.userId);
  if (body.biometricMode === "auth") {
    await verifyBiometricCredential(env, record.userId, body.biometricDeviceId, body.biometricToken);
  } else {
    await storeBiometricCredential(env, record.userId, body.biometricDeviceId, body.biometricToken);
  }
  await finalizeVerification(env, record, "biometric");
  console.log("verification approved", { chatId: record.chatId, userId: record.userId, method: "biometric" });

  return json({ ok: true, approved: true });
}

function verifyTelegramSecret(request: Request, env: Env): void {
  const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  if (!secret || secret !== env.TG_WEBHOOK_SECRET) {
    throw new HttpError(401, "invalid_telegram_secret");
  }
}

async function verifyTelegramWebAppInitData(env: Env, initData: string, expectedUserId: number): Promise<void> {
  const params = new URLSearchParams(initData);
  const providedHash = params.get("hash");
  if (!providedHash) {
    throw new HttpError(401, "missing_init_data_hash");
  }

  params.delete("hash");
  const entries: Array<[string, string]> = [];
  params.forEach((value, key) => {
    entries.push([key, value]);
  });

  const dataCheckString = entries
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

  const secretKey = await hmacSha256(new TextEncoder().encode("WebAppData"), env.BOT_TOKEN);
  const expectedHash = bytesToHex(await hmacSha256(secretKey, dataCheckString));
  if (expectedHash !== providedHash) {
    throw new HttpError(401, "invalid_init_data_hash");
  }

  const authDateRaw = params.get("auth_date");
  if (!authDateRaw) {
    throw new HttpError(401, "missing_init_data_auth_date");
  }

  const authDate = Number(authDateRaw);
  if (!Number.isFinite(authDate)) {
    throw new HttpError(401, "invalid_init_data_auth_date");
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (authDate > nowSeconds + 30) {
    throw new HttpError(401, "invalid_init_data_auth_date");
  }

  if (nowSeconds - authDate > INIT_DATA_MAX_AGE_SECONDS) {
    throw new HttpError(401, "expired_init_data");
  }

  const userRaw = params.get("user");
  if (!userRaw) {
    throw new HttpError(401, "missing_init_data_user");
  }

  const user = JSON.parse(userRaw) as { id?: number };
  if (user.id !== expectedUserId) {
    throw new HttpError(403, "init_data_user_mismatch");
  }
}

async function fetchAvatarForUser(env: Env, userId: number): Promise<{ base64: string; mimeType: string } | null> {
  const profilePhotos = await telegramCall<{ total_count: number; photos: Array<Array<{ file_id: string }>> }>(env, "getUserProfilePhotos", {
    user_id: userId,
    limit: 1,
  });

  if (!profilePhotos.total_count || !profilePhotos.photos.length || !profilePhotos.photos[0].length) {
    return null;
  }

  const sizes = profilePhotos.photos[0];
  const largest = sizes[sizes.length - 1];
  const file = await telegramCall<{ file_path: string }>(env, "getFile", { file_id: largest.file_id });
  const response = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${file.file_path}`);
  if (!response.ok) {
    throw new HttpError(502, "failed_to_download_avatar");
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  const headerMimeType = response.headers.get("content-type") || "";
  const mimeType = inferImageMimeType(bytes) || (headerMimeType.startsWith("image/") ? headerMimeType : "image/jpeg");
  return {
    base64: bytesToBase64(bytes),
    mimeType,
  };
}

async function safelyFetchAvatarForUser(env: Env, userId: number): Promise<{ base64: string; mimeType: string } | null> {
  try {
    return await fetchAvatarForUser(env, userId);
  } catch {
    return null;
  }
}

async function reviewWithAi(
  env: Env,
  input: {
    displayName: string;
    bio: string;
    avatarBase64: string;
    avatarMimeType: string;
  },
): Promise<AiReview> {
  const url = new URL("chat/completions", normalizeBaseUrl(env.AI_BASE_URL)).toString();
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${env.AI_API_KEY}`,
    },
    body: JSON.stringify({
      model: env.AI_MODEL || "gpt-4.1-mini",
      temperature: 0,
      stream: false,
      messages: [
        {
          role: "system",
          content:
            "You review Telegram join requests for ad-spam risk using display name, bio, and avatar image. Return JSON only, with exactly one field: decision. The value must be exactly challenge or reject. Never return approve. Return reject ONLY when you are confident the account is an obvious spam/ad/marketing/scam account. Clear indicators include: promotional avatar with logos/QR codes/watermarks/text overlays advertising products/services, bio written in advertising/marketing style promoting products/services/channels/groups, impersonation of brands or official accounts, crypto/forex/gambling/scam promotion. Do NOT reject just because the bio contains a link, @username, contact info, or invite link - many genuine users include these. If you are not certain it is an ad/spam account, return challenge.",
        },
        {
          role: "user",
          content: [
            {
              type: "text",
              text: JSON.stringify({
                display_name: input.displayName,
                bio: input.bio,
                task: "Is this obviously a spam/ad/marketing/scam account? Return reject ONLY if you are confident it is spam/ad. Do not reject just because there is a link or contact info in the bio. If uncertain, return challenge. Return only JSON like {\"decision\":\"challenge\"} or {\"decision\":\"reject\"}.",
              }),
            },
            {
              type: "image_url",
              image_url: {
                url: `data:${input.avatarMimeType};base64,${input.avatarBase64}`,
              },
            },
          ],
        },
      ],
    }),
  });

  if (!response.ok) {
    const details = await response.text();
    throw new HttpError(502, `ai_request_failed:${response.status}:${details.slice(0, 500)}`);
  }

  const responseText = await response.text();
  const text = extractAiCompletionText(responseText);

  if (!text) {
    throw new HttpError(502, "ai_empty_response");
  }

  const parsed = parseJsonFromText(text) as Partial<AiReview>;
  return {
    decision: parsed.decision === "reject" ? "reject" : "challenge",
  };
}

async function safelyReviewWithAi(
  env: Env,
  input: {
    displayName: string;
    bio: string;
    avatarBase64: string;
    avatarMimeType: string;
  },
): Promise<AiReview | null> {
  try {
    return await reviewWithAi(env, input);
  } catch (error) {
    console.warn("AI review unavailable", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

async function persistPendingRecord(env: Env, record: PendingJoinRecord): Promise<void> {
  await env.PENDING_JOINS.put(`${JOIN_PREFIX}${record.token}`, JSON.stringify(record), { expirationTtl: RECORD_TTL_SECONDS });
  await env.PENDING_JOINS.put(activeJoinKey(record.chatId, record.userId), record.token, { expirationTtl: RECORD_TTL_SECONDS });
}

async function getPendingRecord(env: Env, token: string): Promise<PendingJoinRecord | null> {
  const raw = await env.PENDING_JOINS.get(`${JOIN_PREFIX}${token}`);
  if (!raw) {
    return null;
  }

  return JSON.parse(raw) as PendingJoinRecord;
}

async function sendVerificationPrompt(env: Env, request: Request, record: PendingJoinRecord): Promise<number> {
  const verifyUrl = `${getVerificationOrigin(env, request)}/verify?token=${encodeURIComponent(record.token)}`;
  const copy = getCopy(record.locale);

  const result = await telegramCall<{ message_id: number }>(env, "sendMessage", {
    chat_id: record.userChatId,
    text:
      copy.prompt(record.chatTitle),
    reply_markup: {
      inline_keyboard: [[{ text: copy.openVerification, web_app: { url: verifyUrl } }]],
    },
    disable_web_page_preview: true,
  });

  return result.message_id;
}

async function sendChallengeOrDecline(
  env: Env,
  request: Request,
  record: PendingJoinRecord,
  meta: { source: string; hasBio?: boolean },
): Promise<Response> {
  try {
    const verifyMessageId = await sendVerificationPrompt(env, request, record);
    record.verifyMessageId = verifyMessageId;
    await persistPendingRecord(env, record);
    console.log("verification challenge sent", {
      chatId: record.chatId,
      userId: record.userId,
      risk: record.riskLevel,
      hasAvatar: record.hasAvatar,
      hasBio: meta.hasBio,
      source: meta.source,
    });

    return json({ ok: true, decision: "challenge", risk: record.riskLevel });
  } catch (error) {
    if (error instanceof HttpError && (
      error.message.includes("bot can't initiate conversation") ||
      error.message.includes("bot was blocked by the user") ||
      error.message.includes("user is deactivated") ||
      error.message.includes("PEER_ID_INVALID") ||
      error.message.includes("Forbidden")
    )) {
      await rejectOrBanJoinRequest(env, record.chatId, record.userId, "dm_unavailable");
      console.log("challenge message unavailable; join request rejected", {
        chatId: record.chatId,
        userId: record.userId,
        source: meta.source,
        reason: error.message,
      });
      return json({ ok: true, decision: "rejected" });
    }

    throw error;
  }
}

async function finalizeVerification(env: Env, record: PendingJoinRecord, method: VerificationMethod): Promise<void> {
  const activeToken = await env.PENDING_JOINS.get(activeJoinKey(record.chatId, record.userId));
  if (activeToken !== record.token) {
    throw new HttpError(409, "stale_token");
  }

  await approveJoinRequest(env, record.chatId, record.userId);
  await deleteVerificationMessage(env, record);

  console.log("verification finalized", {
    chatId: record.chatId,
    userId: record.userId,
    method,
  });

  await env.PENDING_JOINS.delete(activeJoinKey(record.chatId, record.userId));
  await env.PENDING_JOINS.delete(`${JOIN_PREFIX}${record.token}`);
}

async function recordJoinRejection(env: Env, chatId: number, userId: number, source: string): Promise<number> {
  const key = rejectKey(chatId, userId);
  const current = Number((await env.PENDING_JOINS.get(key)) || "0");
  const next = Number.isFinite(current) ? current + 1 : 1;
  await env.PENDING_JOINS.put(key, String(next), { expirationTtl: REJECT_TTL_SECONDS });
  console.warn("join rejection recorded", {
    chatId,
    userId,
    source,
    rejections: next,
  });
  return next;
}

async function rejectOrBanJoinRequest(env: Env, chatId: number, userId: number, source: string): Promise<void> {
  const declined = await declineJoinRequest(env, chatId, userId);
  if (!declined) {
    return;
  }

  const rejections = await recordJoinRejection(env, chatId, userId, source);
  if (rejections >= REJECT_BAN_THRESHOLD) {
    console.warn("banning requester after repeated join rejections", {
      chatId,
      userId,
      source,
      rejections,
    });

    await banChatMember(env, chatId, userId);
    await env.PENDING_JOINS.delete(rejectKey(chatId, userId));
    return;
  }
}

async function handlePendingJoinRejection(env: Env, record: PendingJoinRecord, source: string): Promise<void> {
  const declined = await declineJoinRequest(env, record.chatId, record.userId);
  if (!declined) {
    await deleteVerificationMessage(env, record);
    await env.PENDING_JOINS.delete(activeJoinKey(record.chatId, record.userId));
    await env.PENDING_JOINS.delete(`${JOIN_PREFIX}${record.token}`);
    return;
  }

  const rejections = await recordJoinRejection(env, record.chatId, record.userId, source);
  if (rejections >= REJECT_BAN_THRESHOLD) {
    console.warn("banning requester after repeated join rejections", {
      chatId: record.chatId,
      userId: record.userId,
      source,
      rejections,
    });

    await banChatMember(env, record.chatId, record.userId);
    await env.PENDING_JOINS.delete(rejectKey(record.chatId, record.userId));
  }

  await deleteVerificationMessage(env, record);
  await env.PENDING_JOINS.delete(activeJoinKey(record.chatId, record.userId));
  await env.PENDING_JOINS.delete(`${JOIN_PREFIX}${record.token}`);
}

async function processExpiredRequests(env: Env, now: number): Promise<void> {
  let declinedCount = 0;
  let cursor: string | undefined;
  do {
    const list = await env.PENDING_JOINS.list({ prefix: JOIN_PREFIX, cursor, limit: 100 });
    cursor = list.list_complete ? undefined : list.cursor;

    for (const entry of list.keys) {
      const raw = await env.PENDING_JOINS.get(entry.name);
      if (!raw) {
        continue;
      }

      const record = JSON.parse(raw) as PendingJoinRecord;
      if (record.status !== "pending" || record.expiresAt > now) {
        continue;
      }

      const activeToken = await env.PENDING_JOINS.get(activeJoinKey(record.chatId, record.userId));
      if (activeToken !== record.token) {
        await env.PENDING_JOINS.delete(entry.name);
        continue;
      }

      console.log("declining expired join request", {
        chatId: record.chatId,
        userId: record.userId,
        token: record.token,
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
      });
      await handlePendingJoinRejection(env, record, "verification_timeout");
      declinedCount += 1;
    }
  } while (cursor);

  console.log("scheduled cleanup complete", { declinedCount, ranAt: now });
}

async function deleteVerificationMessage(env: Env, record: PendingJoinRecord): Promise<void> {
  if (!record.verifyMessageId) {
    return;
  }

  try {
    await telegramCall(env, "deleteMessage", { chat_id: record.userChatId, message_id: record.verifyMessageId });
  } catch {
    // message may already be deleted or unavailable
  }
}

async function verifyTurnstile(env: Env, request: Request, token: string): Promise<void> {
  const form = new URLSearchParams();
  form.set("secret", env.TURNSTILE_SECRET);
  form.set("response", token);
  const ip = request.headers.get("CF-Connecting-IP");
  if (ip) {
    form.set("remoteip", ip);
  }

  const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form,
  });

  const payload = (await response.json()) as { success?: boolean };
  if (!payload.success) {
    throw new HttpError(403, "turnstile_failed");
  }
}

async function storeBiometricCredential(env: Env, userId: number, deviceId: string, token: string): Promise<void> {
  if (!isValidBiometricDeviceId(deviceId) || !isValidBiometricToken(token)) {
    throw new HttpError(403, "invalid_biometric_token");
  }

  const now = Date.now();
  const record: BiometricCredentialRecord = {
    userId,
    deviceId,
    tokenHash: await hashBiometricToken(env, userId, deviceId, token),
    createdAt: now,
    updatedAt: now,
    expiresAt: now + BIOMETRIC_TOKEN_TTL_SECONDS * 1000,
  };

  await env.PENDING_JOINS.put(await biometricCredentialKey(env, userId, deviceId), JSON.stringify(record), {
    expirationTtl: BIOMETRIC_TOKEN_TTL_SECONDS,
  });
}

async function verifyBiometricCredential(
  env: Env,
  userId: number,
  deviceId: string,
  token: string,
): Promise<void> {
  if (!isValidBiometricDeviceId(deviceId) || !isValidBiometricToken(token)) {
    throw new HttpError(403, "invalid_biometric_token");
  }

  const raw = await env.PENDING_JOINS.get(await biometricCredentialKey(env, userId, deviceId));
  if (!raw) {
    throw new HttpError(403, "biometric_not_enrolled");
  }

  const record = JSON.parse(raw) as BiometricCredentialRecord;
  if (record.userId !== userId || record.deviceId !== deviceId || record.expiresAt <= Date.now()) {
    throw new HttpError(403, "invalid_biometric_token");
  }

  const tokenHash = await hashBiometricToken(env, userId, deviceId, token);
  if (!constantTimeEqual(tokenHash, record.tokenHash)) {
    throw new HttpError(403, "invalid_biometric_token");
  }

  record.updatedAt = Date.now();
  await env.PENDING_JOINS.put(await biometricCredentialKey(env, userId, deviceId), JSON.stringify(record), {
    expirationTtl: BIOMETRIC_TOKEN_TTL_SECONDS,
  });
}

async function approveJoinRequest(env: Env, chatId: number, userId: number): Promise<void> {
  try {
    await telegramCall(env, "approveChatJoinRequest", { chat_id: chatId, user_id: userId });
  } catch (error) {
    if (error instanceof HttpError && error.message.includes("USER_ALREADY_PARTICIPANT")) {
      console.warn("join request already approved", { chatId, userId });
      return;
    }

    if (error instanceof HttpError && error.message.includes("HIDE_REQUESTER_MISSING")) {
      console.log("join request missing when approving", { chatId, userId });
      return;
    }

    throw error;
  }
}

async function declineJoinRequest(env: Env, chatId: number, userId: number): Promise<boolean> {
  try {
    await telegramCall(env, "declineChatJoinRequest", { chat_id: chatId, user_id: userId });
    return true;
  } catch (error) {
    if (error instanceof HttpError && error.message.includes("HIDE_REQUESTER_MISSING")) {
      console.log("join request missing when declining", { chatId, userId });
      return false;
    }

    throw error;
  }
}

async function banChatMember(env: Env, chatId: number, userId: number): Promise<void> {
  await telegramCall(env, "banChatMember", { chat_id: chatId, user_id: userId });
}

async function telegramCall<T>(env: Env, method: string, payload: Record<string, unknown>): Promise<T> {
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });

  const data = (await response.json()) as TelegramApiResponse<T>;
  if (!response.ok || !data.ok) {
    throw new HttpError(502, `telegram_${method}_failed:${data.description || response.status}`);
  }

  return data.result;
}

function renderVerifyPage(record: PendingJoinRecord, turnstileSiteKey: string): string {
  const copy = getCopy(record.locale);
  const token = record.token;
  const displayName = escapeHtml(record.displayName);
  const chatTitle = escapeHtml(record.chatTitle);

  return `<!doctype html>
<html lang="${record.locale === "zh" ? "zh-CN" : "en"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<title>${escapeHtml(copy.pageTitle)}</title>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,system-ui,sans-serif;background:#1a1a2e;color:#eee;padding:12px;font-size:14px;line-height:1.5}
.info{background:#16213e;border-radius:10px;padding:12px;margin-bottom:12px}
.info .title{font-size:15px;font-weight:600;margin-bottom:4px}
.info .sub{font-size:12px;color:#8892b0}
.section{background:#16213e;border-radius:10px;padding:12px;margin-bottom:10px}
.section .label{font-size:13px;font-weight:600;color:#a78bfa;margin-bottom:8px}
.cf-turnstile{display:flex;justify-content:center}
.btn{display:block;width:100%;padding:12px;border:none;border-radius:8px;font-size:14px;font-weight:600;cursor:pointer;text-align:center;background:#7c3aed;color:#fff}
.btn:active{opacity:.8}
#msg{margin-top:10px;padding:10px;border-radius:8px;font-size:13px;font-weight:600;text-align:center;display:none}
#msg.ok{display:block;background:#064e3b;color:#6ee7b7}
#msg.err{display:block;background:#450a0a;color:#fca5a5}
</style>
</head>
<body>

<div class="info">
  <div class="title">${escapeHtml(copy.headerTitle(displayName, chatTitle))}</div>
  <div class="sub">${escapeHtml(copy.headerSubtitle)}</div>
</div>

<div class="section">
  <div class="label">${escapeHtml(copy.turnstileLabel)}</div>
  <div class="cf-turnstile" data-sitekey="${escapeHtml(turnstileSiteKey)}" data-callback="onTurnstile" data-theme="dark" data-size="normal"></div>
</div>

<div class="section">
  <div class="label">${escapeHtml(copy.biometricLabel)}</div>
  <button type="button" class="btn" id="bio">${escapeHtml(copy.startVerification)}</button>
</div>

<div id="msg"></div>

<script>
var T=${JSON.stringify(token)};
var O=window.location.origin;
var tg=window.Telegram&&window.Telegram.WebApp||null;
var bm=tg&&tg.BiometricManager||null;
var initData=tg&&tg.initData||"";
var msg=document.getElementById("msg");

try{if(tg){tg.ready();tg.expand()}}catch(e){}

function show(t,ok){msg.textContent=t;msg.className=ok?"ok":"err"}
function bioDeviceId(){return bm&&bm.deviceId||""}

function newBioToken(){
  var bytes=new Uint8Array(32);
  crypto.getRandomValues(bytes);
  var text="";
  for(var i=0;i<bytes.length;i++)text+=String.fromCharCode(bytes[i]);
  return btoa(text).replace(/\\+/g,"-").replace(/\\//g,"_").replace(/=+$/,"");
}

function postBio(mode,biometricToken){
  show(${JSON.stringify(copy.submittingVerification)},true);
  fetch(O+"/api/verify/biometric",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({token:T,initData:initData,biometricToken:biometricToken,biometricDeviceId:bioDeviceId(),biometricMode:mode})})
  .then(function(r){return r.json()})
  .then(function(d){if(d.ok){done()}else{show(d.error||${JSON.stringify(copy.verificationFailed)},false)}})
  .catch(function(e){show(${JSON.stringify(copy.networkErrorPrefix)}+e.message,false)});
}

function withBioAccess(next){
  if(bm.isAccessGranted){next();return}
  bm.requestAccess({reason:${JSON.stringify(copy.biometricAccessReason)}},function(ok){
    if(ok){next()}else{show(${JSON.stringify(copy.biometricAccessDenied)},false)}
  });
}

function enrollBio(){
  var biometricToken;
  try{biometricToken=newBioToken()}catch(e){show(${JSON.stringify(copy.biometricSetupFailed)},false);return}
  withBioAccess(function(){
    bm.updateBiometricToken(biometricToken,function(ok){
      if(!ok){show(${JSON.stringify(copy.biometricSetupFailed)},false);return}
      postBio("enroll",biometricToken);
    });
  });
}

function authBio(){
  withBioAccess(function(){
    bm.authenticate({reason:${JSON.stringify(copy.biometricAuthenticateReason)}},function(ok,biometricToken){
      if(!ok){show(${JSON.stringify(copy.biometricFailed)},false);return}
      if(!biometricToken){show(${JSON.stringify(copy.biometricTokenMissing)},false);return}
      postBio("auth",biometricToken);
    });
  });
}

function done(){
  show(${JSON.stringify("__SUCCESS__")},true);
  if(msg.textContent==="__SUCCESS__")msg.textContent=${JSON.stringify(copy.success)};
  try{if(tg&&tg.MainButton){tg.MainButton.setText(${JSON.stringify(copy.close)});tg.MainButton.show();tg.MainButton.onClick(function(){tg.close()})}}catch(e){}
  try{if(tg){setTimeout(function(){try{tg.close()}catch(e){}},5000)}}catch(e){}
}

window.onTurnstile=function(tk){
  if(!initData){show(${JSON.stringify(copy.invalidEnvironment)},false);return}
  show(${JSON.stringify(copy.verifying)},true);
  fetch(O+"/api/verify/turnstile",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({token:T,turnstileToken:tk,initData:initData})})
  .then(function(r){return r.json()})
  .then(function(d){if(d.ok){done()}else{show(d.error||${JSON.stringify(copy.verificationFailed)},false)}})
  .catch(function(e){show(${JSON.stringify(copy.networkErrorPrefix)}+e.message,false)});
};

function initBio(){
  var bioBtn=document.getElementById("bio");
  if(!bm){bioBtn.textContent=${JSON.stringify(copy.biometricUnavailable)};bioBtn.disabled=true;return}
  bm.init(function(){
    if(!bm.isInited){bioBtn.textContent=${JSON.stringify(copy.biometricInitFailed)};bioBtn.disabled=true;return}
    if(!bm.isBiometricAvailable){bioBtn.textContent=${JSON.stringify(copy.biometricUnavailable)};bioBtn.disabled=true;return}
    var label=bm.biometricType==="face"?${JSON.stringify(copy.faceId)}:bm.biometricType==="finger"?${JSON.stringify(copy.fingerprint)}:${JSON.stringify(copy.biometricLabel)};
    bioBtn.textContent=label;
  });
}

initBio();

document.getElementById("bio").addEventListener("click",function(){
  if(!initData){show(${JSON.stringify(copy.invalidEnvironment)},false);return}
  if(!bm||!bm.isInited||!bm.isBiometricAvailable){show(${JSON.stringify(copy.biometricUseTurnstile)},false);return}
  if(!bioDeviceId()){show(${JSON.stringify(copy.biometricUnavailable)},false);return}
  if(bm.isBiometricTokenSaved){authBio()}else{enrollBio()}
});
</script>
</body>
</html>`;
}

function renderStatusPage(message: string, locale: Locale): string {
  const copy = getCopy(locale);
  return `<!doctype html><html lang="${locale === "zh" ? "zh-CN" : "en"}"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><title>${escapeHtml(copy.statusPageTitle)}</title><style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;display:grid;place-items:center;min-height:100vh;margin:0}.box{padding:24px 28px;border-radius:18px;background:#111827;border:1px solid rgba(255,255,255,.08);max-width:420px}</style></head><body><div class="box">${escapeHtml(message)}</div></body></html>`;
}

function detectLocale(languageCode?: string): Locale {
  return languageCode?.toLowerCase().startsWith("zh") ? "zh" : "en";
}

function t(locale: Locale, key: "invalidLink" | "expiredLink"): string {
  return getCopy(locale)[key];
}

function getCopy(locale: Locale) {
  if (locale === "zh") {
    return {
      pageTitle: "入群验证",
      statusPageTitle: "验证状态",
      invalidLink: "链接无效或已失效。",
      expiredLink: "验证已超时，请重新申请入群。",
      openVerification: "打开验证中心",
      prompt: (chatTitle: string) => `你申请加入《${chatTitle}》需要做一次验证。\n请在 10 分钟内点击下方按钮，在 Telegram 小程序里任选一种方式完成：\n1. Cloudflare Turnstile\n2. 系统生物识别\n\n首次使用生物识别时会先在本机保存一个验证凭据。验证完成后会自动放行入群申请。`,
      headerTitle: (displayName: string, chatTitle: string) => `${displayName} 申请加入 ${chatTitle}`,
      headerSubtitle: "请完成一次简短验证后继续",
      turnstileLabel: "方式一：Turnstile 人机验证",
      biometricLabel: "方式二：系统生物识别",
      startVerification: "开始验证",
      success: "验证通过，5 秒后自动关闭",
      close: "关闭",
      invalidEnvironment: "当前验证环境无效，请回到 Telegram 重新打开",
      verifying: "正在验证...",
      verificationFailed: "验证失败",
      networkErrorPrefix: "网络错误：",
      biometricUnavailable: "当前环境不支持生物识别",
      biometricInitFailed: "生物识别初始化失败",
      faceId: "Face ID 验证",
      fingerprint: "指纹验证",
      biometricAccessReason: "用于入群身份验证",
      biometricAccessDenied: "生物识别权限被拒绝",
      biometricSetupFailed: "生物识别凭据保存失败，请重试或使用 Turnstile",
      biometricTokenMissing: "未读取到已保存的生物验证凭据",
      biometricUseTurnstile: "当前环境不支持生物识别，请使用 Turnstile",
      biometricAuthenticateReason: "验证身份以加入群组",
      biometricFailed: "生物识别验证未通过",
      submittingVerification: "正在提交验证...",
    };
  }

  return {
    pageTitle: "Join Verification",
    statusPageTitle: "Verification Status",
    invalidLink: "This link is invalid or has expired.",
    expiredLink: "Verification timed out. Please submit your join request again.",
    openVerification: "Open Verification",
    prompt: (chatTitle: string) => `Your request to join \"${chatTitle}\" requires verification.\nPlease tap the button below and complete one method in Telegram within 10 minutes:\n1. Cloudflare Turnstile\n2. System biometric verification\n\nThe first biometric use saves a local credential on this device. Your join request will be approved automatically after verification.`,
    headerTitle: (displayName: string, chatTitle: string) => `${displayName} requested to join ${chatTitle}`,
    headerSubtitle: "Please complete a short verification to continue",
    turnstileLabel: "Option 1: Turnstile verification",
    biometricLabel: "Option 2: Biometric verification",
    startVerification: "Start Verification",
    success: "Verification complete. This page will close in 5 seconds.",
    close: "Close",
    invalidEnvironment: "Invalid verification environment. Please reopen this page from Telegram.",
    verifying: "Verifying...",
    verificationFailed: "Verification failed",
    networkErrorPrefix: "Network error: ",
    biometricUnavailable: "Biometric verification is not available in this environment",
    biometricInitFailed: "Biometric initialization failed",
    faceId: "Face ID Verification",
    fingerprint: "Fingerprint Verification",
    biometricAccessReason: "Used to verify your identity for group access",
    biometricAccessDenied: "Biometric permission was denied",
    biometricSetupFailed: "Failed to save biometric credential. Please retry or use Turnstile.",
    biometricTokenMissing: "Saved biometric credential was not returned",
    biometricUseTurnstile: "Biometric verification is unavailable here. Please use Turnstile.",
    biometricAuthenticateReason: "Verify your identity to join the group",
    biometricFailed: "Biometric verification failed",
    submittingVerification: "Submitting verification...",
  };
}

function getVerificationOrigin(env: Env, request: Request): string {
  return env.VERIFICATION_ORIGIN || new URL(request.url).origin;
}

function activeJoinKey(chatId: number, userId: number): string {
  return `${ACTIVE_PREFIX}${chatId}:${userId}`;
}

function rejectKey(chatId: number, userId: number): string {
  return `${REJECT_PREFIX}${chatId}:${userId}`;
}

async function biometricCredentialKey(env: Env, userId: number, deviceId: string): Promise<string> {
  const deviceHash = bytesToHex(await hmacSha256(env.BOT_TOKEN, deviceId));
  return `${BIOMETRIC_PREFIX}${userId}:${deviceHash}`;
}

async function hashBiometricToken(env: Env, userId: number, deviceId: string, token: string): Promise<string> {
  return bytesToHex(await hmacSha256(env.BOT_TOKEN, `${userId}\n${deviceId}\n${token}`));
}

function isValidBiometricDeviceId(value: string | undefined): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

function isValidBiometricToken(value: string | undefined): value is string {
  return typeof value === "string" && value.length >= 16 && value.length <= 4096;
}

function normalizeBaseUrl(value: string): string {
  return value.endsWith("/") ? value : `${value}/`;
}

function bytesToBase64(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) {
    text += String.fromCharCode(byte);
  }
  return btoa(text);
}

function inferImageMimeType(bytes: Uint8Array): string | null {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "image/gif";
  return null;
}

async function hmacSha256(key: string | Uint8Array, value: string): Promise<Uint8Array> {
  const keyBytes = typeof key === "string" ? new TextEncoder().encode(key) : key;
  const keyBuffer = new ArrayBuffer(keyBytes.byteLength);
  new Uint8Array(keyBuffer).set(keyBytes);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBuffer,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(value));
  return new Uint8Array(signature);
}

function bytesToHex(value: Uint8Array): string {
  return [...value].map((item) => item.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(left: string, right: string): boolean {
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    diff |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  }
  return diff === 0;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function parseJsonFromText(value: string): unknown {
  const cleaned = value
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start === -1 || end === -1 || end <= start) {
      throw new HttpError(502, "ai_invalid_json");
    }
    return JSON.parse(cleaned.slice(start, end + 1));
  }
}

function extractAiCompletionText(responseText: string): string | undefined {
  const trimmed = responseText.trim();
  if (!trimmed) {
    return undefined;
  }

  if (trimmed.startsWith("data:")) {
    let output = "";
    for (const line of trimmed.split(/\r?\n/)) {
      const current = line.trim();
      if (!current.startsWith("data:")) {
        continue;
      }

      const data = current.slice(5).trim();
      if (!data || data === "[DONE]") {
        continue;
      }

      const chunk = JSON.parse(data) as {
        choices?: Array<{ delta?: { content?: string }; message?: { content?: unknown } }>;
      };
      output += chunk.choices?.[0]?.delta?.content ?? extractAiText(chunk.choices?.[0]?.message?.content) ?? "";
    }

    return output.trim();
  }

  const payload = JSON.parse(trimmed) as {
    choices?: Array<{ message?: { content?: unknown }; delta?: { content?: string } }>;
  };
  return extractAiText(payload.choices?.[0]?.message?.content) ?? payload.choices?.[0]?.delta?.content?.trim();
}

function extractAiText(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value.trim();
  }

  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object" && "text" in item && typeof item.text === "string") return item.text;
        if (item && typeof item === "object" && "content" in item && typeof item.content === "string") return item.content;
        return "";
      })
      .join("\n")
      .trim();
  }

  if (value && typeof value === "object") {
    if ("text" in value && typeof value.text === "string") return value.text.trim();
    if ("content" in value && typeof value.content === "string") return value.content.trim();
  }

  return undefined;
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function html(payload: string, status = 200): Response {
  return new Response(payload, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function handleError(error: unknown): Response {
  console.error("request failed", error);

  if (error instanceof HttpError) {
    return json({ ok: false, error: error.message }, error.status);
  }

  return json({ ok: false, error: error instanceof Error ? error.message : "internal_error" }, 500);
}

class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
