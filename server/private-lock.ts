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
// - The same PIN opens locked chats (locked-chats.ts): POST /locked/unlock hands the page their key, and its wrong
//   tries count with these. Setting or changing the PIN wraps that key again under the new PIN and the password (the
//   one moment both are here); turning the PIN off would leave locked chats that nothing opens, so it's refused while
//   there are any, unless the user asks for them to be deleted with it.
import type { Context, Hono } from 'hono';
import { isPin, MAX_UNLOCK_TRIES, PIN_MAX_DIGITS, PIN_MIN_DIGITS } from '../shared/private-lock.ts';
import type { DB } from './db.ts';
import type { LockedStore } from './locked-chats.ts';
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
  opts: { checks?: LoginThrottle; locked?: LockedStore } = {},
): void {
  const checks = opts.checks ?? new LoginThrottle(MAX_UNLOCK_TRIES, 15 * MINUTE, 15 * MINUTE);
  const locked = opts.locked;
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
    // Locked chats' key, wrapped again under the new PIN. If an admin reset the password since it was made, the
    // password no longer opens it, and the current PIN has to.
    if (locked?.enabled) {
      const currentPin = isPin(body.currentPin) ? body.currentPin : undefined;
      if ((await locked.setPin(id, body.pin, body.password as string, currentPin)) === 'needs-current-pin') {
        if (currentPin) checks.fail(key);
        return c.json(
          {
            error: currentPin
              ? "That isn't your current PIN."
              : 'Your password was reset since your locked chats were made, so changing the PIN needs your current PIN too.',
            needsCurrentPin: true,
          },
          409,
        );
      }
    }
    checks.succeed(key);
    db.prepare('UPDATE users SET private_pin_hash = ? WHERE id = ?').run(await hashPassword(body.pin), id);
    return c.json({ privateLock: true, lockedChats: locked?.status(id) ?? 'off' });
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
    // Without the PIN nothing would open their locked chats or locked memories: only with them deleted, when they say so.
    const lockedChats = locked?.count(id) ?? 0;
    const lockedMemories = locked?.hasMemories(id) ?? false;
    if ((lockedChats > 0 || lockedMemories) && body?.deleteLockedChats !== true) {
      const chats = lockedChats > 0 ? `${lockedChats} locked chat${lockedChats === 1 ? '' : 's'}` : '';
      const what = [chats, lockedMemories ? 'memories from locked chats' : ''].filter(Boolean).join(' and ');
      const both = lockedChats + (lockedMemories ? 1 : 0) > 1 || lockedMemories;
      return c.json(
        {
          error: `You have ${what}, which only your PIN opens. Turning the lock off deletes ${both ? 'them' : 'it'}.`,
          lockedChats,
          lockedMemories,
        },
        409,
      );
    }
    locked?.removeAll(id);
    db.prepare('UPDATE users SET private_pin_hash = NULL WHERE id = ?').run(id);
    return c.json({ privateLock: false, lockedChats: locked?.status(id) ?? 'off' });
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

  // The key to their locked chats, for the page to hold while it's in use, from the PIN or the password. Wrong tries
  // count with the private-chat lock's; at the limit nothing is lost (the chats are saved), they just wait.
  api.post('/locked/unlock', async (c) => {
    if (!locked?.enabled) return c.json({ error: 'Not found' }, 404);
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const id = c.get('user').id;
    const key = `unlock:${id}`;
    const wait = refused(c, key);
    if (wait) return wait;
    if (!locked.hasKey(id) || !hashes(db, id)?.private_pin_hash) {
      return c.json({ error: 'Locked chats need your PIN: set it (again) in Settings, under Private chats.', setup: true }, 409);
    }
    const { pin, password } = body ?? {};
    let opened: string | undefined;
    if (typeof pin === 'string' && pin !== '') opened = isPin(pin) ? await locked.unlock(id, 'pin', pin) : undefined;
    else if (typeof password === 'string' && password !== '') {
      if (await verifyPassword(password, hashes(db, id)?.password_hash ?? '')) {
        checks.succeed(key);
        opened = await locked.unlock(id, 'password', password);
        // The right password that no longer opens the key: an admin reset it after the key was made.
        if (!opened) return c.json({ error: 'Your password was reset since your locked chats were made, so only your PIN opens them.', stale: true }, 409);
      }
    } else return c.json({ error: 'Send the PIN, or your password.' }, 400);
    if (opened) {
      checks.succeed(key);
      return c.json({ unlocked: true, key: opened });
    }
    checks.fail(key);
    return c.json({ unlocked: false, triesLeft: checks.triesLeft(key) });
  });
}
