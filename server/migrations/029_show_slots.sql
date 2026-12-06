-- An admin's debug switch (user-settings.ts, the Settings dialog's Debug section): show, under each reply that
-- streams in, the Ollama slot it ran on, why, how long it waited and how long the prompt took to read (busy.ts).
ALTER TABLE users ADD COLUMN show_slots INTEGER NOT NULL DEFAULT 0;
