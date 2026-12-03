import { api } from "sdk";
import { copy, detectLocale } from "../lib/copy.js";
import { runMaintenance } from "../lib/maintenance.js";

export default async function (event) {
  await runMaintenance();
  if (!["supergroup", "group", "channel"].includes(event.chat?.type)) return;
  const member = event.new_chat_member;
  if (member?.status !== "administrator") return;
  const text = copy(detectLocale(event.from?.language_code));
  await api.sendMessage({
    chat_id: event.chat.id,
    text: member.can_invite_users ? text.added : text.noRights,
  });
}
