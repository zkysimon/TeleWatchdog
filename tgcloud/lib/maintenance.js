import { db } from "sdk";
import { OPERATION_LEASE_MS } from "./config.js";
import { declineExpired } from "./admission.js";
import { retryPrompts } from "./prompt.js";
import { pruneExpired } from "./store.js";

// These are opportunities, not timers. A quiet bot cannot wake itself up.
export async function runMaintenance({ limit = 10, token = "", excludeJoinKey = "" } = {}) {
  try {
    // An expired page should close its own request even behind a large backlog
    // or during the batch cooldown. Row leases and retry times still apply.
    if (typeof token === "string" && /^[a-f0-9]{64}$/.test(token)) await declineExpired(1, Date.now(), { token });
    const now = Date.now();
    const lease = String(now + OPERATION_LEASE_MS);
    const lock = await db.run(`INSERT INTO settings(key,value) VALUES ('maintenance_until',:lease)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE CAST(settings.value AS INTEGER)<=:now`, {
      ":lease": lease, ":now": now,
    });
    if (!lock.rowsAffected) return;
    try {
      try {
        await retryPrompts(Math.min(limit, 3), excludeJoinKey);
      } catch {
        console.warn("prompt retries deferred");
      }
      await declineExpired(limit, Date.now(), { excludeJoinKey });
      await pruneExpired();
    } finally {
      await db.run("UPDATE settings SET value=:next WHERE key='maintenance_until' AND value=:lease", {
        ":next": String(Date.now() + 5000), ":lease": lease,
      });
    }
  } catch (error) {
    // Housekeeping failures must not prevent an unrelated join or verification.
    console.warn("maintenance deferred", { error: error?.description || error?.message });
  }
}

export function withMaintenance(handler) {
  return async function (input, ctx) {
    try {
      return await handler(input, ctx);
    } finally {
      // Approve/verify first. Even an EXPIRED error is a cleanup opportunity.
      const userId = ctx?.initData?.user?.id;
      const owned = Number.isSafeInteger(userId) && typeof input?.token === "string" && /^[a-f0-9]{64}$/.test(input.token)
        ? await db.get("SELECT token FROM pending_joins WHERE token=:token AND user_id=:user", { ":token": input.token, ":user": userId }).catch(() => null)
        : null;
      await runMaintenance({ limit: 3, token: owned?.token || "" });
    }
  };
}
