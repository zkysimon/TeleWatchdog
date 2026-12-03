import { api, db } from "sdk";
import { BIOMETRIC_TTL_MS, OPERATION_LEASE_MS, REJECTION_WINDOW_MS } from "./config.js";

export function joinKey(chatId, userId) {
  return `${chatId}:${userId}`;
}

export async function findChallenge(token) {
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) return null;
  return await db.get("SELECT * FROM pending_joins WHERE token = :token", { ":token": token });
}

export async function saveChallenge(record) {
  // Older or duplicate Telegram deliveries cannot replace a newer challenge.
  const result = await db.run(`INSERT INTO pending_joins
    (token, join_key, chat_id, user_id, user_chat_id, chat_title, display_name, locale,
     kind, status, request_date, update_id, created_at, updated_at, expires_at, request_closed, review_source)
    VALUES (:token, :joinKey, :chatId, :userId, :userChatId, :chatTitle, :displayName, :locale,
      :kind, 'preparing', :requestDate, :updateId, :now, :now, :expiresAt, :closed, :source)
    ON CONFLICT(join_key) DO UPDATE SET
      token=excluded.token, user_chat_id=excluded.user_chat_id, chat_title=excluded.chat_title,
      display_name=excluded.display_name, locale=excluded.locale, kind=excluded.kind,
      status=excluded.status, request_date=excluded.request_date, update_id=excluded.update_id, created_at=excluded.created_at,
      updated_at=excluded.updated_at, expires_at=excluded.expires_at,
      request_closed=excluded.request_closed, verify_message_id=NULL, review_source=excluded.review_source,
      cleanup_attempts=0, cleanup_retry_at=0
    WHERE (pending_joins.request_date < excluded.request_date
      OR (pending_joins.request_date = excluded.request_date AND pending_joins.update_id < excluded.update_id)
      OR excluded.kind = 'demo')
      AND NOT (pending_joins.status IN ('approving','declining','reconciling') AND pending_joins.updated_at>:stale)`, {
    ":token": record.token,
    ":joinKey": record.join_key,
    ":chatId": record.chat_id,
    ":userId": record.user_id,
    ":userChatId": record.user_chat_id,
    ":chatTitle": record.chat_title,
    ":displayName": record.display_name,
    ":locale": record.locale,
    ":kind": record.kind,
    ":requestDate": record.request_date,
    ":updateId": record.update_id || 0,
    ":now": record.created_at,
    ":expiresAt": record.expires_at,
    ":closed": record.request_closed,
    ":source": record.review_source,
    ":stale": record.created_at - OPERATION_LEASE_MS,
  });
  return result.rowsAffected > 0;
}

export async function deletePrompt(record) {
  if (!record.verify_message_id) return;
  try {
    await api.deleteMessage({ chat_id: record.user_chat_id, message_id: record.verify_message_id });
  } catch {
    // A user may already have removed the prompt.
  }
}

export async function pruneExpired(now = Date.now()) {
  // Keep unresolved moderation work, including failed declines, indefinitely.
  // Retain terminal records for an hour after closure, not just after expiry.
  await db.run(`DELETE FROM pending_joins WHERE (request_closed=1 OR status='admitted')
    AND status IN ('admitted','expired','failed') AND expires_at<:before AND updated_at<:before`, {
    ":before": now - 60 * 60 * 1000,
  });
  await db.run("DELETE FROM rejections WHERE created_at < :before", { ":before": now - REJECTION_WINDOW_MS });
  await db.run("DELETE FROM biometric_credentials WHERE expires_at < :now", { ":now": now });
}

export async function storeBiometric(key, hash) {
  const now = Date.now();
  await db.run(`INSERT INTO biometric_credentials(key, token_hash, updated_at, expires_at)
    VALUES (:key, :hash, :now, :expires)
    ON CONFLICT(key) DO UPDATE SET token_hash=excluded.token_hash, updated_at=excluded.updated_at, expires_at=excluded.expires_at`, {
    ":key": key, ":hash": hash, ":now": now, ":expires": now + BIOMETRIC_TTL_MS,
  });
}
