-- Each user's own settings (user-settings.ts, the Settings dialog): how fast replies are read aloud
-- (shared/stretch.ts: 0.5 to 1.5, 1 is as the voice speaks) and whether every message shows its time.
ALTER TABLE users ADD COLUMN speech_rate REAL NOT NULL DEFAULT 1;
ALTER TABLE users ADD COLUMN show_times INTEGER NOT NULL DEFAULT 0;
