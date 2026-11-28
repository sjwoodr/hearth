-- A reading speed per language (owner, 2026-11-28: English at 1x or 1.25x, French at 0.75x): each starts
-- from the one speed migration 024 added, which is no longer read.
ALTER TABLE users ADD COLUMN english_speech_rate REAL NOT NULL DEFAULT 1;
ALTER TABLE users ADD COLUMN french_speech_rate REAL NOT NULL DEFAULT 1;
UPDATE users SET english_speech_rate = speech_rate, french_speech_rate = speech_rate;
