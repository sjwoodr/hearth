-- Locked memories (server/locked-memories.ts): what was learned in a user's locked chats, recalled only in their locked
-- chats. One row per user, every memory sealed in `body` with the locked chats' key (locked_keys), so only its owner and
-- when it last changed are readable. Like locked_chats, nothing else reads this table: not the worker, normal memory
-- extraction or recall, search, or the admin console.
CREATE TABLE locked_memories (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
