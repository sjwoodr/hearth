-- Locked chats (server/locked-chats.ts, locked-crypto.ts): saved for use on any device, but only as ciphertext.
--
-- locked_keys: each user's key for their locked chats, never stored as is: wrapped under their PIN and under their
-- password (each mixed with a server secret that isn't in the database), plus a check that a key the page sends is
-- theirs. Made when they set or change their PIN.
CREATE TABLE locked_keys (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  pin_wrap TEXT NOT NULL,
  password_wrap TEXT NOT NULL,
  key_check TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- locked_chats: one row per chat, the whole chat sealed in `body` (title, messages, summary, the model's notes). Only
-- who owns it and when it was made and last changed are readable. Nothing else reads this table: not search, memory
-- extraction, summaries in the worker, retitling, look-back or the admin console.
CREATE TABLE locked_chats (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX locked_chats_by_user ON locked_chats(user_id, updated_at);
