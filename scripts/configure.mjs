import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { runRemote, localSources } from "./cloud.mjs";

const configPath = process.argv[2] || "config.local.json";
if (!existsSync(configPath)) throw new Error("Copy config.example.json to config.local.json, fill it in, then run npm run configure.");
if (spawnSync("git", ["check-ignore", "-q", configPath]).status !== 0) {
  throw new Error("The configuration file must be git-ignored before it can contain secrets.");
}
const input = JSON.parse(readFileSync(configPath, "utf8"));
const allowed = ["AI_PROVIDER", "AI_BASE_URL", "AI_API_KEY", "AI_MODEL", "AI_AUTO_APPROVE", "TURNSTILE_SITE_KEY", "TURNSTILE_SECRET"];
for (const [key, value] of Object.entries(input)) {
  if (!allowed.includes(key) || typeof value !== "string") throw new Error(`Unsupported configuration field: ${key}`);
}
if (input.AI_PROVIDER && !["openai", "gemini_decisions"].includes(input.AI_PROVIDER)) throw new Error("Unsupported AI_PROVIDER.");
if (input.AI_AUTO_APPROVE && !["off", "strict"].includes(input.AI_AUTO_APPROVE)) throw new Error("AI_AUTO_APPROVE must be off or strict.");
if (input.AI_AUTO_APPROVE === "strict" && input.AI_PROVIDER !== "gemini_decisions") throw new Error("Strict auto-admission requires gemini_decisions.");
if (input.AI_PROVIDER === "gemini_decisions") {
  if (input.AI_MODEL && !["gemini-decision-1", "gemini-decision-2"].includes(input.AI_MODEL)) throw new Error("Gemini Decisions requires gemini-decision-1 or gemini-decision-2.");
  if (input.AI_BASE_URL && input.AI_BASE_URL !== "https://generativelanguage.googleapis.com/v1beta") throw new Error("Gemini Decisions uses the official Google endpoint.");
} else if (Boolean(input.AI_API_KEY) !== Boolean(input.AI_BASE_URL)) {
  throw new Error("AI_BASE_URL and AI_API_KEY must be configured together.");
}
if (Boolean(input.TURNSTILE_SECRET) !== Boolean(input.TURNSTILE_SITE_KEY)) throw new Error("TURNSTILE_SITE_KEY and TURNSTILE_SECRET must be configured together.");
if (input.AI_BASE_URL) {
  const url = new URL(input.AI_BASE_URL);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error("AI_BASE_URL must be a plain HTTPS API base URL.");
}
if (input.TURNSTILE_SITE_KEY && /^[123]x0+/.test(input.TURNSTILE_SITE_KEY)) throw new Error("Test CAPTCHA keys cannot be used to admit real users.");

const source = `import {api,db} from "sdk";
export default async function (input) {
  const me = await api.getMe();
  const config = {...input, BOT_ID:me.id};
  await db.run("INSERT INTO settings(key,value) VALUES ('runtime',:value) ON CONFLICT(key) DO UPDATE SET value=excluded.value", {":value":JSON.stringify(config)});
  return {bot:me.username, miniApp:"https://app"+me.id+".tgcloud.ai", aiConfigured:Boolean(config.AI_API_KEY), turnstileConfigured:Boolean(config.TURNSTILE_SECRET)};
}`;
const sources = localSources();
sources["endpoints/configureLocal"] = source;
// This administrative function is run with the CLI token and never deployed as
// a public Mini App endpoint. No configuration values are returned or logged.
try {
  const result = await runRemote("endpoints/configureLocal", input, {}, sources);
  console.log(JSON.stringify(result.result, null, 2));
} catch (error) {
  console.error("Configuration failed:", error.type || error.status || "network_error");
  process.exitCode = 1;
}
