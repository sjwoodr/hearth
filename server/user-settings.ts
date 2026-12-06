// A user's own settings, from the Settings dialog: how fast replies are read aloud, per language (a
// learner may want French slower than English), whether every message shows when it was sent, and whether
// their private chats lock, and an admin's debug view of the model's slots (a PIN is set; private-lock.ts sets it and checks it, and never sends it back). Both only change what that user sees and hears; the voices themselves
// live with the speech routes (speech.ts), and what only admins may change with the model routes.
import type { Hono } from 'hono';
import { SPEECH_LANGUAGES, type SpeechLanguage } from '../shared/speech.ts';
import { isSpeechRate, toSpeechRate, type SpeechRate } from '../shared/stretch.ts';
import type { DB } from './db.ts';
import type { LockedStatus, LockedStore } from './locked-chats.ts';
import type { SessionUser } from './sessions.ts';

type Env = { Variables: { user: SessionUser } };

export type UserSettings = {
  speechRates: Record<SpeechLanguage, SpeechRate>;
  showTimes: boolean;
  /** Admins' debug view: the Ollama slot under each reply that streams in (chat.ts sends it only to admins). */
  showSlots: boolean;
  privateLock: boolean;
  /** Whether they can use locked chats (locked-chats.ts): off on this server, setup (a PIN first), or ready. */
  lockedChats: LockedStatus;
};

// Fixed column names, so nothing from a request is ever put into the SQL.
const RATE_COLUMN: Record<SpeechLanguage, string> = { english: 'english_speech_rate', french: 'french_speech_rate' };

export function userSettings(db: DB, userId: number, locked?: LockedStore): UserSettings {
  const row = db
    .prepare('SELECT english_speech_rate, french_speech_rate, show_times, show_slots, private_pin_hash IS NOT NULL AS private_lock FROM users WHERE id = ?')
    .get(userId) as
    | { english_speech_rate: number; french_speech_rate: number; show_times: number; show_slots: number; private_lock: number }
    | undefined;
  // A rate no longer offered (the list changed) reads as normal speed.
  const rate = (value: number | undefined): SpeechRate => (isSpeechRate(value) ? toSpeechRate(value) : 1);
  return {
    speechRates: { english: rate(row?.english_speech_rate), french: rate(row?.french_speech_rate) },
    showTimes: row?.show_times === 1,
    showSlots: row?.show_slots === 1,
    privateLock: row?.private_lock === 1,
    lockedChats: locked?.status(userId) ?? 'off',
  };
}

/** `speechRates` from a request: some of the languages, each a speed on the slider; undefined if anything else. */
function parseRates(value: unknown): Partial<Record<SpeechLanguage, SpeechRate>> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>);
  const valid = entries.every(([language, rate]) => SPEECH_LANGUAGES.some((l) => l === language) && isSpeechRate(rate));
  return valid ? (Object.fromEntries(entries) as Partial<Record<SpeechLanguage, SpeechRate>>) : undefined;
}

export function registerSettingsRoutes(api: Hono<Env>, db: DB, locked?: LockedStore): void {
  api.get('/settings', (c) => c.json(userSettings(db, c.get('user').id, locked)));

  // Only what's sent changes; anything else in the body is ignored.
  api.put('/settings', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object') return c.json({ error: 'Send the settings to change.' }, 400);
    const { speechRates, speechRate, showTimes, showSlots } = body as Record<string, unknown>;
    const rates = speechRates === undefined ? {} : parseRates(speechRates);
    if (!rates) return c.json({ error: 'Pick one of the speeds offered, for English or French.' }, 400);
    // One speed for both: a page from before there was one per language.
    if (speechRate !== undefined && !isSpeechRate(speechRate)) return c.json({ error: 'Pick one of the speeds offered.' }, 400);
    if (showTimes !== undefined && typeof showTimes !== 'boolean') return c.json({ error: 'Show times is on or off.' }, 400);
    if (showSlots !== undefined && typeof showSlots !== 'boolean') return c.json({ error: 'Show slots is on or off.' }, 400);
    const id = c.get('user').id;
    const both = speechRate === undefined ? {} : { english: speechRate, french: speechRate };
    // Stored tidy: a slider can send 0.8500000000000001.
    for (const [language, rate] of Object.entries({ ...both, ...rates }) as [SpeechLanguage, SpeechRate][]) {
      db.prepare(`UPDATE users SET ${RATE_COLUMN[language]} = ? WHERE id = ?`).run(toSpeechRate(rate), id);
    }
    if (showTimes !== undefined) db.prepare('UPDATE users SET show_times = ? WHERE id = ?').run(showTimes ? 1 : 0, id);
    if (showSlots !== undefined) db.prepare('UPDATE users SET show_slots = ? WHERE id = ?').run(showSlots ? 1 : 0, id);
    return c.json(userSettings(db, id, locked));
  });
}
