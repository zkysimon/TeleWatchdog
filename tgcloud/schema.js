import { table, integer, text, index } from "sdk/db";

export const settings = table("settings", {
  key: text().primaryKey(),
  value: text().notNull(),
});

export const pendingJoins = table("pending_joins", {
  token: text().primaryKey(),
  join_key: text().notNull().unique(),
  chat_id: integer().notNull(),
  user_id: integer().notNull(),
  user_chat_id: integer().notNull(),
  chat_title: text().notNull(),
  display_name: text().notNull(),
  locale: text().notNull(),
  kind: text().notNull(),
  status: text().notNull(),
  request_date: integer().notNull(),
  update_id: integer().notNull().default(0),
  created_at: integer().notNull(),
  updated_at: integer().notNull(),
  expires_at: integer().notNull(),
  request_closed: integer().notNull().default(0),
  cleanup_attempts: integer().notNull().default(0),
  cleanup_retry_at: integer().notNull().default(0),
  verify_message_id: integer(),
  review_source: text(),
}, (t) => ({
  expiry: index("idx_pending_expiry").on(t.status, t.expires_at),
  user: index("idx_pending_user").on(t.user_id, t.created_at),
}));

export const rejections = table("rejections", {
  event_id: text().primaryKey(),
  chat_id: integer().notNull(),
  user_id: integer().notNull(),
  created_at: integer().notNull(),
}, (t) => ({
  recent: index("idx_rejections_recent").on(t.chat_id, t.user_id, t.created_at),
}));

export const biometricCredentials = table("biometric_credentials", {
  key: text().primaryKey(),
  token_hash: text().notNull(),
  updated_at: integer().notNull(),
  expires_at: integer().notNull(),
});
