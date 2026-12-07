import { api, db } from "sdk";
import { CHALLENGE_TTL_MS, OPERATION_LEASE_MS, getConfig, randomToken } from "./config.js";
import { copy, detectLocale } from "./copy.js";
import { reviewApplicant } from "./ai.js";
import { displayName, hasObviousAdName } from "./profile.js";
import { joinKey, saveChallenge, deletePrompt } from "./store.js";
import { runMaintenance } from "./maintenance.js";
import { approveRequest } from "./admission.js";

export async function handleJoinRequest(join, updateId = 0) {
  if (!join?.chat?.id || !join?.from?.id || !Number.isFinite(join.date)) return { ignored: true };
  const key = joinKey(join.chat.id, join.from.id);
  // Telegram identifies a request only by chat + user. Never decline the old
  // record for the very applicant whose NEW request is being delivered now.
  try {
    return await handleIncomingRequest(join, updateId, key);
  } finally {
    await runMaintenance({ excludeJoinKey: key });
  }
}

async function handleIncomingRequest(join, updateId, key) {
  const previous = await db.get("SELECT * FROM pending_joins WHERE join_key=:key", { ":key": key });
  if (previous && (previous.request_date > join.date
    || (previous.request_date === join.date && previous.update_id >= updateId))) {
    if (previous.request_date !== join.date || previous.update_id !== updateId
      || !["preparing", "reviewing"].includes(previous.status)) return { duplicate: true };
    return await prepareChallenge(previous, join);
  }

  // Persist the new generation BEFORE profile/AI/network work. Otherwise another
  // invocation can still approve or decline the old token while we are reviewing.
  const now = Date.now();
  const record = {
    token: await randomToken(),
    join_key: key,
    chat_id: join.chat.id,
    user_id: join.from.id,
    user_chat_id: join.user_chat_id,
    chat_title: join.chat.title || "Telegram",
    display_name: displayName(join.from),
    locale: detectLocale(join.from.language_code),
    kind: "join",
    request_date: join.date,
    update_id: updateId,
    created_at: now,
    expires_at: now + CHALLENGE_TTL_MS,
    request_closed: 0,
    review_source: "preparing",
  };
  if (!await saveChallenge(record)) {
    const current = await db.get("SELECT * FROM pending_joins WHERE join_key=:key", { ":key": key });
    if (current && ["approving", "declining", "reconciling"].includes(current.status)
      && (current.request_date < join.date || (current.request_date === join.date && current.update_id < updateId))) {
      // Do not acknowledge a new delivery we could not persist. Let Telegram
      // retry after the current moderation call has finished or its lease ends.
      throw new Error("Join request moderation is busy; retry delivery");
    }
    return { duplicate: true };
  }
  if (previous) await deletePrompt(previous);
  return await prepareChallenge(await db.get("SELECT * FROM pending_joins WHERE token=:token", { ":token": record.token }), join);
}

async function prepareChallenge(record, join) {
  if (!record) return { duplicate: true };
  const now = Date.now();
  if (record.expires_at <= now) {
    await runMaintenance({ token: record.token, excludeJoinKey: record.join_key });
    return { expired: true };
  }
  const owner = Math.max(now, record.updated_at + 1);
  const lock = await db.run(`UPDATE pending_joins SET status='reviewing', updated_at=:owner
    WHERE token=:token AND status=:status AND updated_at=:previous
      AND (status='preparing' OR (status='reviewing' AND updated_at<=:stale))`, {
    ":token": record.token, ":status": record.status, ":previous": record.updated_at,
    ":owner": owner, ":stale": now - OPERATION_LEASE_MS,
  });
  if (!lock.rowsAffected) {
    const current = await db.get("SELECT status FROM pending_joins WHERE token=:token", { ":token": record.token });
    if (current?.status === "reviewing") throw new Error("Join request review is busy; retry delivery");
    return { duplicate: true };
  }
  record.updated_at = owner;
  let config;
  let review;
  try {
    if (join.from.is_bot) {
      review = { decision: "reject", source: "bot_account" };
    } else if (hasObviousAdName(record.display_name)) {
      review = { decision: "reject", source: "name_ad" };
    } else {
      config = await getConfig();
      review = await reviewApplicant(join, config, record.display_name);
    }
  } catch (error) {
    await db.run(`UPDATE pending_joins SET status='preparing', updated_at=:now
      WHERE token=:token AND status='reviewing' AND updated_at=:owner`, {
      ":token": record.token, ":owner": owner, ":now": Math.max(Date.now(), owner + 1),
    });
    throw error;
  }
  const saved = await db.run(`UPDATE pending_joins SET review_source=:source
    WHERE token=:token AND status='reviewing' AND updated_at=:owner`, {
    ":source": review.source, ":token": record.token, ":owner": owner,
  });
  if (!saved.rowsAffected) return { duplicate: true };
  record.review_source = review.source;
  if (review.decision === "reject") {
    const rejected = await db.run(`UPDATE pending_joins SET status='failed', updated_at=:now
      WHERE token=:token AND status='reviewing' AND updated_at=:owner`, {
      ":token": record.token, ":owner": owner, ":now": Math.max(Date.now(), owner + 1),
    });
    if (!rejected.rowsAffected) return { duplicate: true };
    await runMaintenance({ token: record.token, excludeJoinKey: record.join_key });
    return { rejected: true };
  }
  if (review.decision === "approve") {
    try {
      const result = await approveRequest(record, { auto: true });
      if (result === "admitted") return { admitted: true, autoApproved: true };
      if (result === "missing") return { requestGone: true };
      return { processing: true };
    } catch (error) {
      // Only definitive Telegram refusals release the approval lease. Never
      // send a challenge or decline after an ambiguous approval/write failure.
      if (!(error?.code >= 400 && error.code < 500)) return { processing: true };
      const current = await db.get("SELECT * FROM pending_joins WHERE token=:token", { ":token": record.token });
      if (!current || current.status !== "reviewing" || current.review_source !== "ai_approve"
        || current.updated_at !== record.updated_at) return { processing: true };
      record = current;
      console.warn("automatic approval refused; falling back to interactive verification");
    }
  }
  const delivery = await deliverChallenge(record, config);
  if (delivery === "expired") return { expired: true };
  return { challenge: true, requestOpen: true };
}

export async function createDemo(user, chatId) {
  const now = Date.now();
  const record = {
    token: await randomToken(),
    join_key: `demo:${user.id}`,
    chat_id: chatId,
    user_id: user.id,
    user_chat_id: chatId,
    chat_title: "TeleWatchdog Demo",
    display_name: displayName(user),
    locale: detectLocale(user.language_code),
    kind: "demo",
    request_date: Math.floor(now / 1000),
    update_id: 0,
    created_at: now,
    expires_at: now + CHALLENGE_TTL_MS,
    request_closed: 1,
    review_source: "demo",
  };
  const old = await db.get("SELECT * FROM pending_joins WHERE join_key=:key", { ":key": record.join_key });
  if (!await saveChallenge(record)) throw new Error("Demo cleanup is busy; retry delivery");
  if (old) await deletePrompt(old);
  await deliverChallenge(record, await getConfig());
  return { sent: true };
}

async function deliverChallenge(record, config) {
  const text = copy(record.locale);
  const status = record.kind === "demo" ? "preparing" : "reviewing";
  const current = await db.get("SELECT status, updated_at, expires_at FROM pending_joins WHERE token=:token", { ":token": record.token });
  if (!current || current.status !== status || (record.kind === "join" && current.updated_at !== record.updated_at)) return;
  record.updated_at = current.updated_at;
  if (current.expires_at <= Date.now()) {
    const expired = await db.run(`UPDATE pending_joins SET status='expired', updated_at=:now
      WHERE token=:token AND status=:status AND updated_at=:owner`, {
      ":token": record.token, ":status": status, ":owner": record.updated_at,
      ":now": Math.max(Date.now(), record.updated_at + 1),
    });
    if (expired.rowsAffected) await runMaintenance({ token: record.token, excludeJoinKey: record.join_key });
    return "expired";
  }
  let message;
  try {
    message = await api.sendMessage({
      chat_id: record.user_chat_id,
      text: record.kind === "demo" ? text.test : text.prompt(record.chat_title),
      reply_markup: { inline_keyboard: [[{
        text: text.open,
        web_app: { url: `${config.MINI_APP_ORIGIN}/?token=${record.token}` },
      }]] },
    });
  } catch (error) {
    // Persist the failed delivery before attempting closure. If Telegram is
    // unavailable too, maintenance retains and retries the unresolved request.
    await db.run("UPDATE pending_joins SET status='failed', updated_at=:now WHERE token=:token AND status=:status AND updated_at=:owner", {
      ":token": record.token, ":now": Math.max(Date.now(), record.updated_at + 1), ":status": status, ":owner": record.updated_at,
    });
    await runMaintenance({ token: record.token, excludeJoinKey: record.join_key });
    if (record.kind === "demo") throw error;
    console.warn("verification prompt unavailable; request closure queued", { chatId: record.chat_id, userId: record.user_id });
    return;
  }
  // Save prompt + state atomically. A failed database write is not a failed DM;
  // never decline a legitimate applicant just because recording delivery failed.
  try {
    const saved = await db.run(`UPDATE pending_joins SET status='pending', verify_message_id=:message, updated_at=:now
      WHERE token=:token AND status=:status AND updated_at=:owner`, {
      ":token": record.token, ":message": message.message_id, ":status": status,
      ":owner": record.updated_at, ":now": Math.max(Date.now(), record.updated_at + 1),
    });
    if (!saved.rowsAffected) await deletePrompt({ ...record, verify_message_id: message.message_id });
  } catch (error) {
    await deletePrompt({ ...record, verify_message_id: message.message_id });
    await db.run(`UPDATE pending_joins SET status='preparing', updated_at=:now
      WHERE token=:token AND status=:status AND updated_at=:owner`, {
      ":token": record.token, ":status": status, ":owner": record.updated_at,
      ":now": Math.max(Date.now(), record.updated_at + 1),
    });
    throw error;
  }
  console.log("verification ready; original request kept open", { chatId: record.chat_id, userId: record.user_id, kind: record.kind });
}
