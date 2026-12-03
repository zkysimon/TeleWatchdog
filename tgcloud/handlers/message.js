import { api, db } from "sdk";
import { getConfig, hasAi, hasTurnstile } from "../lib/config.js";
import { copy, detectLocale } from "../lib/copy.js";
import { createDemo } from "../lib/challenge.js";
import { runMaintenance } from "../lib/maintenance.js";

export default async function (message) {
  await runMaintenance();
  if (message.chat?.type !== "private" || !message.from || message.from.is_bot) return { ignored: true };
  const command = message.text?.trim().split(/\s+/)[0]?.split("@")[0];
  const text = copy(detectLocale(message.from.language_code));
  if (command === "/test") return await createDemo(message.from, message.chat.id);
  let reply = command === "/help" ? text.help : text.welcome;
  if (command === "/status") {
    const config = await getConfig();
    const row = await db.get("SELECT count(*) AS count FROM pending_joins WHERE user_id=:user AND kind='join' AND status='pending' AND expires_at>:now", {
      ":user": message.from.id, ":now": Date.now(),
    });
    const autoApprove = hasAi(config) && config.AI_PROVIDER === "gemini_decisions" && config.AI_AUTO_APPROVE === "strict";
    reply = text.status(hasAi(config), hasTurnstile(config), row.count, autoApprove);
  }
  await api.sendMessage({ chat_id: message.chat.id, text: reply });
  return { sent: true };
}
