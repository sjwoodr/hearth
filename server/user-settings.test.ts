import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { connect, migrate } from './db.ts';
import { call, setupApp, signIn } from './testing.ts';

const NORMAL = { english: 1, french: 1 };

describe("a user's own settings", () => {
  it('starts at normal speed in both languages with times hidden, and keeps what each user sets for them alone', async () => {
    const ctx = setupApp();
    const alice = await signIn(ctx, 'alice');
    const bob = await signIn(ctx, 'bob');
    expect(await (await call(ctx.app, alice, 'GET', '/settings')).json()).toEqual({ speechRates: NORMAL, showTimes: false, showSlots: false, privateLock: false, lockedChats: 'setup' });
    expect(await (await call(ctx.app, alice, 'PUT', '/settings', { speechRates: { french: 0.75 } })).json()).toEqual({
      speechRates: { english: 1, french: 0.75 },
      showTimes: false,

      showSlots: false,
    privateLock: false,
      lockedChats: 'setup',
    });
    expect(await (await call(ctx.app, alice, 'PUT', '/settings', { speechRates: { english: 1.25 }, showTimes: true, privateLock: false })).json()).toEqual({
      speechRates: { english: 1.25, french: 0.75 },
      showTimes: true,

      showSlots: false,
    privateLock: false,
      lockedChats: 'setup',
    });
    expect((await (await call(ctx.app, alice, 'GET', '/me')).json()).settings).toEqual({ speechRates: { english: 1.25, french: 0.75 }, showTimes: true, showSlots: false, privateLock: false, lockedChats: 'setup' });
    expect(await (await call(ctx.app, bob, 'GET', '/settings')).json()).toEqual({ speechRates: NORMAL, showTimes: false, showSlots: false, privateLock: false, lockedChats: 'setup' });
  });

  it('takes any speed on the slider, and keeps it tidy', async () => {
    const ctx = setupApp();
    const alice = await signIn(ctx, 'alice');
    expect((await (await call(ctx.app, alice, 'PUT', '/settings', { speechRates: { english: 1.15, french: 0.8500000000000001 } })).json()).speechRates).toEqual({
      english: 1.15,
      french: 0.85,
    });
    expect(ctx.db.prepare("SELECT french_speech_rate AS fr FROM users WHERE username = 'alice'").get()).toEqual({ fr: 0.85 });
  });

  it('sets both languages from one speed, as a page from before sends it', async () => {
    const ctx = setupApp();
    const alice = await signIn(ctx, 'alice');
    expect((await (await call(ctx.app, alice, 'PUT', '/settings', { speechRate: 0.5 })).json()).speechRates).toEqual({ english: 0.5, french: 0.5 });
  });

  it('refuses a speed not offered, a language it has no speed for, or a show-times that is not on or off, changing nothing', async () => {
    const ctx = setupApp();
    const alice = await signIn(ctx, 'alice');
    const bad = [
      { speechRates: { english: 2 } },
      { speechRates: { french: '0.75' } },
      { speechRates: { german: 1 } },
      { speechRates: { english: 1.25, spanish: 1 } },
      { speechRates: [0.75] },
      { speechRates: [] },
      { speechRates: 0.75 },
      { speechRates: { english: 1.25 }, speechRate: 3 },
      { speechRate: 0.62 },
      { speechRates: { french: 0.45 } },
      { speechRates: { english: 1.55 } },
      { showTimes: 1 },
      { speechRates: { english: 1.5 }, showTimes: 'no' },
    ];
    for (const body of bad) expect((await call(ctx.app, alice, 'PUT', '/settings', body)).status, JSON.stringify(body)).toBe(400);
    expect((await call(ctx.app, alice, 'PUT', '/settings', 'nonsense')).status).toBe(400);
    expect(await (await call(ctx.app, alice, 'GET', '/settings')).json()).toEqual({ speechRates: NORMAL, showTimes: false, showSlots: false, privateLock: false, lockedChats: 'setup' });
    // Something else in the body is ignored, and so can't be written anywhere.
    expect((await (await call(ctx.app, alice, 'PUT', '/settings', { speechRates: { english: 1.25 }, role: 'admin' })).json()).speechRates).toEqual({
      english: 1.25,
      french: 1,
    });
    expect((await (await call(ctx.app, alice, 'GET', '/me')).json()).isAdmin).toBe(false);
  });

  it('reads a speed no longer offered as normal speed', async () => {
    const ctx = setupApp();
    const alice = await signIn(ctx, 'alice');
    ctx.db.prepare("UPDATE users SET french_speech_rate = 3 WHERE username = 'alice'").run();
    expect((await (await call(ctx.app, alice, 'GET', '/settings')).json()).speechRates).toEqual({ english: 1, french: 1 });
  });

  it('needs a session', async () => {
    const ctx = setupApp();
    expect((await call(ctx.app, '', 'GET', '/settings')).status).toBe(401);
  });
});

describe('migration 025', () => {
  it("gives each language the one speed a user had", () => {
    const db = connect(':memory:');
    // The database as 024 left it, with a speed saved, then the rest of the migrations.
    const dir = path.join(import.meta.dirname, 'migrations');
    for (const file of fs.readdirSync(dir).filter((f) => /^\d+_.+\.sql$/.test(f) && Number.parseInt(f, 10) <= 24).sort()) {
      db.exec(fs.readFileSync(path.join(dir, file), 'utf8'));
    }
    db.pragma('user_version = 24');
    db.prepare("INSERT INTO users (username, password_hash, speech_rate) VALUES ('alice', 'x', 0.75), ('bob', 'x', 1)").run();
    migrate(db);
    expect(db.prepare('SELECT username, english_speech_rate AS en, french_speech_rate AS fr FROM users ORDER BY username').all()).toEqual([
      { username: 'alice', en: 0.75, fr: 0.75 },
      { username: 'bob', en: 1, fr: 1 },
    ]);
    db.close();
  });
});
