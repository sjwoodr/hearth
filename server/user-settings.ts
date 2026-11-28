// A user's own settings, from the Settings dialog: how fast replies are read aloud, and whether every
// message shows when it was sent. Both only change what that user sees and hears; the voices themselves
// live with the speech routes (speech.ts), and what only admins may change with the model routes.
import type { Hono } from 'hono';
import { isSpeechRate, type SpeechRate } from '../shared/stretch.ts';
import type { DB } from './db.ts';
import type { SessionUser } from './sessions.ts';

type Env = { Variables: { user: SessionUser } };

export type UserSettings = { speechRate: SpeechRate; showTimes: boolean };

export function userSettings(db: DB, userId: number): UserSettings {
  const row = db.prepare('SELECT speech_rate, show_times FROM users WHERE id = ?').get(userId) as
    | { speech_rate: number; show_times: number }
    | undefined;
  // A rate no longer offered (the list changed) reads as normal speed.
  return { speechRate: isSpeechRate(row?.speech_rate) ? row.speech_rate : 1, showTimes: row?.show_times === 1 };
}

export function registerSettingsRoutes(api: Hono<Env>, db: DB): void {
  api.get('/settings', (c) => c.json(userSettings(db, c.get('user').id)));

  // Only what's sent changes; anything else in the body is ignored.
  api.put('/settings', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object') return c.json({ error: 'Send the settings to change.' }, 400);
    const { speechRate, showTimes } = body as Record<string, unknown>;
    if (speechRate !== undefined && !isSpeechRate(speechRate)) return c.json({ error: 'Pick one of the speeds offered.' }, 400);
    if (showTimes !== undefined && typeof showTimes !== 'boolean') return c.json({ error: 'Show times is on or off.' }, 400);
    const id = c.get('user').id;
    if (speechRate !== undefined) db.prepare('UPDATE users SET speech_rate = ? WHERE id = ?').run(speechRate, id);
    if (showTimes !== undefined) db.prepare('UPDATE users SET show_times = ? WHERE id = ?').run(showTimes ? 1 : 0, id);
    return c.json(userSettings(db, id));
  });
}
