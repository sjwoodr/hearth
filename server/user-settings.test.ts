import { describe, expect, it } from 'vitest';
import { call, setupApp, signIn } from './testing.ts';

describe("a user's own settings", () => {
  it('starts at normal speed with times hidden, and keeps what each user sets for them alone', async () => {
    const ctx = setupApp();
    const alice = await signIn(ctx, 'alice');
    const bob = await signIn(ctx, 'bob');
    expect(await (await call(ctx.app, alice, 'GET', '/settings')).json()).toEqual({ speechRate: 1, showTimes: false });
    expect(await (await call(ctx.app, alice, 'PUT', '/settings', { speechRate: 0.75 })).json()).toEqual({ speechRate: 0.75, showTimes: false });
    expect(await (await call(ctx.app, alice, 'PUT', '/settings', { showTimes: true })).json()).toEqual({ speechRate: 0.75, showTimes: true });
    expect((await (await call(ctx.app, alice, 'GET', '/me')).json()).settings).toEqual({ speechRate: 0.75, showTimes: true });
    expect(await (await call(ctx.app, bob, 'GET', '/settings')).json()).toEqual({ speechRate: 1, showTimes: false });
  });

  it('refuses a speed not offered or a show-times that is not on or off, changing nothing', async () => {
    const ctx = setupApp();
    const alice = await signIn(ctx, 'alice');
    for (const body of [{ speechRate: 2 }, { speechRate: '1.25' }, { speechRate: 0.6 }, { showTimes: 1 }, { showTimes: 'yes' }, { speechRate: 1.5, showTimes: 'no' }]) {
      expect((await call(ctx.app, alice, 'PUT', '/settings', body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await call(ctx.app, alice, 'PUT', '/settings', 'nonsense')).status).toBe(400);
    expect(await (await call(ctx.app, alice, 'GET', '/settings')).json()).toEqual({ speechRate: 1, showTimes: false });
    // Something else in the body is ignored, and so can't be written anywhere.
    expect(await (await call(ctx.app, alice, 'PUT', '/settings', { speechRate: 1.25, role: 'admin' })).json()).toEqual({ speechRate: 1.25, showTimes: false });
    expect((await (await call(ctx.app, alice, 'GET', '/me')).json()).isAdmin).toBe(false);
  });

  it('reads a speed no longer offered as normal speed', async () => {
    const ctx = setupApp();
    const alice = await signIn(ctx, 'alice');
    ctx.db.prepare("UPDATE users SET speech_rate = 3 WHERE username = 'alice'").run();
    expect((await (await call(ctx.app, alice, 'GET', '/settings')).json()).speechRate).toBe(1);
  });

  it('needs a session', async () => {
    const ctx = setupApp();
    expect((await call(ctx.app, '', 'GET', '/settings')).status).toBe(401);
  });
});
