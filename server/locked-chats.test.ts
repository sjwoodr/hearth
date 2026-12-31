import { describe, expect, it } from 'vitest';
import { MAX_UNLOCK_TRIES } from '../shared/private-lock.ts';
import { PreemptedError } from './busy.ts';
import type { DB } from './db.ts';
import { openDb } from './db.ts';
import { createLockedSummarizer, emptyLockedBody, LOCKED_SUMMARY_WAIT_MS, lockedStore, withMessage } from './locked-chats.ts';
import { keyFromText, newChatKey, open, seal, unwrapKey, wrapKey } from './locked-crypto.ts';
import { NOTES_INSTRUCTIONS } from './chat-notes.ts';
import { call, login, sessionCookie, setupApp, signIn, TEST_LOCKED_SECRET, unstamp } from './testing.ts';
import { createUser, setPassword } from './users.ts';

const PASSWORD = 'a good password'; // signIn's
const PIN = '2468';
const SECRET = TEST_LOCKED_SECRET;
const PNG = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString('base64')}`;

type Event = { type: string; text?: string; error?: string; query?: string; messageId?: number; userMessageId?: number; title?: string; folds?: unknown[] };
const parse = async (res: Response): Promise<Event[]> =>
  res.ok
    ? (await res.text())
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Event)
    : [];
const json = async (res: Response) => ({ status: res.status, body: await res.json() });

/** Every row in every table, as a string: the place to look for anything said in a locked chat. */
const dump = (db: DB) => {
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as { name: string }[];
  return Object.fromEntries(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]));
};
const without = (tables: Record<string, unknown>, ...names: string[]) => Object.fromEntries(Object.entries(tables).filter(([n]) => !names.includes(n)));

/** A user with a PIN, signed in, holding their locked chats' key as the page would. */
async function ready(ctx: ReturnType<typeof setupApp>, name = 'alice') {
  const cookie = await signIn(ctx, name);
  expect((await call(ctx.app, cookie, 'PUT', '/private-lock', { pin: PIN, password: PASSWORD })).status).toBe(200);
  const unlocked = await json(await call(ctx.app, cookie, 'POST', '/locked/unlock', { pin: PIN }));
  expect(unlocked).toEqual({ status: 200, body: { unlocked: true, key: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) } });
  return { cookie, key: unlocked.body.key as string };
}

async function newChat(ctx: ReturnType<typeof setupApp>, who: { cookie: string; key: string }, extra: object = {}) {
  const made = await json(await call(ctx.app, who.cookie, 'POST', '/locked', { key: who.key, ...extra }));
  expect(made.status).toBe(201);
  return made.body.id as number;
}

const say = async (ctx: ReturnType<typeof setupApp>, who: { cookie: string; key: string }, id: number, content: string, extra: object = {}) => {
  const res = await call(ctx.app, who.cookie, 'POST', `/locked/${id}/messages`, { key: who.key, content, ...extra });
  return { res, events: await parse(res) };
};
const openChat = async (ctx: ReturnType<typeof setupApp>, who: { cookie: string; key: string }, id: number) =>
  json(await call(ctx.app, who.cookie, 'POST', `/locked/${id}/open`, { key: who.key }));

describe("locked chats' encryption", () => {
  it('opens a wrapped key only with the same PIN, user, kind and server secret', async () => {
    const key = newChatKey();
    const wrap = await wrapKey(SECRET, 'pin', 7, PIN, key);
    expect(wrap).not.toContain(PIN);
    expect(await unwrapKey(SECRET, 'pin', 7, PIN, wrap)).toEqual(key);
    expect(await unwrapKey(SECRET, 'pin', 7, '2469', wrap)).toBeUndefined();
    expect(await unwrapKey(SECRET, 'pin', 8, PIN, wrap)).toBeUndefined();
    expect(await unwrapKey(SECRET, 'password', 7, PIN, wrap)).toBeUndefined();
    // Without the server's secret the PIN alone opens nothing: a copy of the database isn't enough.
    expect(await unwrapKey(`${SECRET}x`, 'pin', 7, PIN, wrap)).toBeUndefined();
    expect(await unwrapKey(SECRET, 'pin', 7, PIN, `${wrap}.extra`)).toBeUndefined();
    // Each wrap is salted: the same key under the same PIN never looks the same.
    expect(await wrapKey(SECRET, 'pin', 7, PIN, key)).not.toBe(wrap);
  });

  it('opens sealed text only with its key, in its place, untouched', () => {
    const key = newChatKey();
    const sealed = seal(key, 'the secret plan', 'chat:1');
    expect(sealed).not.toContain('secret');
    expect(open(key, sealed, 'chat:1')).toBe('the secret plan');
    expect(open(newChatKey(), sealed, 'chat:1')).toBeUndefined();
    expect(open(key, sealed, 'chat:2')).toBeUndefined();
    const [v, nonce, body] = sealed.split('.');
    const flipped = Buffer.from(body!, 'base64url');
    flipped[0]! ^= 1;
    expect(open(key, [v, nonce, flipped.toString('base64url')].join('.'), 'chat:1')).toBeUndefined();
    expect(keyFromText('short')).toBeUndefined();
    expect(keyFromText(key.toString('base64url'))).toEqual(key);
  });
});

describe('locked chats', () => {
  it('are off without a server secret: no routes, and settings say so', async () => {
    const ctx = setupApp({ lockedSecret: null });
    const alice = await signIn(ctx, 'alice');
    expect((await call(ctx.app, alice, 'PUT', '/private-lock', { pin: PIN, password: PASSWORD })).status).toBe(200);
    expect((await json(await call(ctx.app, alice, 'GET', '/settings'))).body.lockedChats).toBe('off');
    expect((await call(ctx.app, alice, 'POST', '/locked/unlock', { pin: PIN })).status).toBe(404);
    expect((await call(ctx.app, alice, 'POST', '/locked/list', {})).status).toBe(404);
    expect((await call(ctx.app, alice, 'POST', '/locked', { key: 'x'.repeat(43) })).status).toBe(404);
  });

  it('need a PIN first, and a PIN set before locked chats existed must be set once more', async () => {
    const ctx = setupApp();
    const alice = await signIn(ctx, 'alice');
    expect((await json(await call(ctx.app, alice, 'GET', '/settings'))).body.lockedChats).toBe('setup');
    expect(await json(await call(ctx.app, alice, 'POST', '/locked/unlock', { pin: PIN }))).toEqual({
      status: 409,
      body: { error: expect.stringContaining('Settings'), setup: true },
    });
    // A PIN without a key: set before this release.
    expect((await call(ctx.app, alice, 'PUT', '/private-lock', { pin: PIN, password: PASSWORD })).status).toBe(200);
    expect((await json(await call(ctx.app, alice, 'GET', '/settings'))).body.lockedChats).toBe('ready');
    ctx.db.prepare('DELETE FROM locked_keys').run();
    expect((await json(await call(ctx.app, alice, 'GET', '/me'))).body.settings.lockedChats).toBe('setup');
    expect((await call(ctx.app, alice, 'POST', '/locked/unlock', { pin: PIN })).status).toBe(409);
    expect((await call(ctx.app, alice, 'PUT', '/private-lock', { pin: PIN, password: PASSWORD })).status).toBe(200);
    expect((await call(ctx.app, alice, 'POST', '/locked/unlock', { pin: PIN })).status).toBe(200);
  });

  it('unlock with the PIN or the password, counting wrong tries with the private-chat lock', async () => {
    const ctx = setupApp();
    const alice = await ready(ctx);
    const byPassword = await json(await call(ctx.app, alice.cookie, 'POST', '/locked/unlock', { password: PASSWORD }));
    // The same key either way.
    expect(byPassword.body).toEqual({ unlocked: true, key: alice.key });
    expect(await json(await call(ctx.app, alice.cookie, 'POST', '/locked/unlock', { pin: '1111' }))).toEqual({
      status: 200,
      body: { unlocked: false, triesLeft: MAX_UNLOCK_TRIES - 1 },
    });
    expect((await json(await call(ctx.app, alice.cookie, 'POST', '/locked/unlock', { password: 'not it' }))).body.triesLeft).toBe(MAX_UNLOCK_TRIES - 2);
    // The private-chat lock's tries are the same count.
    expect((await json(await call(ctx.app, alice.cookie, 'POST', '/private-lock/unlock', { pin: '1111' }))).body.triesLeft).toBe(MAX_UNLOCK_TRIES - 3);
    for (let i = 0; i < 2; i++) await call(ctx.app, alice.cookie, 'POST', '/locked/unlock', { pin: '1111' });
    // At the limit even the right PIN waits; nothing is lost, the chats are saved.
    const refused = await call(ctx.app, alice.cookie, 'POST', '/locked/unlock', { pin: PIN });
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBeTruthy();
    expect((await call(ctx.app, alice.cookie, 'POST', '/locked/unlock', {})).status).toBe(429);
  });

  it('saves a chat only sealed: nothing said in it is readable anywhere in the database, and nothing else changes', async () => {
    const ctx = setupApp();
    const alice = await ready(ctx);
    ctx.model.reply = ['The pelican ', 'sleeps at dawn.'];
    ctx.model.title = 'Pelican Sleep';
    ctx.model.recalled = 'Alice keeps birds.';
    ctx.model.saves = ['plan: the zeppelin chapter'];
    const before = dump(ctx.db);
    const id = await newChat(ctx, alice);
    const { events } = await say(ctx, alice, id, 'When does the marmalade pelican sleep?');
    expect(events.map((e) => e.type)).toEqual(['start', 'notes', 'delta', 'delta', 'done', 'title']);
    expect(events[0]!.userMessageId).toBe(1);
    expect(events.find((e) => e.type === 'done')!.messageId).toBe(2);
    expect(events.at(-1)!.title).toBe('Pelican Sleep');

    const after = dump(ctx.db);
    // Only the locked chats' own table changed: no message, conversation, memory, search index, summary or pending row.
    expect(without(after, 'locked_chats')).toEqual(without(before, 'locked_chats'));
    const everything = JSON.stringify(after);
    for (const said of ['marmalade', 'pelican', 'Pelican', 'zeppelin', 'birds']) expect(everything).not.toContain(said);
    // The model still read the user's memories, as a private chat does, and learned nothing (no background work).
    expect(ctx.model.recallQueries.at(-1)!.message).toBe('When does the marmalade pelican sleep?');
    expect(ctx.model.afterReply).toEqual([]);
    expect(ctx.model.describeCalls).toEqual([]);

    // Not in the chat list, not in search.
    expect(await (await call(ctx.app, alice.cookie, 'GET', '/conversations')).json()).toEqual([]);
    expect(await (await call(ctx.app, alice.cookie, 'GET', '/search?q=pelican')).json()).toEqual([]);

    const opened = await openChat(ctx, alice, id);
    expect(opened.body).toEqual(
      expect.objectContaining({
        id,
        title: 'Pelican Sleep',
        folds: [],
        replying: false,
        pendingSearch: null,
        context: { used: expect.any(Number), foldAt: 4096 },
      }),
    );
    expect(opened.body.messages.map((m: { id: number; role: string; content: string; notes_saved: boolean }) => [m.id, m.role, m.content, m.notes_saved])).toEqual([
      [1, 'user', 'When does the marmalade pelican sleep?', false],
      [2, 'assistant', 'The pelican sleeps at dawn.', true],
    ]);
    // The model's notes stay sealed and server-side: never in what the page gets.
    expect(JSON.stringify(opened.body)).not.toContain('zeppelin');
    const list = await json(await call(ctx.app, alice.cookie, 'POST', '/locked/list', { key: alice.key }));
    expect(list.body).toEqual([{ id, title: 'Pelican Sleep', created_at: expect.any(String), updated_at: expect.any(String) }]);
    // Without the key, the list says only when.
    expect((await json(await call(ctx.app, alice.cookie, 'POST', '/locked/list', {}))).body).toEqual([
      { id, created_at: expect.any(String), updated_at: expect.any(String) },
    ]);
  });

  it('continues from the saved history: stamps, the notes on the newest message, and a later message from another device', async () => {
    const ctx = setupApp();
    const alice = await ready(ctx);
    ctx.model.saves = ['remember the clue'];
    const id = await newChat(ctx, alice);
    await say(ctx, alice, id, 'First.');
    // Another device: a fresh unlock gives the same key.
    const phone = { cookie: alice.cookie, key: (await (await call(ctx.app, alice.cookie, 'POST', '/locked/unlock', { pin: PIN })).json()).key };
    await say(ctx, phone, id, 'Second.');
    const prompt = ctx.model.calls.at(-1)!;
    expect(prompt[0]!.content).toBe(`You are hearth.\n\n${NOTES_INSTRUCTIONS}`);
    expect(prompt.slice(1).map((m) => [m.role, unstamp(m.content)])).toEqual([
      ['user', 'First.'],
      ['assistant', 'Hello there.'],
      ['user', expect.stringContaining('remember the clue')],
    ]);
    expect(prompt.at(-1)!.content).toMatch(/\[\d{1,2}:\d{2} [AP]M\] Second\.$/);
  });

  it('refuse a request without the key, with a wrong one, or with another user’s, and keep users apart', async () => {
    const ctx = setupApp();
    const alice = await ready(ctx, 'alice');
    const bob = await ready(ctx, 'bob');
    const id = await newChat(ctx, alice);
    await say(ctx, alice, id, 'Alice only.');
    for (const key of [undefined, 'x'.repeat(43), bob.key]) {
      const res = await call(ctx.app, alice.cookie, 'POST', `/locked/${id}/open`, { key });
      expect(res.status, String(key)).toBe(403);
      expect(await res.json()).toEqual({ error: expect.any(String), locked: true });
      expect((await call(ctx.app, alice.cookie, 'POST', `/locked/${id}/messages`, { key, content: 'hi' })).status).toBe(403);
    }
    // Bob, with his own key, finds nothing of Alice's.
    expect((await openChat(ctx, bob, id)).status).toBe(404);
    expect((await say(ctx, bob, id, 'mine now')).res.status).toBe(404);
    expect((await call(ctx.app, bob.cookie, 'POST', `/locked/${id}/delete`, { key: bob.key })).status).toBe(404);
    expect((await json(await call(ctx.app, bob.cookie, 'POST', '/locked/list', { key: bob.key }))).body).toEqual([]);
    expect((await call(ctx.app, bob.cookie, 'POST', `/locked/${id}/stop`)).status).toBe(200);
    expect((await openChat(ctx, alice, id)).body.messages).toHaveLength(2);
  });

  it("won't open a chat's sealed body moved into another chat's row", async () => {
    const ctx = setupApp();
    const alice = await ready(ctx);
    const first = await newChat(ctx, alice);
    await say(ctx, alice, first, 'The vault code is 7712.');
    const second = await newChat(ctx, alice);
    ctx.db.prepare('UPDATE locked_chats SET body = (SELECT body FROM locked_chats WHERE id = ?) WHERE id = ?').run(first, second);
    const res = await call(ctx.app, alice.cookie, 'POST', `/locked/${second}/open`, { key: alice.key });
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('7712');
  });

  it('folds a long chat into its summary after a reply, with the key that came with it', async () => {
    // Room enough that trimming alone wouldn't drop the oldest messages: only the fold does.
    const ctx = setupApp({ contextBudget: 4000 });
    const alice = await ready(ctx);
    const id = await newChat(ctx, alice);
    ctx.model.reply = ['A fairly long answer about the lighthouse keeper and the storm that night. '.repeat(27)];
    for (let i = 0; i < 4; i++) await say(ctx, alice, id, `Tell me more about the lighthouse, part ${i + 1}, with plenty of detail please.`);
    await new Promise((r) => setTimeout(r, 20));
    expect(ctx.model.foldCalls.length).toBeGreaterThan(0);
    expect(ctx.model.foldCalls[0]!.at(-1)!.content).toContain('part 1');
    const opened = await openChat(ctx, alice, id);
    expect(opened.body.folds.length).toBeGreaterThan(0);
    expect(opened.body.folds[0]).toEqual({ afterMessageId: expect.any(Number), folded: expect.any(Number) });
    // The summary rides in the next prompt; the folded messages don't.
    await say(ctx, alice, id, 'And then?');
    const history = JSON.stringify(ctx.model.calls.at(-1)!.slice(1));
    expect(history).not.toContain('part 1,');
    expect(history).toContain('part 4,');
    const system = ctx.model.calls.at(-1)![0]!.content;
    expect(system).toContain('## Earlier in this conversation');
    expect(system).toContain('a test subject');
    // Their own folded words ride beside it, as in a stored chat; the folded replies don't.
    expect(system).toContain("own words from earlier");
    expect(system).toContain('part 1,');
    expect(system).not.toContain('lighthouse keeper');
    expect(JSON.stringify(dump(ctx.db))).not.toContain('test subject');
    expect(JSON.stringify(dump(ctx.db))).not.toContain('own words from earlier');
  });

  it("drops a fold that waited too long for its turn, and never keeps the key it was given", async () => {
    const db = openDb(':memory:');
    const user = await createUser(db, 'alice', PASSWORD);
    db.prepare("UPDATE users SET private_pin_hash = 'x' WHERE id = ?").run(user.id);
    const store = lockedStore(db, SECRET);
    await store.setPin(user.id, PIN, PASSWORD);
    const key = keyFromText(await store.unlock(user.id, 'pin', PIN))!;
    let chat = emptyLockedBody();
    for (let i = 0; i < 12; i++) chat = withMessage(chat, { role: i % 2 ? 'assistant' : 'user', content: 'word '.repeat(200), image_count: 0, sources: null, created_at: '2026-10-02 12:00:00' }).body;
    const first = store.create(user.id, key, chat);
    const second = store.create(user.id, key, chat);
    let clock = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const calls: number[] = [];
    const fold = createLockedSummarizer(db, store, async () => {
      calls.push(calls.length);
      await gate;
      return 'Latest: folded.';
    }, 2000, 'hearth', () => clock);
    const given = Buffer.from(key);
    fold(user.id, first, given);
    fold(user.id, second, given);
    // The second waits behind the first past the limit, then gives up without asking the model.
    await new Promise((r) => setTimeout(r, 10));
    clock = LOCKED_SUMMARY_WAIT_MS + 1;
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toEqual([0]);
    expect(store.read(user.id, first, key)!.summary).toContain('folded');
    expect(store.read(user.id, second, key)!.summary).toBeNull();
    // It worked on copies: the request's own key is untouched.
    expect(given).toEqual(key);
  });

  it('retries the last reply, with the images the page sends again', async () => {
    const ctx = setupApp();
    const alice = await ready(ctx);
    const id = await newChat(ctx, alice);
    await say(ctx, alice, id, 'What is this?', { images: [PNG] });
    expect(ctx.model.calls.at(-1)!.at(-1)!.images).toHaveLength(1);
    ctx.model.reply = ['A new answer.'];
    const events = await parse(await call(ctx.app, alice.cookie, 'POST', `/locked/${id}/retry`, { key: alice.key, images: [PNG] }));
    expect(events.at(-1)!.type).toBe('done');
    expect(ctx.model.calls.at(-1)!.at(-1)!.images).toHaveLength(1);
    const messages = (await openChat(ctx, alice, id)).body.messages;
    expect(messages.map((m: { content: string; image_count: number }) => [m.content, m.image_count])).toEqual([
      ['What is this?', 1],
      ['A new answer.', 0],
    ]);
    // Without them, the model reads that an image was there.
    await parse(await call(ctx.app, alice.cookie, 'POST', `/locked/${id}/retry`, { key: alice.key }));
    expect(ctx.model.calls.at(-1)!.at(-1)!.images).toBeUndefined();
    expect(unstamp(ctx.model.calls.at(-1)!.at(-1)!.content)).toContain('What is this?');
  });

  it('keeps a waiting search card in memory only, and runs it when approved', async () => {
    const ctx = setupApp({ webSearch: true });
    const alice = await ready(ctx);
    const id = await newChat(ctx, alice);
    ctx.model.asks = ['Fishbach tour dates'];
    const { events } = await say(ctx, alice, id, 'When does Fishbach tour?');
    expect(events.map((e) => e.type)).toEqual(['start', 'search']);
    expect(ctx.db.prepare('SELECT count(*) AS n FROM pending_searches').get()).toEqual({ n: 0 });
    expect((await openChat(ctx, alice, id)).body.pendingSearch).toEqual({ query: 'Fishbach tour dates' });
    const approved = await parse(await call(ctx.app, alice.cookie, 'POST', `/locked/${id}/search`, { key: alice.key, approve: true }));
    expect(approved.map((e) => e.type)).toEqual(['start', 'searching', 'delta', 'delta', 'done']);
    expect(ctx.model.searched).toEqual(['Fishbach tour dates']);
    const opened = (await openChat(ctx, alice, id)).body;
    expect(opened.pendingSearch).toBeNull();
    expect(opened.messages.at(-1)).toEqual(expect.objectContaining({ role: 'assistant', sources: [expect.objectContaining({ url: 'https://example.com/tour' })] }));
    expect((await call(ctx.app, alice.cookie, 'POST', `/locked/${id}/search`, { key: alice.key, approve: true })).status).toBe(409);
  });

  it("records a picture card's outcome from the page, with its seed and tier", async () => {
    const ctx = setupApp({ drawing: { allowed: () => true, available: async () => true } as never });
    const alice = await ready(ctx);
    const id = await newChat(ctx, alice);
    ctx.model.draws = [{ prompt: 'A lighthouse at dusk', shape: 'landscape' }];
    await say(ctx, alice, id, 'Draw me a lighthouse');
    const reply = (await openChat(ctx, alice, id)).body.messages.at(-1);
    expect(reply.drawing).toEqual({ prompt: 'A lighthouse at dusk', shape: 'landscape', state: 'offered' });
    const drawn = { prompt: 'A lighthouse at dusk', shape: 'landscape', state: 'drawn', seed: 42, tier: 'fast', seen: 'A lighthouse.' };
    expect((await call(ctx.app, alice.cookie, 'POST', `/locked/${id}/drawing`, { key: alice.key, messageId: reply.id, drawing: drawn })).status).toBe(200);
    expect((await openChat(ctx, alice, id)).body.messages.at(-1).drawing).toEqual(drawn);
    // Only a reply that offered one, and only a card.
    expect((await call(ctx.app, alice.cookie, 'POST', `/locked/${id}/drawing`, { key: alice.key, messageId: 1, drawing: drawn })).status).toBe(404);
    expect((await call(ctx.app, alice.cookie, 'POST', `/locked/${id}/drawing`, { key: alice.key, messageId: reply.id, drawing: { state: 'drawn' } })).status).toBe(400);
    // The model reads what became of it next turn.
    await say(ctx, alice, id, 'Nice');
    expect(JSON.stringify(ctx.model.calls.at(-1))).toContain('A lighthouse.');
    // Another one drawn from the card at the end of the chat (Draw another): read on their next message.
    const newest = (await openChat(ctx, alice, id)).body.messages.at(-1).id;
    const another = { ...drawn, seed: 43, tier: 'hires', seen: 'A second lighthouse.', after: newest };
    expect((await call(ctx.app, alice.cookie, 'POST', `/locked/${id}/drawing`, { key: alice.key, messageId: reply.id, drawing: { ...drawn, extra: [another] } })).status).toBe(200);
    // Kept with its own seed and tier, so Draw it again makes the same picture after a reload.
    expect((await openChat(ctx, alice, id)).body.messages.find((m: { id: number }) => m.id === reply.id).drawing.extra).toEqual([another]);
    await say(ctx, alice, id, 'And now?');
    const last = ctx.model.calls.at(-1)!.findLast((m) => m.role === 'user')!.content;
    expect(last).toContain('drew picture 2 from it, from the same description.\nYou looked at the picture. It shows: A second lighthouse.]');
  });

  it('deletes a message (and its reply), and a whole chat, only with the key', async () => {
    const ctx = setupApp();
    const alice = await ready(ctx);
    const id = await newChat(ctx, alice);
    await say(ctx, alice, id, 'One');
    await say(ctx, alice, id, 'Two');
    expect(await json(await call(ctx.app, alice.cookie, 'POST', `/locked/${id}/delete-message`, { key: alice.key, messageId: 1, withReply: true }))).toEqual({
      status: 200,
      body: { deleted: [1, 2] },
    });
    // Only their own messages: not a reply.
    expect((await call(ctx.app, alice.cookie, 'POST', `/locked/${id}/delete-message`, { key: alice.key, messageId: 4 })).status).toBe(404);
    expect((await openChat(ctx, alice, id)).body.messages.map((m: { content: string }) => m.content)).toEqual(['Two', 'Hello there.']);
    expect((await call(ctx.app, alice.cookie, 'POST', `/locked/${id}/delete`, {})).status).toBe(403);
    expect((await call(ctx.app, alice.cookie, 'POST', `/locked/${id}/delete`, { key: alice.key })).status).toBe(200);
    expect(ctx.db.prepare('SELECT count(*) AS n FROM locked_chats').get()).toEqual({ n: 0 });
  });

  it("keeps a private chat's transcript as a new locked chat, with its times and title", async () => {
    const ctx = setupApp();
    const alice = await ready(ctx);
    const messages = [
      { role: 'user', content: 'Planning a surprise party', at: '2026-10-02 10:00:00' },
      { role: 'assistant', content: 'Fun! For whom?', at: '2026-10-02 10:00:05', sources: [{ title: 'Ideas', url: 'https://example.com/ideas' }] },
    ];
    const made = await json(await call(ctx.app, alice.cookie, 'POST', '/locked', { key: alice.key, messages }));
    expect(made).toEqual({ status: 201, body: { id: expect.any(Number), title: 'Planning a surprise party' } });
    const opened = (await openChat(ctx, alice, made.body.id)).body;
    expect(opened.messages.map((m: { role: string; content: string; created_at: string }) => [m.role, m.content, m.created_at])).toEqual([
      ['user', 'Planning a surprise party', '2026-10-02 10:00:00'],
      ['assistant', 'Fun! For whom?', '2026-10-02 10:00:05'],
    ]);
    expect(opened.messages[1].sources).toEqual([{ title: 'Ideas', url: 'https://example.com/ideas' }]);
    expect(JSON.stringify(dump(ctx.db))).not.toContain('surprise');
    // Checked as a private chat's are.
    expect((await call(ctx.app, alice.cookie, 'POST', '/locked', { key: alice.key, messages: [{ role: 'system', content: 'x' }] })).status).toBe(400);
  });

  it('refuses another message while a reply is written, and stops one only for its owner', async () => {
    const ctx = setupApp({ slots: 2 });
    const alice = await ready(ctx);
    const id = await newChat(ctx, alice);
    let release!: () => void;
    ctx.model.gate = new Promise<void>((r) => (release = r));
    const reply = say(ctx, alice, id, 'Hello');
    await new Promise((r) => setTimeout(r, 20));
    expect((await say(ctx, alice, id, 'Again')).res.status).toBe(409);
    expect((await openChat(ctx, alice, id)).body.replying).toBe(true);
    expect(await (await call(ctx.app, alice.cookie, 'POST', `/locked/${id}/stop`)).json()).toEqual({ stopped: true });
    release();
    expect((await reply).events.at(-1)!.type).toBe('stopped');
  });
});

describe('renaming a locked chat', () => {
  const rename = (ctx: ReturnType<typeof setupApp>, cookie: string, id: number, body: object) => call(ctx.app, cookie, 'POST', `/locked/${id}/title`, body);
  const suggest = (ctx: ReturnType<typeof setupApp>, cookie: string, id: number, body: object) =>
    call(ctx.app, cookie, 'POST', `/locked/${id}/title-suggestion`, body);
  const titleOf = async (ctx: ReturnType<typeof setupApp>, who: { cookie: string; key: string }, id: number) => (await openChat(ctx, who, id)).body.title;

  it('saves the title they give it only sealed, and later replies keep it', async () => {
    const ctx = setupApp();
    const alice = await ready(ctx);
    ctx.model.title = 'Pelican Sleep';
    const id = await newChat(ctx, alice);
    await say(ctx, alice, id, 'When does the pelican sleep?');
    expect(await titleOf(ctx, alice, id)).toBe('Pelican Sleep');

    expect(await json(await rename(ctx, alice.cookie, id, { key: alice.key, title: '  Zeppelin Plans ' }))).toEqual({ status: 200, body: { ok: true } });
    expect(await titleOf(ctx, alice, id)).toBe('Zeppelin Plans');
    expect((await json(await call(ctx.app, alice.cookie, 'POST', '/locked/list', { key: alice.key }))).body).toEqual([
      { id, title: 'Zeppelin Plans', created_at: expect.any(String), updated_at: expect.any(String) },
    ]);
    expect(JSON.stringify(dump(ctx.db))).not.toContain('Zeppelin');

    const { events } = await say(ctx, alice, id, 'And when does it wake?');
    expect(events.map((e) => e.type)).not.toContain('title');
    expect(await titleOf(ctx, alice, id)).toBe('Zeppelin Plans');
  });

  it('keeps a title given before anything was said, through the first reply', async () => {
    const ctx = setupApp();
    const alice = await ready(ctx);
    ctx.model.title = 'Pelican Sleep';
    const id = await newChat(ctx, alice);
    expect((await rename(ctx, alice.cookie, id, { key: alice.key, title: 'Trip Planning' })).status).toBe(200);
    const { events } = await say(ctx, alice, id, 'When does the pelican sleep?');
    expect(events.map((e) => e.type)).not.toContain('title');
    expect(await titleOf(ctx, alice, id)).toBe('Trip Planning');
  });

  it('refuses a rename without the key, with a wrong one, of another user’s chat, or to an empty or overlong title', async () => {
    const ctx = setupApp();
    const alice = await ready(ctx, 'alice');
    const bob = await ready(ctx, 'bob');
    ctx.model.title = 'Pelican Sleep';
    const id = await newChat(ctx, alice);
    await say(ctx, alice, id, 'When does the pelican sleep?');
    for (const key of [undefined, 'x'.repeat(43), bob.key]) {
      const res = await rename(ctx, alice.cookie, id, { key, title: 'Mine now' });
      expect(res.status, String(key)).toBe(403);
      expect(await res.json()).toEqual({ error: expect.any(String), locked: true });
    }
    expect((await rename(ctx, bob.cookie, id, { key: bob.key, title: 'Mine now' })).status).toBe(404);
    expect((await rename(ctx, alice.cookie, id + 100, { key: alice.key, title: 'Mine now' })).status).toBe(404);
    expect((await rename(ctx, alice.cookie, 0, { key: alice.key, title: 'Mine now' })).status).toBe(404);
    for (const title of ['', '   ', 'x'.repeat(121), 42, null]) {
      expect((await rename(ctx, alice.cookie, id, { key: alice.key, title })).status, String(title)).toBe(400);
    }
    expect(await titleOf(ctx, alice, id)).toBe('Pelican Sleep');
  });

  it("suggests a title from their side of the chat, other than the ones shown, and saves nothing", async () => {
    const ctx = setupApp();
    const alice = await ready(ctx);
    const id = await newChat(ctx, alice);
    await say(ctx, alice, id, 'I want a garden');
    await say(ctx, alice, id, '', { images: [PNG] });
    await say(ctx, alice, id, 'With raised beds');
    const before = dump(ctx.db);

    const res = await suggest(ctx, alice.cookie, id, { key: alice.key, avoid: ['I want a  garden', 42, 'x'.repeat(121)] });
    expect(await json(res)).toEqual({ status: 200, body: { title: 'Raised Garden Beds' } });
    expect(ctx.model.suggestCalls).toEqual([['I want a garden', '[an image]', 'With raised beds']]);
    expect(ctx.model.suggestAvoid).toEqual([['I want a garden']]);
    expect(ctx.model.suggestSignals[0]).toBeInstanceOf(AbortSignal);
    expect(dump(ctx.db)).toEqual(before);
  });

  it('suggests nothing without the key, for another user’s chat or an empty one, and says when the model fails', async () => {
    const ctx = setupApp();
    const alice = await ready(ctx, 'alice');
    const bob = await ready(ctx, 'bob');
    const id = await newChat(ctx, alice);
    const empty = await suggest(ctx, alice.cookie, id, { key: alice.key });
    expect(empty.status).toBe(409);
    expect(((await empty.json()) as { error: string }).error).toMatch(/Nothing to name/);
    await say(ctx, alice, id, 'I want a garden');
    for (const key of [undefined, 'x'.repeat(43), bob.key]) expect((await suggest(ctx, alice.cookie, id, { key })).status, String(key)).toBe(403);
    expect((await suggest(ctx, bob.cookie, id, { key: bob.key })).status).toBe(404);
    expect(ctx.model.suggestCalls).toEqual([]);

    ctx.model.suggestion = new Error('model down');
    expect((await suggest(ctx, alice.cookie, id, { key: alice.key })).status).toBe(502);
    ctx.model.suggestion = new PreemptedError();
    const busy = await suggest(ctx, alice.cookie, id, { key: alice.key });
    expect(busy.status).toBe(503);
    expect(((await busy.json()) as { error: string }).error).toMatch(/Busy with a reply/);
  });
});

describe('the PIN and locked chats', () => {
  it('changing the PIN keeps the same key: old chats open, the old PIN no longer does', async () => {
    const ctx = setupApp();
    const alice = await ready(ctx);
    const id = await newChat(ctx, alice);
    await say(ctx, alice, id, 'Still here?');
    expect((await call(ctx.app, alice.cookie, 'PUT', '/private-lock', { pin: '97531', password: PASSWORD })).status).toBe(200);
    expect((await json(await call(ctx.app, alice.cookie, 'POST', '/locked/unlock', { pin: PIN }))).body.unlocked).toBe(false);
    const again = await json(await call(ctx.app, alice.cookie, 'POST', '/locked/unlock', { pin: '97531' }));
    expect(again.body.key).toBe(alice.key);
    expect((await openChat(ctx, alice, id)).body.messages).toHaveLength(2);
  });

  it('after an admin resets the password, only the PIN opens them, and changing the PIN needs the current one', async () => {
    const ctx = setupApp();
    const alice = await ready(ctx);
    const id = await newChat(ctx, alice);
    await say(ctx, alice, id, 'Before the reset.');
    await setPassword(ctx.db, 'alice', 'a brand new password');
    // A reset ends their sessions: they sign in again.
    const cookie = sessionCookie(await login(ctx.app, 'alice', 'a brand new password'));
    expect(await json(await call(ctx.app, cookie, 'POST', '/locked/unlock', { password: 'a brand new password' }))).toEqual({
      status: 409,
      body: { error: expect.stringContaining('only your PIN'), stale: true },
    });
    expect((await json(await call(ctx.app, cookie, 'POST', '/locked/unlock', { pin: PIN }))).body.key).toBe(alice.key);
    const change = { pin: '13579', password: 'a brand new password' };
    expect(await json(await call(ctx.app, cookie, 'PUT', '/private-lock', change))).toEqual({
      status: 409,
      body: { error: expect.stringContaining('current PIN'), needsCurrentPin: true },
    });
    expect((await json(await call(ctx.app, cookie, 'PUT', '/private-lock', { ...change, currentPin: '0000' }))).status).toBe(409);
    expect((await call(ctx.app, cookie, 'PUT', '/private-lock', { ...change, currentPin: PIN })).status).toBe(200);
    // Both open it again, and it's the same key.
    expect((await json(await call(ctx.app, cookie, 'POST', '/locked/unlock', { password: 'a brand new password' }))).body.key).toBe(alice.key);
    expect((await json(await call(ctx.app, cookie, 'POST', '/locked/unlock', { pin: '13579' }))).body.key).toBe(alice.key);
  });

  it('a reset password with no locked chats to lose simply gets a new key', async () => {
    const ctx = setupApp();
    await ready(ctx);
    await setPassword(ctx.db, 'alice', 'a brand new password');
    const cookie = sessionCookie(await login(ctx.app, 'alice', 'a brand new password'));
    expect((await call(ctx.app, cookie, 'PUT', '/private-lock', { pin: '13579', password: 'a brand new password' })).status).toBe(200);
    expect((await json(await call(ctx.app, cookie, 'POST', '/locked/unlock', { password: 'a brand new password' }))).body.unlocked).toBe(true);
  });

  it("won't turn the PIN off while locked chats need it, unless asked to delete them", async () => {
    const ctx = setupApp();
    const alice = await ready(ctx);
    await newChat(ctx, alice);
    await newChat(ctx, alice);
    expect(await json(await call(ctx.app, alice.cookie, 'DELETE', '/private-lock', { password: PASSWORD }))).toEqual({
      status: 409,
      body: { error: expect.stringContaining('2 locked chats'), lockedChats: 2, lockedMemories: false },
    });
    expect((await json(await call(ctx.app, alice.cookie, 'GET', '/settings'))).body.privateLock).toBe(true);
    // Still needs the password.
    expect((await call(ctx.app, alice.cookie, 'DELETE', '/private-lock', { password: 'nope', deleteLockedChats: true })).status).toBe(403);
    expect(await json(await call(ctx.app, alice.cookie, 'DELETE', '/private-lock', { password: PASSWORD, deleteLockedChats: true }))).toEqual({
      status: 200,
      body: { privateLock: false, lockedChats: 'setup' },
    });
    expect(ctx.db.prepare('SELECT (SELECT count(*) FROM locked_chats) AS chats, (SELECT count(*) FROM locked_keys) AS keys').get()).toEqual({ chats: 0, keys: 0 });
  });
});

describe('the word that lists locked chats', () => {
  it("is on /me: 'locked' by default, or the server's own", async () => {
    for (const [lockedWord, expected] of [[undefined, 'locked'], ['Vault', 'vault']] as const) {
      const ctx = setupApp(lockedWord ? { lockedWord } : {});
      const cookie = await signIn(ctx, 'alice');
      expect((await json(await call(ctx.app, cookie, 'GET', '/me'))).body.lockedWord).toBe(expected);
    }
  });
});
