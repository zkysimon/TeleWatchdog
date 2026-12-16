// CLI-only module. Never deploy as a Mini App endpoint.
import { api, db } from "sdk";

export default async function ({ bot, target }) {
  const me = await api.getMe();
  if (!bot || me.username !== bot) throw new Error("Wrong bot");
  const read = async () => (await db.get("SELECT value FROM settings WHERE key='runtime'"))?.value;
  const before = await read();
  const config = JSON.parse(before || "{}");
  if (config.BOT_ID !== me.id || config.AI_PROVIDER !== "gemini_decisions" || !config.AI_API_KEY) {
    throw new Error("Expected a configured Gemini Decisions bot");
  }
  const models = ["gemini-decision-1", "gemini-decision-2"];
  const current = config.AI_MODEL || models[0];
  if (!models.includes(current) || (target !== "status" && !models.includes(target))) {
    throw new Error("Unknown model");
  }
  if (target === "status" || target === current) return { bot, model: current, changed: false };
  const after = JSON.stringify({ ...config, AI_MODEL: target });
  const result = await db.run("UPDATE settings SET value=:after WHERE key='runtime' AND value=:before",
    { ":before": before, ":after": after });
  if (result.rowsAffected !== 1 || await read() !== after) throw new Error("Settings changed; check status");
  return { bot, model: target, changed: true };
}
