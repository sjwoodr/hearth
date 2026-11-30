import { describe, expect, it } from 'vitest';
import { MAX_UNLOCK_TRIES } from '../shared/private-lock.ts';
import { call, setupApp, signIn } from './testing.ts';
import { LoginThrottle } from './throttle.ts';

const PASSWORD = 'a good password'; // signIn's
const json = async (res: Response) => ({ status: res.status, body: await res.json() });

async function withPin(pin = '2468') {
  const ctx = setupApp();
  const alice = await signIn(ctx, 'alice');
  expect((await call(ctx.app, alice, 'PUT', '/private-lock', { pin, password: PASSWORD })).status).toBe(200);
  return { ctx, alice };
}

describe('the private-chat lock', () => {
  it("starts off; a PIN needs the account's password, and only whether one is set is ever sent back", async () => {
    const ctx = setupApp();
    const alice = await signIn(ctx, 'alice');
    expect((await json(await call(ctx.app, alice, 'GET', '/settings'))).body.privateLock).toBe(false);

    const wrong = await json(await call(ctx.app, alice, 'PUT', '/private-lock', { pin: '2468', password: 'not it at all' }));
    expect(wrong).toEqual({ status: 403, body: { error: "That isn't your password." } });
    expect((await call(ctx.app, alice, 'PUT', '/private-lock', { pin: '2468' })).status).toBe(403);
    for (const pin of ['246', '123456789', '24a8', ' 2468', 2468, null])
      expect((await call(ctx.app, alice, 'PUT', '/private-lock', { pin, password: PASSWORD })).status, String(pin)).toBe(400);
    expect((await json(await call(ctx.app, alice, 'GET', '/settings'))).body.privateLock).toBe(false);

    expect(await json(await call(ctx.app, alice, 'PUT', '/private-lock', { pin: '2468', password: PASSWORD }))).toEqual({
      status: 200,
      body: { privateLock: true, lockedChats: 'ready' },
    });
    const stored = ctx.db.prepare("SELECT private_pin_hash AS h FROM users WHERE username = 'alice'").get() as { h: string };
    expect(stored.h).toMatch(/^scrypt\$/);
    expect(stored.h).not.toContain('2468');
    for (const path of ['/me', '/settings']) {
      const text = await (await call(ctx.app, alice, 'GET', path)).text();
      expect(JSON.parse(text).privateLock ?? JSON.parse(text).settings.privateLock, path).toBe(true);
      expect(text, path).not.toContain(stored.h);
      expect(text, path).not.toContain('scrypt');
    }
    // An 8-digit PIN works too, and replaces the first.
    expect((await call(ctx.app, alice, 'PUT', '/private-lock', { pin: '13572468', password: PASSWORD })).status).toBe(200);
    expect((await json(await call(ctx.app, alice, 'POST', '/private-lock/unlock', { pin: '2468' }))).body.unlocked).toBe(false);
    expect((await json(await call(ctx.app, alice, 'POST', '/private-lock/unlock', { pin: '13572468' }))).body).toEqual({ unlocked: true });
  });

  it('unlocks with the PIN or the password; wrong tries answer 200 with what is left, then refuse for a while', async () => {
    const { ctx, alice } = await withPin();
    const unlock = async (secret: object) => json(await call(ctx.app, alice, 'POST', '/private-lock/unlock', secret));
    expect(await unlock({ pin: '2468' })).toEqual({ status: 200, body: { unlocked: true } });
    expect(await unlock({ password: PASSWORD })).toEqual({ status: 200, body: { unlocked: true } });
    expect((await unlock({})).status).toBe(400);
    expect((await unlock({ pin: '' })).status).toBe(400);

    expect(await unlock({ pin: '1111' })).toEqual({ status: 200, body: { unlocked: false, triesLeft: MAX_UNLOCK_TRIES - 1 } });
    expect(await unlock({ password: 'not it at all' })).toEqual({ status: 200, body: { unlocked: false, triesLeft: MAX_UNLOCK_TRIES - 2 } });
    // A right one clears the count.
    expect((await unlock({ pin: '2468' })).body.unlocked).toBe(true);
    for (let left = MAX_UNLOCK_TRIES - 1; left >= 0; left--) expect((await unlock({ pin: 'abcd' })).body).toEqual({ unlocked: false, triesLeft: left });
    const refused = await call(ctx.app, alice, 'POST', '/private-lock/unlock', { pin: '2468' });
    expect(refused.status).toBe(429);
    expect(refused.headers.get('Retry-After')).toBe('900');
    expect(await refused.json()).toEqual({ error: 'Too many wrong tries. Try again later.', retryAfterSeconds: 900 });
    expect((await unlock({ password: PASSWORD })).status).toBe(429);
  });

  it("keeps each user's PIN and wrong tries their own", async () => {
    const { ctx, alice } = await withPin('2468');
    const bob = await signIn(ctx, 'bob');
    expect((await json(await call(ctx.app, bob, 'GET', '/settings'))).body.privateLock).toBe(false);
    await call(ctx.app, bob, 'PUT', '/private-lock', { pin: '9753', password: PASSWORD });
    expect((await json(await call(ctx.app, bob, 'POST', '/private-lock/unlock', { pin: '2468' }))).body.unlocked).toBe(false);
    for (let i = 0; i < MAX_UNLOCK_TRIES; i++) await call(ctx.app, alice, 'POST', '/private-lock/unlock', { pin: '0000' });
    expect((await call(ctx.app, alice, 'POST', '/private-lock/unlock', { pin: '2468' })).status).toBe(429);
    expect((await json(await call(ctx.app, bob, 'POST', '/private-lock/unlock', { pin: '9753' }))).body).toEqual({ unlocked: true });
  });

  it('turns off only with the password; with no PIN there is nothing to check', async () => {
    const { ctx, alice } = await withPin();
    expect((await call(ctx.app, alice, 'DELETE', '/private-lock', { password: 'not it at all' })).status).toBe(403);
    expect((await call(ctx.app, alice, 'DELETE', '/private-lock', {})).status).toBe(403);
    expect((await json(await call(ctx.app, alice, 'GET', '/settings'))).body.privateLock).toBe(true);
    expect(await json(await call(ctx.app, alice, 'DELETE', '/private-lock', { password: PASSWORD }))).toEqual({ status: 200, body: { privateLock: false, lockedChats: 'setup' } });
    expect((await json(await call(ctx.app, alice, 'GET', '/settings'))).body.privateLock).toBe(false);
    expect(ctx.db.prepare("SELECT private_pin_hash AS h FROM users WHERE username = 'alice'").get()).toEqual({ h: null });
    expect((await json(await call(ctx.app, alice, 'POST', '/private-lock/unlock', { pin: '0000' }))).body).toEqual({ unlocked: true });
  });

  it('counts password checks for the PIN apart from unlock tries', async () => {
    const { ctx, alice } = await withPin();
    for (let i = 0; i < MAX_UNLOCK_TRIES; i++)
      expect((await call(ctx.app, alice, 'PUT', '/private-lock', { pin: '1357', password: 'not it at all' })).status).toBe(403);
    expect((await call(ctx.app, alice, 'PUT', '/private-lock', { pin: '1357', password: PASSWORD })).status).toBe(429);
    expect((await call(ctx.app, alice, 'DELETE', '/private-lock', { password: PASSWORD })).status).toBe(429);
    // The PIN still unlocks; and a run of wrong PINs doesn't keep the owner out of the PIN's settings.
    expect((await json(await call(ctx.app, alice, 'POST', '/private-lock/unlock', { pin: '2468' }))).body).toEqual({ unlocked: true });

    const other = await withPin();
    for (let i = 0; i < MAX_UNLOCK_TRIES; i++) await call(other.ctx.app, other.alice, 'POST', '/private-lock/unlock', { pin: '0000' });
    expect((await call(other.ctx.app, other.alice, 'PUT', '/private-lock', { pin: '1357', password: PASSWORD })).status).toBe(200);
  });
});

describe('LoginThrottle.triesLeft', () => {
  it('counts down within the window, is 0 while locked, and starts over after', () => {
    let t = 0;
    const throttle = new LoginThrottle(3, 1000, 5000, () => t);
    expect(throttle.triesLeft('k')).toBe(3);
    throttle.fail('k');
    expect(throttle.triesLeft('k')).toBe(2);
    t = 2000; // the window has passed
    expect(throttle.triesLeft('k')).toBe(3);
    throttle.fail('k');
    throttle.fail('k');
    throttle.fail('k');
    expect(throttle.triesLeft('k')).toBe(0);
    expect(throttle.retryAfter('k')).toBe(5000);
    t = 7001;
    expect(throttle.triesLeft('k')).toBe(3);
    throttle.succeed('k');
    expect(throttle.triesLeft('k')).toBe(3);
  });
});
