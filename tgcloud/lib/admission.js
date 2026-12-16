import { api, db } from "sdk";
import { OPERATION_LEASE_MS, REJECTION_BAN_THRESHOLD, REJECTION_WINDOW_MS } from "./config.js";
import { findChallenge, deletePrompt } from "./store.js";

function description(error) {
  return error?.description || error?.message || "";
}

export async function isChatMember(chatId, userId) {
  const member = await api.getChatMember({ chat_id: chatId, user_id: userId });
  return ["member", "administrator", "creator"].includes(member.status)
    || (member.status === "restricted" && member.is_member === true);
}

async function declineRequest(chatId, userId) {
  try {
    await api.declineChatJoinRequest({ chat_id: chatId, user_id: userId });
    return true;
  } catch (error) {
    if (/HIDE_REQUESTER_MISSING|USER_ALREADY_PARTICIPANT/.test(description(error))) return false;
    throw error;
  }
}

async function recordRejection(record) {
  const now = Date.now();
  const inserted = await db.run(`INSERT INTO rejections(event_id, chat_id, user_id, created_at)
    VALUES (:event, :chat, :user, :now) ON CONFLICT(event_id) DO NOTHING`, {
    ":event": `${record.chat_id}:${record.user_id}:${record.request_date}:${record.update_id}`,
    ":chat": record.chat_id, ":user": record.user_id, ":now": now,
  });
  if (!inserted.rowsAffected) return;
  const row = await db.get("SELECT count(*) AS count FROM rejections WHERE chat_id=:chat AND user_id=:user AND created_at>:since", {
    ":chat": record.chat_id, ":user": record.user_id, ":since": now - REJECTION_WINDOW_MS,
  });
  if (row.count >= REJECTION_BAN_THRESHOLD) {
    // A closed request has no safe ban-retry lease. Never replay its decline or
    // ban a possibly admitted user later. The next counted refusal checks again.
    try {
      await api.banChatMember({ chat_id: record.chat_id, user_id: record.user_id });
    } catch (error) {
      console.warn("threshold ban not confirmed", {
        chatId: record.chat_id, userId: record.user_id, count: row.count,
        code: Number(error?.code) || null, retryAfter: Number(error?.parameters?.retry_after) || null,
      });
    }
  }
  console.log("join rejected", { chatId: record.chat_id, userId: record.user_id, source: record.review_source, count: row.count });
}

// Approve the original, still-pending join request. No second request is needed,
// so a client can never get stuck on a cached "request already sent" screen.
export async function approveRequest(record, { auto = false } = {}) {
  if (auto && record.review_source !== "ai_approve") return "processing";
  const now = Date.now();
  const owner = Math.max(now, record.updated_at + 1);
  const lock = await db.run(`UPDATE pending_joins SET status='approving', updated_at=:now
    WHERE token=:token AND expires_at>:now
      AND updated_at=:owner
      AND ((:auto=0 AND status='verifying') OR (:auto=1 AND status='reviewing' AND review_source='ai_approve'))`, {
    ":token": record.token, ":now": owner, ":owner": record.updated_at, ":auto": auto ? 1 : 0,
  });
  if (!lock.rowsAffected) {
    const fresh = await findChallenge(record.token);
    return fresh?.status === "admitted" ? "admitted" : "processing";
  }
  const release = async () => {
    const next = Math.max(Date.now(), owner + 1);
    const released = await db.run("UPDATE pending_joins SET status=:status, updated_at=:now WHERE token=:token AND status='approving' AND updated_at=:owner", {
      ":token": record.token, ":now": next, ":owner": owner,
      ":status": auto ? "reviewing" : record.status === "approving" ? "approving" : "pending",
    });
    if (auto && released.rowsAffected) record.updated_at = next;
  };
  let approved = false;
  try {
    try {
      await api.approveChatJoinRequest({ chat_id: record.chat_id, user_id: record.user_id });
    } catch (error) {
      const text = description(error);
      if (/USER_ALREADY_PARTICIPANT/.test(text)) {
        // Already inside — treat as success.
      } else if (/HIDE_REQUESTER_MISSING/.test(text)) {
        if (!await isChatMember(record.chat_id, record.user_id)) {
          if (auto) {
            const gone = await db.run(`UPDATE pending_joins SET status='failed', request_closed=1, updated_at=:now
              WHERE token=:token AND status='approving' AND updated_at=:owner`, {
              ":token": record.token, ":now": Math.max(Date.now(), owner + 1), ":owner": owner,
            });
            return gone.rowsAffected ? "missing" : "processing";
          }
          await release();
          return "missing";
        }
      } else {
        throw error;
      }
    }
    approved = true;
    const completed = await db.run(`UPDATE pending_joins SET status='admitted', request_closed=1, updated_at=:now
      WHERE token=:token AND status='approving' AND updated_at=:owner`, {
      ":token": record.token, ":now": Math.max(Date.now(), owner + 1), ":owner": owner,
    });
    if (!completed.rowsAffected) return "processing";
    await deletePrompt(record);
    console.log("applicant admitted", { chatId: record.chat_id, userId: record.user_id, source: auto ? "ai_approve" : "verification" });
    return "admitted";
  } catch (error) {
    // Once Telegram has approved, keep the recovery state if recording it fails.
    // A transport/5xx failure is also ambiguous: Telegram may have committed it
    // before the response was lost. Only a definitive Bot API refusal releases.
    if (!approved && error?.code >= 400 && error.code < 500) await release();
    throw error;
  }
}

// Expiry invalidates verification immediately, but request_closed only becomes
// true after Telegram confirms closure (or that the request is already gone).
// Every invocation is bounded; retries need another real Telegram/Mini App event.
export async function declineExpired(limit = 10, now = Date.now(), { excludeJoinKey = "", token = "" } = {}) {
  const pause = await db.get("SELECT value FROM settings WHERE key='decline_pause_until'");
  if (Number(pause?.value) > now) return 0;
  const rows = await db.all(`SELECT * FROM pending_joins
    WHERE (expires_at<=:now OR status='failed') AND cleanup_retry_at<=:now
      AND (request_closed=0 OR (kind='demo' AND status NOT IN ('admitted','expired','failed')))
      AND (status IN ('pending','expired','failed')
        OR (status IN ('preparing','reviewing','verifying','approving','declining','reconciling') AND updated_at<=:stale))
      AND join_key<>:exclude AND (:token='' OR token=:token)
    ORDER BY cleanup_retry_at ASC, expires_at ASC LIMIT :limit`, {
    ":now": now, ":stale": now - OPERATION_LEASE_MS, ":limit": limit,
    ":exclude": excludeJoinKey, ":token": token,
  });
  let declined = 0;
  const deadline = Date.now() + 2500;
  for (const row of rows) {
    if (Date.now() >= deadline) break;
    // Check the selected version again while acquiring the lease. A newer
    // challenge, verification, or another sweeper must win over this snapshot.
    // Pending prompt retries and closure retries never overlap.
    if (row.status === "pending") row.cleanup_attempts = 0;
    const reconciling = ["approving", "reconciling"].includes(row.status);
    const status = reconciling ? "reconciling" : "declining";
    const owner = Math.max(Date.now(), now, row.updated_at + 1);
    const lock = await db.run(`UPDATE pending_joins SET status=:lease, updated_at=:now,
      cleanup_attempts=:attempt
      WHERE token=:token AND status=:status AND updated_at=:updated AND cleanup_retry_at=:retry AND request_closed=:closed`, {
      ":token": row.token, ":status": row.status, ":updated": row.updated_at,
      ":attempt": row.cleanup_attempts + 1, ":retry": row.cleanup_retry_at, ":now": owner, ":closed": row.request_closed, ":lease": status,
    });
    if (!lock.rowsAffected) continue;
    let admitted = false;
    try {
      if (row.kind === "join" && !row.request_closed) {
        if (reconciling) admitted = await isChatMember(row.chat_id, row.user_id);
        const rejected = !admitted && await declineRequest(row.chat_id, row.user_id);
        // Partial or marginal AI evidence can close this request, not count toward a ban.
        if (rejected && ["bot_account", "ai_reject"].includes(row.review_source)) await recordRejection(row);
      }
    } catch (error) {
      const retryAfter = Number(error?.parameters?.retry_after);
      const backoff = Math.min(15 * 60_000, 15_000 * 2 ** Math.min(row.cleanup_attempts, 6));
      const delay = Math.max(backoff, error?.code === 403 ? 5 * 60_000 : 0,
        Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 0);
      const retryAt = Math.max(now, Date.now()) + delay;
      await db.run(`UPDATE pending_joins SET status=:status, cleanup_retry_at=:retry, updated_at=:now
        WHERE token=:token AND status=:lease AND updated_at=:owner`, {
        ":token": row.token, ":status": reconciling ? "approving" : row.status === "failed" ? "failed" : "expired",
        ":retry": retryAt, ":now": Math.max(Date.now(), owner + 1), ":owner": owner, ":lease": status,
      });
      console.warn("request closure deferred", { chatId: row.chat_id, userId: row.user_id, retryAt, error: description(error) });
      if (error?.code === 429 || (Number.isFinite(retryAfter) && retryAfter > 0)) {
        // A Bot API flood wait applies to the next batch too, not just this row.
        await db.run(`INSERT INTO settings(key,value) VALUES ('decline_pause_until',:until)
          ON CONFLICT(key) DO UPDATE SET value=excluded.value
          WHERE CAST(settings.value AS INTEGER)<CAST(excluded.value AS INTEGER)`, { ":until": String(retryAt) });
        break;
      }
      continue;
    }
    const closed = await db.run(`UPDATE pending_joins SET status=:status, request_closed=1,
      cleanup_retry_at=0, updated_at=:now WHERE token=:token AND status=:lease AND updated_at=:owner`, {
      ":token": row.token, ":status": admitted ? "admitted" : row.status === "failed" ? "failed" : "expired",
      ":now": Math.max(Date.now(), owner + 1), ":owner": owner, ":lease": status,
    });
    if (!closed.rowsAffected) continue;
    await deletePrompt(row);
    declined += 1;
  }
  return declined;
}
