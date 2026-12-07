import { api, db } from "sdk";

export const CHALLENGE_TTL_MS = 10 * 60 * 1000;
export const OPERATION_LEASE_MS = 2 * 60 * 1000;
export const BIOMETRIC_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const REJECTION_WINDOW_MS = 60 * 60 * 1000;
export const REJECTION_BAN_THRESHOLD = 5;

export async function getConfig() {
  const row = await db.get("SELECT value FROM settings WHERE key = 'runtime'");
  const saved = row ? JSON.parse(row.value) : {};
  const bot = saved.BOT_ID ? { id: saved.BOT_ID } : await api.getMe();
  return {
    ...saved,
    BOT_ID: bot.id,
    MINI_APP_ORIGIN: `https://app${bot.id}.tgcloud.ai`,
    TURNSTILE_HOSTNAME: `app${bot.id}.tgcloud.ai`,
    AI_PROVIDER: saved.AI_PROVIDER || "openai",
    AI_MODEL: saved.AI_MODEL || (saved.AI_PROVIDER === "gemini_decisions" ? "gemini-decision-1" : "gpt-4.1-mini"),
  };
}

export function hasAi(config) {
  if (config.AI_PROVIDER === "gemini_decisions") return Boolean(config.AI_API_KEY);
  return Boolean((!config.AI_PROVIDER || config.AI_PROVIDER === "openai") && config.AI_BASE_URL && config.AI_API_KEY);
}

export function usesStrictAutoApproval(config) {
  return config.AI_PROVIDER === "gemini_decisions" && hasAi(config)
    && [undefined, "strict"].includes(config.AI_AUTO_APPROVE);
}

export function hasTurnstile(config) {
  return Boolean(config.TURNSTILE_SITE_KEY && config.TURNSTILE_SECRET
    && !/^[123]x0+/.test(config.TURNSTILE_SITE_KEY));
}

export async function randomToken() {
  const row = await db.get("SELECT lower(hex(randomblob(32))) AS token");
  return row.token;
}
