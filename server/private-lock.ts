// The private-chat lock (owner's request, 2026-11-29). With a PIN set in Settings, a private chat with messages
// hides behind a lock screen as soon as the page is hidden (the phone locks, the home screen, another app or tab,
// a minimized window) or after 5 minutes untouched, and reading aloud stops; only the PIN, or the account's
// password, brings it back. The page does the hiding (client/src/private-lock.ts, PrivateLock.tsx); this checks.
//
// - The PIN is checked here, never on the phone: stored as an scrypt hash like the password (migration 027),
//   never sent back, never in /me or /settings (only whether one is set).
// - Wrong tries count per user, MAX_UNLOCK_TRIES in 15 minutes, then 15 minutes of refusals: a 4-digit PIN is only
//   10,000 guesses. The page ends the private chat on the last wrong try (its transcript lives only there), so the
//   worst a stranger with the phone can do is lose it, never read it.
// - Setting, changing or removing the PIN needs the account's password: otherwise anyone holding the unlocked
//   phone could set a new PIN in another tab and use it on the locked one. Those checks have their own count, so
//   a run of wrong PINs doesn't also block the owner from Settings.
import type { Context, Hono } from 'hono';
import { isPin, MAX_UNLOCK_TRIES, PIN_MAX_DIGITS, PIN_MIN_DIGITS } from '../shared/private-lock.ts';
import type { DB } from './db.ts';
import { hashPassword, verifyPassword } from './passwords.ts';
import type { SessionUser } from './sessions.ts';
import { LoginThrottle } from './throttle.ts';

type Env = { Variables: { user: SessionUser } };

const MINUTE = 60_000;

const hashes = (db: DB, userId: number) =>
  db.prepare('SELECT password_hash, private_pin_hash FROM users WHERE id = ?').get(userId) as
    | { password_hash: string; private_pin_hash: string | null }
    | undefined;

/** Whether this user has a PIN, so their private chats lock. */
export const hasPrivateLock = (db: DB, userId: number) => !!hashes(db, userId)?.private_pin_hash;

export function registerPrivateLockRoutes(
  api: Hono<Env>,
  db: DB,
  checks = new LoginThrottle(MAX_UNLOCK_TRIES, 15 * MINUTE, 15 * MINUTE),
): void {
  const refused = (c: Context<Env>, key: string) => {
    const wait = checks.retryAfter(key);
    if (!wait) return undefined;
    const seconds = Math.ceil(wait / 1000);
    c.header('Retry-After', String(seconds));
    return c.json({ error: 'Too many wrong tries. Try again later.', retryAfterSeconds: seconds }, 429);
  };
  const passwordOk = async (userId: number, password: unknown) =>
    typeof password === 'string' && password !== '' && verifyPassword(password, hashes(db, userId)?.password_hash ?? '');
  // 403, not 401: the page treats a 401 as signed out.
  const wrongPassword = (c: Context<Env>) => c.json({ error: "That isn't your password." }, 403);

  // Sets or changes the PIN.
  api.put('/private-lock', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const id = c.get('user').id;
    const key = `password:${id}`;
    const wait = refused(c, key);
    if (wait) return wait;
    if (!isPin(body?.pin)) return c.json({ error: `A PIN is ${PIN_MIN_DIGITS} to ${PIN_MAX_DIGITS} digits.` }, 400);
    if (!(await passwordOk(id, body?.password))) {
      checks.fail(key);
      return wrongPassword(c);
    }
    checks.succeed(key);
    db.prepare('UPDATE users SET private_pin_hash = ? WHERE id = ?').run(await hashPassword(body.pin), id);
    return c.json({ privateLock: true });
  });

  // Turns the lock off.
  api.delete('/private-lock', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const id = c.get('user').id;
    const key = `password:${id}`;
    const wait = refused(c, key);
    if (wait) return wait;
    if (!(await passwordOk(id, body?.password))) {
      checks.fail(key);
      return wrongPassword(c);
    }
    checks.succeed(key);
    db.prepare('UPDATE users SET private_pin_hash = NULL WHERE id = ?').run(id);
    return c.json({ privateLock: false });
  });

  // Unlocks a locked private chat with the PIN, or the account's password. A wrong one answers 200 with the tries
  // left, so the page can say so; at 0 it ends the private chat.
  api.post('/private-lock/unlock', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const id = c.get('user').id;
    const key = `unlock:${id}`;
    const wait = refused(c, key);
    if (wait) return wait;
    const stored = hashes(db, id);
    // No PIN any more (turned off elsewhere, which took the password): there's nothing to check.
    if (!stored?.private_pin_hash) return c.json({ unlocked: true });
    const { pin, password } = body ?? {};
    let ok: boolean;
    if (typeof pin === 'string' && pin !== '') ok = isPin(pin) && (await verifyPassword(pin, stored.private_pin_hash));
    else if (typeof password === 'string' && password !== '') ok = await verifyPassword(password, stored.password_hash);
    else return c.json({ error: 'Send the PIN, or your password.' }, 400);
    if (ok) {
      checks.succeed(key);
      return c.json({ unlocked: true });
    }
    checks.fail(key);
    return c.json({ unlocked: false, triesLeft: checks.triesLeft(key) });
  });
}
