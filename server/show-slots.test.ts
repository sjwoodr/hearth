// Show slots (Settings, Debug): an admin's switch that adds the model's slot to their reply streams. The route
// sends `slot` events only to an admin who turned it on, so nobody else's stream changes.
import { describe, expect, it } from 'vitest';
import { call, setupApp, signIn, type TestApp } from './testing.ts';
import { setRole } from './users.ts';

async function setup() {
  const ctx = setupApp({ slots: 2, pin: { reply: 0, background: 1 } });
  const admin = await signIn(ctx, 'alice');
  setRole(ctx.db, 'alice', 'admin');
  const user = await signIn(ctx, 'bob');
  return { ...ctx, admin, user };
}

async function events(app: TestApp, cookie: string) {
  const id = ((await (await call(app, cookie, 'POST', '/conversations')).json()) as { id: number }).id;
  const res = await call(app, cookie, 'POST', `/conversations/${id}/messages`, { content: 'Hello' });
  return (await res.text())
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { type: string } & Record<string, unknown>);
}

describe('Show slots', () => {
  it('is off by default, and a setting like the others', async () => {
    const ctx = await setup();
    expect(((await (await call(ctx.app, ctx.admin, 'GET', '/settings')).json()) as { showSlots: boolean }).showSlots).toBe(false);
    const res = await call(ctx.app, ctx.admin, 'PUT', '/settings', { showSlots: true });
    expect(((await res.json()) as { showSlots: boolean }).showSlots).toBe(true);
    expect((await call(ctx.app, ctx.admin, 'PUT', '/settings', { showSlots: 'yes' })).status).toBe(400);
    expect(((await (await call(ctx.app, ctx.admin, 'GET', '/me')).json()) as { settings: { showSlots: boolean } }).settings.showSlots).toBe(true);
  });

  it("adds each model call's slot to an admin's reply stream when it's on", async () => {
    const ctx = await setup();
    ctx.model.reply = ['Hi', ' there'];
    expect((await events(ctx.app, ctx.admin)).some((e) => e.type === 'slot')).toBe(false);
    await call(ctx.app, ctx.admin, 'PUT', '/settings', { showSlots: true });
    const stream = await events(ctx.app, ctx.admin);
    expect(stream.map((e) => e.type)).toEqual(['start', 'slot', 'delta', 'delta', 'done']);
    expect(stream[1]).toEqual({ type: 'slot', slot: 0, why: 'yours', waitedMs: expect.any(Number) });
  });

  it("never sends it to someone who isn't an admin, even with the setting on", async () => {
    const ctx = await setup();
    ctx.model.reply = ['Hi'];
    await call(ctx.app, ctx.user, 'PUT', '/settings', { showSlots: true });
    expect((await events(ctx.app, ctx.user)).map((e) => e.type)).toEqual(['start', 'delta', 'done']);
  });
});
