import { api, db } from "sdk";
import { getConfig, OPERATION_LEASE_MS } from "./config.js";
import { copy } from "./copy.js";
import { deletePrompt } from "./store.js";

const CONTACT_MS = 5 * 60_000;
const MAX_ATTEMPTS = 3;

function contactDeadline(record) {
  return Math.min(record.expires_at, record.request_date * 1000 + CONTACT_MS);
}

function permanentFailure(error) {
  const code = Number(error?.code);
  if (code === 429 || code >= 500 || Number(error?.parameters?.retry_after) > 0) return false;
  return code === 403 || /^(Forbidden\b)|bot was blocked|user is deactivated|PEER_ID_INVALID|chat not found|bot can't initiate conversation/i
    .test(error?.description || error?.message || "");
}

// Before expiry, pending + no message ID uses the existing retry fields for
// delivery. Never block verification: a lost response may hide a delivered DM.
// Closure starts with a fresh attempt count, and no DM lease extends past expiry.
export async function retryPrompts(limit, exclude) {
  const now = Date.now();
  const rows = await db.all(`SELECT * FROM pending_joins WHERE status='pending' AND kind='join'
    AND request_closed=0 AND verify_message_id IS NULL AND cleanup_attempts BETWEEN 1 AND :max
    AND cleanup_retry_at>0 AND cleanup_retry_at<=:now AND expires_at>:now
    AND request_date*1000+:window>:now AND join_key<>:exclude
    ORDER BY cleanup_retry_at LIMIT :limit`, {
    ":now": now, ":window": CONTACT_MS, ":max": MAX_ATTEMPTS - 1, ":exclude": exclude, ":limit": limit,
  });
  if (!rows.length) return;
  const config = await getConfig();
  for (const row of rows) {
    const start = Date.now();
    if (start >= now + 2500) break;
    if (start >= contactDeadline(row)) continue;
    const owner = Math.max(start, row.updated_at + 1);
    const claim = await db.run(`UPDATE pending_joins SET updated_at=:owner,
      cleanup_attempts=cleanup_attempts+1, cleanup_retry_at=:lease
      WHERE token=:token AND status='pending' AND updated_at=:previous
        AND request_closed=0 AND verify_message_id IS NULL AND cleanup_retry_at=:due`, {
      ":owner": owner, ":previous": row.updated_at, ":token": row.token,
      ":due": row.cleanup_retry_at, ":lease": Math.min(row.expires_at, start + OPERATION_LEASE_MS),
    });
    if (!claim.rowsAffected) continue;
    row.updated_at = owner;
    await deliverChallenge(row, config, row.cleanup_attempts + 1);
  }
}

export async function deliverChallenge(record, config, attempt = 1) {
  const demo = record.kind === "demo";
  const status = demo ? "preparing" : attempt === 1 ? "reviewing" : "pending";
  const current = await db.get("SELECT status, updated_at, expires_at FROM pending_joins WHERE token=:token", { ":token": record.token });
  if (!current || current.status !== status || (!demo && current.updated_at !== record.updated_at)) return "superseded";
  const save = async (next, messageId = null, retryAt = 0) => {
    const result = await db.run(`UPDATE pending_joins SET status=:next, verify_message_id=:message,
      cleanup_attempts=:attempts, cleanup_retry_at=:retry, updated_at=:now
      WHERE token=:token AND status=:status AND updated_at=:owner`, {
      ":token": record.token, ":status": status, ":owner": current.updated_at,
      ":now": Math.max(Date.now(), current.updated_at + 1), ":next": next, ":message": messageId,
      ":attempts": retryAt ? attempt : 0, ":retry": retryAt,
    });
    return result.rowsAffected > 0;
  };
  if (current.expires_at <= Date.now()) return await save("expired") ? "expired" : "superseded";
  if (!demo && Date.now() >= contactDeadline(record)) {
    return await save("pending") ? "contact_window_closed" : "superseded";
  }
  const text = copy(record.locale);
  let message;
  try {
    message = await api.sendMessage({
      chat_id: record.user_chat_id,
      text: demo ? text.test : text.prompt(record.chat_title),
      reply_markup: { inline_keyboard: [[{
        text: text.open,
        web_app: { url: `${config.MINI_APP_ORIGIN}/?token=${record.token}` },
      }]] },
    });
    if (!Number.isSafeInteger(message?.message_id) || message.message_id <= 0) throw new Error("Unconfirmed delivery");
  } catch (error) {
    if (demo) {
      await save("failed");
      throw error;
    }
    const now = Date.now();
    if (current.expires_at <= now) return await save("expired") ? "expired" : "superseded";
    // Even a definitive refusal on retry cannot undo an earlier ambiguous send.
    const permanent = permanentFailure(error);
    const close = permanent && attempt === 1;
    const delay = Math.max(15_000 * 2 ** (attempt - 1), (Number(error?.parameters?.retry_after) || 0) * 1000);
    const due = !permanent && attempt < MAX_ATTEMPTS && now + delay < contactDeadline(record) ? now + delay : 0;
    if (!await save(close ? "failed" : "pending", null, due)) return "superseded";
    const delivery = close ? "failed" : due ? "retry_pending" : "unconfirmed";
    console.warn("verification prompt not confirmed", { chatId: record.chat_id, userId: record.user_id, delivery, attempt, retryAt: due });
    return delivery;
  }
  try {
    const expired = current.expires_at <= Date.now();
    const saved = await save(expired ? "expired" : "pending", expired ? null : message.message_id);
    if (!saved || expired) await deletePrompt({ ...record, verify_message_id: message.message_id });
    return !saved ? "superseded" : expired ? "expired" : "sent";
  } catch (error) {
    await deletePrompt({ ...record, verify_message_id: message.message_id });
    if (attempt === 1) await save("preparing");
    throw error;
  }
}
