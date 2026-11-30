-- The private-chat lock (server/private-lock.ts): each user's PIN, as an scrypt hash like the password, or NULL
-- when they haven't set one (no lock). The PIN itself is never stored.
ALTER TABLE users ADD COLUMN private_pin_hash TEXT;
