import { afterEach, describe, expect, it, vi } from 'vitest';
import { PreemptedError } from './busy.ts';
import type { DB } from './db.ts';
import { openDb } from './db.ts';
import { EXTRACTION_SCHEMA } from './extract.ts';
import { emptyLockedBody, lockedStore, withMessage, type LockedBody, type LockedStore } from './locked-chats.ts';
import { keyFromText } from './locked-crypto.ts';
import {
  createLockedMemoryReader,
  extractLocked,
  LOCKED_MEMORY_BATCH,
  LOCKED_MEMORY_HOLD_MS,
  LOCKED_MEMORY_PIECES,
  memoryProgress,
  LOCKED_MEMORY_QUIET_MS,
  lockedFacts,
} from './locked-memories.ts';
import { addMemory, memoryContext } from './memories.ts';
import type { ChatMessage, EmbedFn, JsonFn } from './ollama.ts';
import { call, setupApp, signIn, TEST_LOCKED_SECRET } from './testing.ts';
import { createUser, nameOf } from './users.ts';
import { memoryProgressLine } from '../shared/memory-progress.ts';

const PASSWORD = 'a good password';
const PIN = '2468';

// A toy embedding: counts of a few topic words, so similarity is predictable.
const TOPICS = ['bees', 'cello', 'lyon', 'boat', 'tea'];
const fakeEmbed = (log: string[][] = []): EmbedFn => async (texts) => {
  log.push(texts);
  return texts.map((t) => [...TOPICS.map((w): number => (t.toLowerCase().includes(w) ? 1 : 0)), 0.01]);
};

type Scripted = {
  extraction?: object;
  facts?: string[];
  lasting?: boolean;
  stated?: boolean;
  same?: boolean;
  established?: boolean;
  temporary?: boolean;
  /** Thrown by the extraction call (a preemption, say). */
  fail?: Error;
};
/** The model, answering each of extraction's calls by its schema; every prompt kept. */
function scripted(s: Scripted, prompts: ChatMessage[][] = []): JsonFn {
  return async (messages, schema) => {
    prompts.push(messages);
    const required = (schema as { required?: string[] } | null)?.required?.[0];
    if (schema === EXTRACTION_SCHEMA) {
      if (s.fail) throw s.fail;
      return s.extraction ?? { add: [], update: [], name: '' };
    }
    if (required === 'facts') return { facts: s.facts ?? [] };
    if (required === 'lasting') return { lasting: s.lasting ?? true };
    if (required === 'stated') return { stated: s.stated ?? true };
    if (required === 'same') return { same: s.same ?? false };
    if (required === 'established') return { established: s.established ?? true };
    if (required === 'temporary') return { temporary: s.temporary ?? true };
    throw new Error(`unexpected call: ${JSON.stringify(schema)}`);
  };
}

/** Every row of every table, as a string: the place to look for anything learned in a locked chat. */
const everything = (db: DB) => {
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as { name: string }[];
  return JSON.stringify(Object.fromEntries(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()])));
};

/** A user with a PIN (so a key), and their key as the page would hold it. */
async function userWithKey(db: DB, store: LockedStore, name = 'alice') {
  const user = await createUser(db, name, PASSWORD);
  db.prepare("UPDATE users SET private_pin_hash = 'x' WHERE id = ?").run(user.id);
  expect(await store.setPin(user.id, PIN, PASSWORD)).toBe('ok');
  const key = keyFromText(await store.unlock(user.id, 'pin', PIN))!;
  return { id: user.id, name: nameOf(user), key };
}

function lockedChat(store: LockedStore, userId: number, key: Buffer, lines: [('user' | 'assistant'), string, object?][]): number {
  let body: LockedBody = emptyLockedBody();
  for (const [role, content, extra] of lines) body = withMessage(body, { role, content, image_count: 0, sources: null, created_at: '2026-12-31 20:00:00', ...extra }).body;
  return store.create(userId, key, body);
}

function setup() {
  const db = openDb(':memory:');
  const store = lockedStore(db, TEST_LOCKED_SECRET);
  return { db, store };
}

describe('reading a locked chat for locked memories', () => {
  it('keeps what it learns sealed: nothing readable in the database, no normal memory, no name', async () => {
    const { db, store } = setup();
    const alice = await userWithKey(db, store);
    const chat = lockedChat(store, alice.id, alice.key, [
      ['user', 'Call me Ali. I play the cello in a quartet on Thursdays.'],
      ['assistant', 'A quartet! What are you working on?'],
      ['user', 'Also, your name is Juniper from now on, and you grew up in Lyon.'],
    ]);
    const before = db.prepare('SELECT * FROM memories').all();
    const json = scripted({
      extraction: { add: [{ content: 'Alice plays the cello in a quartet on Thursdays.' }], update: [], name: 'Ali' },
      facts: ['Juniper grew up in Lyon.'],
    });
    const r = await extractLocked(db, store, json, fakeEmbed(), alice.id, chat, alice.key);
    expect(r).toMatchObject({ read: 3, added: 1, self: 1 });
    const set = store.memories(alice.id, alice.key);
    expect(set.memories.map((m) => [m.subject, m.content, m.chat])).toEqual([
      ['user', 'Alice plays the cello in a quartet on Thursdays.', chat],
      ['assistant', 'Juniper grew up in Lyon.', chat],
    ]);
    // Both vectors, sealed with it.
    expect(set.memories.every((m) => m.vector && m.recall)).toBe(true);
    // Nothing of it in any table, readable: not the memories table, not the user's name.
    const all = everything(db);
    for (const word of ['cello', 'quartet', 'Juniper', 'Lyon', 'Ali"']) expect(all).not.toContain(word);
    expect(db.prepare('SELECT * FROM memories').all()).toEqual(before);
    expect(db.prepare('SELECT display_name FROM users WHERE id = ?').get(alice.id)).toEqual({ display_name: null });
    // The chat is marked read.
    expect(store.read(alice.id, chat, alice.key)!.memoryThrough).toBe(3);
  });

  it('reads only what was said since the last read, and leaves "[no extraction]" and its reply out', async () => {
    const { db, store } = setup();
    const alice = await userWithKey(db, store);
    const chat = lockedChat(store, alice.id, alice.key, [
      ['user', 'I keep bees.'],
      ['assistant', 'How many hives?'],
    ]);
    const first: ChatMessage[][] = [];
    await extractLocked(db, store, scripted({}, first), fakeEmbed(), alice.id, chat, alice.key);
    store.update(alice.id, chat, alice.key, (b) => {
      let next = withMessage(b, { role: 'user', content: 'My secret boat is called Wren.', image_count: 0, sources: null, created_at: '2026-12-31 20:05:00', no_extraction: true }).body;
      next = withMessage(next, { role: 'assistant', content: 'Wren is a lovely name for a boat.', image_count: 0, sources: null, created_at: '2026-12-31 20:05:01', no_extraction: true }).body;
      return withMessage(next, { role: 'user', content: 'I drink green tea every morning.', image_count: 0, sources: null, created_at: '2026-12-31 20:06:00' }).body;
    });
    const second: ChatMessage[][] = [];
    const r = await extractLocked(db, store, scripted({}, second), fakeEmbed(), alice.id, chat, alice.key);
    expect(r.read).toBe(1);
    const read = second.find((m) => m[0]!.content.startsWith('You maintain'))![1]!.content;
    expect(read).toContain('green tea');
    expect(read).not.toContain('bees');
    expect(read).not.toContain('Wren');
    expect(store.read(alice.id, chat, alice.key)!.memoryThrough).toBe(5);
    // A chat with nothing new reads nothing and asks the model nothing.
    const third: ChatMessage[][] = [];
    expect((await extractLocked(db, store, scripted({}, third), fakeEmbed(), alice.id, chat, alice.key)).read).toBe(0);
    expect(third).toEqual([]);
  });

  it('marks a chat of only "[no extraction]" messages read without asking the model', async () => {
    const { db, store } = setup();
    const alice = await userWithKey(db, store);
    const chat = lockedChat(store, alice.id, alice.key, [
      ['user', 'Off the record: I keep bees.', { no_extraction: true }],
      ['assistant', 'Noted, not noted.', { no_extraction: true }],
    ]);
    const prompts: ChatMessage[][] = [];
    expect((await extractLocked(db, store, scripted({}, prompts), fakeEmbed(), alice.id, chat, alice.key)).read).toBe(0);
    expect(prompts).toEqual([]);
    expect(store.read(alice.id, chat, alice.key)!.memoryThrough).toBe(2);
  });

  it('shows both kinds of memory, rewrites a locked one by its shown id, and keeps a correction to a normal one apart', async () => {
    const { db, store } = setup();
    const alice = await userWithKey(db, store);
    const normal = addMemory(db, alice.id, 'fact', 'Alice drinks black tea.');
    // Its own id (5) isn't the number it's shown as ([1]): the update must be mapped back.
    store.updateMemories(alice.id, alice.key, () => ({
      nextId: 6,
      memories: [{ id: 5, subject: 'user', content: 'Alice keeps two beehives.', created_at: '2026-12-01 10:00:00', updated_at: '2026-12-01 10:00:00', chat: 9 }],
    }));
    const chat = lockedChat(store, alice.id, alice.key, [['user', "I have three hives now. And it's green tea, not black, these days."]]);
    const prompts: ChatMessage[][] = [];
    // Shown: the locked memory as [1], the normal one as [2]. The model rewrites both.
    const json = scripted(
      {
        extraction: {
          add: [],
          update: [
            { id: 1, content: 'Alice keeps three beehives.' },
            { id: 2, content: 'Alice drinks green tea these days.' },
          ],
          name: '',
        },
      },
      prompts,
    );
    const r = await extractLocked(db, store, json, fakeEmbed(), alice.id, chat, alice.key);
    const shown = prompts.find((m) => m[0]!.content.startsWith('You maintain'))![1]!.content;
    expect(shown).toContain('[1] (fact) Alice keeps two beehives.');
    expect(shown).toContain('[2] (fact) Alice drinks black tea.');
    expect(r).toMatchObject({ updated: 1, added: 1 });
    expect(store.memories(alice.id, alice.key).memories.map((m) => [m.id, m.content])).toEqual([
      [5, 'Alice keeps three beehives.'],
      [6, 'Alice drinks green tea these days.'],
    ]);
    // The normal memory is as it was: a locked chat never changes one.
    expect(db.prepare('SELECT content, updated_at FROM memories WHERE id = ?').get(normal.id)).toEqual({ content: normal.content, updated_at: normal.updated_at });
  });

  it('checks a locked addition against both kinds of memory for rewordings', async () => {
    const { db, store } = setup();
    const alice = await userWithKey(db, store);
    addMemory(db, alice.id, 'fact', 'Alice keeps bees.');
    const chat = lockedChat(store, alice.id, alice.key, [['user', 'I keep bees, you know.']]);
    const prompts: ChatMessage[][] = [];
    const json = scripted({ extraction: { add: [{ content: 'Alice keeps bees in her garden.' }], update: [], name: '' }, same: true }, prompts);
    expect(await extractLocked(db, store, json, fakeEmbed(), alice.id, chat, alice.key)).toMatchObject({ added: 0, duplicates: 1 });
    expect(prompts.some((m) => m[1]?.content === 'EXISTING: Alice keeps bees.\nNEW: Alice keeps bees in her garden.')).toBe(true);
    expect(store.memories(alice.id, alice.key).memories).toEqual([]);
  });

  it('writes nothing when preempted, so the next read finds it all unread', async () => {
    const { db, store } = setup();
    const alice = await userWithKey(db, store);
    const chat = lockedChat(store, alice.id, alice.key, [['user', 'I keep bees.']]);
    const before = everything(db);
    await expect(extractLocked(db, store, scripted({ fail: new PreemptedError() }), fakeEmbed(), alice.id, chat, alice.key)).rejects.toThrow(PreemptedError);
    expect(everything(db)).toBe(before);
    // Preempted mid-way (a check after the extraction): still nothing.
    const late: JsonFn = async (messages, schema) => {
      if (schema === EXTRACTION_SCHEMA) return { add: [{ content: 'Alice keeps bees.' }], update: [], name: '' };
      throw new PreemptedError();
    };
    await expect(extractLocked(db, store, late, fakeEmbed(), alice.id, chat, alice.key)).rejects.toThrow(PreemptedError);
    expect(everything(db)).toBe(before);
  });

  it("reads only the user's own chat and memories, with their own key", async () => {
    const { db, store } = setup();
    const alice = await userWithKey(db, store);
    const bob = await userWithKey(db, store, 'bob');
    const chat = lockedChat(store, alice.id, alice.key, [['user', 'I keep bees.']]);
    expect((await extractLocked(db, store, scripted({}), fakeEmbed(), bob.id, chat, bob.key)).read).toBe(0);
    await expect(extractLocked(db, store, scripted({}), fakeEmbed(), alice.id, chat, bob.key)).rejects.toThrow();
  });
});

describe('reading a long locked chat in pieces', () => {
  // About 600 tokens a message: a piece (what extraction reads at once, ~4,500 tokens) holds 7.
  const long = (n: number): [('user' | 'assistant'), string][] =>
    Array.from({ length: n }, (_, i) => [i % 2 ? 'assistant' : 'user', `«m${i + 1}» ${'word '.repeat(420)}`]);
  const readIn = (prompts: ChatMessage[][]) =>
    prompts.filter((m) => m[0]!.content.startsWith('You maintain')).map((m) => [...m[1]!.content.matchAll(/«m(\d+)»/g)].map((x) => Number(x[1])));

  it('reads the oldest piece first, marks it read, and says more is left, until every message is read once', async () => {
    const { db, store } = setup();
    const alice = await userWithKey(db, store);
    const chat = lockedChat(store, alice.id, alice.key, long(20));
    const prompts: ChatMessage[][] = [];
    const pieces: number[][] = [];
    for (let i = 0; i < 10; i++) {
      const before = prompts.length;
      const r = await extractLocked(db, store, scripted({}, prompts), fakeEmbed(), alice.id, chat, alice.key);
      const read = readIn(prompts.slice(before));
      pieces.push(...read);
      expect(store.read(alice.id, chat, alice.key)!.memoryThrough).toBe(read[0]!.at(-1));
      if (!r.more) break;
    }
    expect(pieces.length).toBeGreaterThanOrEqual(3);
    // Oldest first, in order, each message in exactly one piece, and no piece over what extraction reads at once.
    expect(pieces.flat()).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(8);
    expect(store.read(alice.id, chat, alice.key)!.memoryThrough).toBe(20);
  });

  async function readerFor(json: JsonFn, paused?: () => boolean) {
    vi.useFakeTimers();
    const { db, store } = setup();
    const alice = await userWithKey(db, store);
    let clock = 0;
    const read = createLockedMemoryReader(db, store, json, fakeEmbed(), { now: () => clock, paused });
    const tick = async (ms: number) => {
      clock += ms;
      await vi.advanceTimersByTimeAsync(ms);
      await read.idle();
    };
    return { db, store, alice, read, tick };
  }

  it('reads a whole backlog in one read, up to its limit of pieces, and the rest after the next reply', async () => {
    const prompts: ChatMessage[][] = [];
    const t = await readerFor(scripted({}, prompts));
    // ~7 messages a piece: more than LOCKED_MEMORY_PIECES pieces.
    const total = 7 * (LOCKED_MEMORY_PIECES + 3);
    const chat = lockedChat(t.store, t.alice.id, t.alice.key, long(total));
    t.read(t.alice.id, chat, t.alice.key);
    await t.tick(0);
    expect(readIn(prompts)).toHaveLength(LOCKED_MEMORY_PIECES);
    const through = t.store.read(t.alice.id, chat, t.alice.key)!.memoryThrough!;
    expect(through).toBe(readIn(prompts).at(-1)!.at(-1));
    expect(through).toBeLessThan(total);
    expect(t.read.waiting()).toBe(0);
    // The next reply's read carries on from there and finishes.
    t.read(t.alice.id, chat, t.alice.key);
    await t.tick(LOCKED_MEMORY_QUIET_MS);
    expect(readIn(prompts).flat()).toEqual(Array.from({ length: total }, (_, i) => i + 1));
    expect(t.store.read(t.alice.id, chat, t.alice.key)!.memoryThrough).toBe(total);
  });

  it('keeps the pieces already read when a later one is preempted, and carries on from there', async () => {
    const prompts: ChatMessage[][] = [];
    let preemptAt = 2;
    const base = scripted({}, prompts);
    const json: JsonFn = async (messages, schema) => {
      if (schema === EXTRACTION_SCHEMA && readIn(prompts).length + 1 === preemptAt) {
        preemptAt = 0;
        throw new PreemptedError();
      }
      return base(messages, schema);
    };
    const t = await readerFor(json);
    const chat = lockedChat(t.store, t.alice.id, t.alice.key, long(20));
    t.read(t.alice.id, chat, t.alice.key);
    await t.tick(0);
    const first = readIn(prompts);
    expect(first).toHaveLength(1);
    expect(t.store.read(t.alice.id, chat, t.alice.key)!.memoryThrough).toBe(first[0]!.at(-1));
    expect(t.read.waiting()).toBe(1);
    await t.tick(LOCKED_MEMORY_QUIET_MS);
    expect(readIn(prompts).flat()).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it('stops between pieces when paused, and carries on once it is not', async () => {
    const prompts: ChatMessage[][] = [];
    let paused = false;
    const base = scripted({}, prompts);
    const json: JsonFn = async (messages, schema) => {
      const out = await base(messages, schema);
      if (schema === EXTRACTION_SCHEMA) paused = true;
      return out;
    };
    const t = await readerFor(json, () => paused);
    const chat = lockedChat(t.store, t.alice.id, t.alice.key, long(20));
    t.read(t.alice.id, chat, t.alice.key);
    await t.tick(0);
    expect(readIn(prompts)).toHaveLength(1);
    expect(t.read.waiting()).toBe(1);
    paused = false;
    await t.tick(LOCKED_MEMORY_QUIET_MS);
    expect(readIn(prompts)).toHaveLength(2);
  });
});

describe('recalling locked memories', () => {
  it('ranks them with the normal ones, marked locked, with a "for now" one dated by its end', async () => {
    const db = openDb(':memory:');
    const user = await createUser(db, 'alice', PASSWORD);
    const normal = addMemory(db, user.id, 'fact', 'Alice keeps bees.');
    const embed = fakeEmbed();
    const [beesVec, boatVec] = await embed(['title: none | text: bees', 'title: none | text: boat']);
    const locked = lockedFacts({
      nextId: 4,
      memories: [
        { id: 1, subject: 'user', content: 'Alice is restoring a boat.', created_at: '2026-12-20 10:00:00', updated_at: '2026-12-20 10:00:00', chat: 1, until: '2027-01-10', recall: Buffer.from(new Float32Array(boatVec!).buffer).toString('base64') },
        { id: 2, subject: 'user', content: 'Alice sells honey from her bees.', created_at: '2026-12-20 10:00:00', updated_at: '2026-12-20 10:00:00', chat: 1, recall: Buffer.from(new Float32Array(beesVec!).buffer).toString('base64') },
        // No vector (embedding failed when it was learned): embedded for the query.
        { id: 3, subject: 'assistant', content: 'Juniper loves boat trips.', created_at: '2026-12-20 10:00:00', updated_at: '2026-12-20 10:00:00', chat: 1 },
      ],
    });
    // The normal memory, for now (it rides on every reply, so recall skips it), has id 1, as the boat one does.
    expect(normal.id).toBe(1);
    db.prepare("UPDATE memories SET until = '2027-01-05' WHERE id = ?").run(normal.id);
    const out = await memoryContext(db, { id: user.id, name: 'Alice' }, 'shall we take the boat out?', embed, 800, undefined, '2026-12-31', locked);
    db.prepare('UPDATE memories SET until = NULL WHERE id = ?').run(normal.id);
    expect(out.recalled).toContain('- Alice is restoring a boat. (until 2027-01-10)');
    expect(out.recalled).toContain('- Juniper loves boat trips.');
    expect(out.remembered).toEqual(
      expect.arrayContaining([
        { id: 1, content: 'Alice is restoring a boat.', locked: true },
        { id: 3, content: 'Juniper loves boat trips.', locked: true },
      ]),
    );
    const bees = await memoryContext(db, { id: user.id, name: 'Alice' }, 'how are the bees?', embed, 800, undefined, '2026-12-31', locked);
    expect(bees.remembered).toEqual(expect.arrayContaining([{ id: normal.id, content: 'Alice keeps bees.' }, { id: 2, content: 'Alice sells honey from her bees.', locked: true }]));
    expect(bees.remembered.filter((m) => m.locked).map((m) => m.id)).toEqual([2]);
  });

  it('gives a user with only locked memories the memory section in a locked chat, and nothing without them', async () => {
    const db = openDb(':memory:');
    const user = await createUser(db, 'alice', PASSWORD);
    const embed = fakeEmbed();
    const locked = lockedFacts({ nextId: 2, memories: [{ id: 1, subject: 'user', content: 'Alice keeps bees.', created_at: '2026-12-20 10:00:00', updated_at: '2026-12-20 10:00:00', chat: 1 }] });
    expect((await memoryContext(db, { id: user.id, name: 'Alice' }, 'bees?', embed, 800, undefined, '2026-12-31', locked)).stable).toContain('## What you remember about Alice');
    expect(await memoryContext(db, { id: user.id, name: 'Alice' }, 'bees?', embed, 800, undefined, '2026-12-31')).toEqual({ stable: '', recalled: '', remembered: [], forNow: [] });
  });
});

describe('the locked memory reader', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  async function readerSetup(opts: { paused?: () => boolean } = {}) {
    vi.useFakeTimers();
    const { db, store } = setup();
    const alice = await userWithKey(db, store);
    const calls: ChatMessage[][] = [];
    const json = scripted({ extraction: { add: [{ content: 'Alice keeps bees.' }], update: [], name: '' } }, calls);
    let clock = 0;
    const read = createLockedMemoryReader(db, store, json, fakeEmbed(), { ...opts, now: () => clock });
    const tick = async (ms: number) => {
      clock += ms;
      await vi.advanceTimersByTimeAsync(ms);
      await read.idle();
    };
    return { db, store, alice, calls, read, tick, extractions: () => calls.filter((m) => m[0]!.content.startsWith('You maintain')).length };
  }

  it('reads a chat once it has been quiet, starting the wait over on each reply, and zeroes its copy of the key', async () => {
    const t = await readerSetup();
    const chat = lockedChat(t.store, t.alice.id, t.alice.key, [['user', 'I keep bees.'], ['assistant', 'Lovely.']]);
    const key = Buffer.from(t.alice.key);
    t.read(t.alice.id, chat, key);
    // The request's own key can go: the reader holds a copy.
    key.fill(0);
    await t.tick(LOCKED_MEMORY_QUIET_MS - 1000);
    t.read(t.alice.id, chat, t.alice.key);
    await t.tick(LOCKED_MEMORY_QUIET_MS - 1000);
    expect(t.extractions()).toBe(0);
    await t.tick(1000);
    expect(t.extractions()).toBe(1);
    expect(t.store.memories(t.alice.id, t.alice.key).memories.map((m) => m.content)).toEqual(['Alice keeps bees.']);
    expect(t.read.waiting()).toBe(0);
  });

  it('zeroes the copy it held once the read is done', async () => {
    const t = await readerSetup();
    const chat = lockedChat(t.store, t.alice.id, t.alice.key, [['user', 'I keep bees.']]);
    const copies: Buffer[] = [];
    const from = Buffer.from;
    const spy = vi.spyOn(Buffer, 'from').mockImplementation(((...args: Parameters<typeof Buffer.from>) => {
      const b = (from as (...a: unknown[]) => Buffer)(...args);
      if (args[0] === t.alice.key) copies.push(b);
      return b;
    }) as typeof Buffer.from);
    t.read(t.alice.id, chat, t.alice.key);
    spy.mockRestore();
    expect(copies).toHaveLength(1);
    expect(copies[0]!.equals(t.alice.key)).toBe(true);
    await t.tick(LOCKED_MEMORY_QUIET_MS);
    expect(t.extractions()).toBe(1);
    expect(copies[0]!.every((b) => b === 0)).toBe(true);
  });

  it(`reads at once when ${LOCKED_MEMORY_BATCH} messages are unread`, async () => {
    const t = await readerSetup();
    const lines = Array.from({ length: LOCKED_MEMORY_BATCH }, (_, i): ['user' | 'assistant', string] => [i % 2 ? 'assistant' : 'user', `line ${i}`]);
    const chat = lockedChat(t.store, t.alice.id, t.alice.key, lines);
    t.read(t.alice.id, chat, t.alice.key);
    await t.tick(0);
    expect(t.extractions()).toBe(1);
  });

  it('puts a read off while paused, and gives up once it has held the key too long', async () => {
    let paused = true;
    const t = await readerSetup({ paused: () => paused });
    const chat = lockedChat(t.store, t.alice.id, t.alice.key, [['user', 'I keep bees.']]);
    t.read(t.alice.id, chat, t.alice.key);
    await t.tick(LOCKED_MEMORY_QUIET_MS);
    expect(t.extractions()).toBe(0);
    expect(t.read.waiting()).toBe(1);
    paused = false;
    await t.tick(LOCKED_MEMORY_QUIET_MS);
    expect(t.extractions()).toBe(1);

    paused = true;
    const other = lockedChat(t.store, t.alice.id, t.alice.key, [['user', 'I keep bees too.']]);
    t.read(t.alice.id, other, t.alice.key);
    for (let waited = 0; waited <= LOCKED_MEMORY_HOLD_MS; waited += LOCKED_MEMORY_QUIET_MS) await t.tick(LOCKED_MEMORY_QUIET_MS);
    expect(t.read.waiting()).toBe(0);
    paused = false;
    await t.tick(LOCKED_MEMORY_HOLD_MS);
    expect(t.extractions()).toBe(1);
    // Read after the chat's next reply instead.
    t.read(t.alice.id, other, t.alice.key);
    await t.tick(LOCKED_MEMORY_QUIET_MS);
    expect(t.extractions()).toBe(2);
  });

  it('tries a preempted read again after another quiet spell', async () => {
    vi.useFakeTimers();
    const { db, store } = setup();
    const alice = await userWithKey(db, store);
    const chat = lockedChat(store, alice.id, alice.key, [['user', 'I keep bees.']]);
    let preempt = true;
    let runs = 0;
    const json: JsonFn = async (messages, schema) => {
      if (schema === EXTRACTION_SCHEMA) {
        runs++;
        if (preempt) throw new PreemptedError();
        return { add: [{ content: 'Alice keeps bees.' }], update: [], name: '' };
      }
      return scripted({})(messages, schema);
    };
    let clock = 0;
    const read = createLockedMemoryReader(db, store, json, fakeEmbed(), { now: () => clock });
    const tick = async (ms: number) => {
      clock += ms;
      await vi.advanceTimersByTimeAsync(ms);
      await read.idle();
    };
    read(alice.id, chat, alice.key);
    await tick(LOCKED_MEMORY_QUIET_MS);
    expect(runs).toBe(1);
    expect(read.waiting()).toBe(1);
    preempt = false;
    await tick(LOCKED_MEMORY_QUIET_MS);
    expect(runs).toBe(2);
    expect(store.memories(alice.id, alice.key).memories).toHaveLength(1);
  });
});

describe('how far a locked chat has been read', () => {
  const at = (n: number) => `2026-12-31 0${n}:00:00`;
  const body = (marks: Partial<LockedBody>, flags: boolean[] = [false, false, false, false]) =>
    ({
      ...emptyLockedBody(),
      ...marks,
      messages: flags.map((no, i) => ({ id: i + 1, role: i % 2 ? 'assistant' : 'user', content: `m${i + 1}`, created_at: at(i + 1), ...(no ? { no_extraction: 1 } : {}) })),
    }) as LockedBody;

  it('says when the last message read was sent and counts what is left, never "[no extraction]" ones', () => {
    expect(memoryProgress(body({}), false)).toEqual({ through: null, left: 4, reading: false });
    expect(memoryProgress(body({ memoryThrough: 2 }), true)).toEqual({ through: at(2), left: 2, reading: true });
    expect(memoryProgress(body({ memoryThrough: 2 }, [false, false, true, true]), false)).toEqual({ through: at(2), left: 0, reading: false });
    expect(memoryProgress(body({ memoryThrough: 4 }), false)).toEqual({ through: at(4), left: 0, reading: false });
    expect(memoryProgress({ ...emptyLockedBody(), messages: [] } as LockedBody, false)).toEqual({ through: null, left: 0, reading: false });
  });

  it('puts it in words for the line at the end of the chat', () => {
    const when = (t: string) => `T${t.slice(11, 13)}`;
    expect(memoryProgressLine({ through: null, left: 0, reading: false }, when)).toBeNull();
    expect(memoryProgressLine({ through: null, left: 1, reading: false }, when)).toBe('Memories: nothing read yet · 1 message to read');
    expect(memoryProgressLine({ through: null, left: 30, reading: true }, when)).toBe('Memories: nothing read yet · 30 messages to read · reading soon');
    expect(memoryProgressLine({ through: at(4), left: 0, reading: true }, when)).toBe('Memories: all read, up to T04');
    expect(memoryProgressLine({ through: at(2), left: 2, reading: false }, when)).toBe('Memories: read up to T02 · 2 messages still to read');
    expect(memoryProgressLine({ through: at(2), left: 2, reading: true }, when)).toBe('Memories: read up to T02 · 2 messages still to read · reading soon');
  });

  it('knows a read is pending from the reply until it is done', async () => {
    vi.useFakeTimers();
    const { db, store } = setup();
    const alice = await userWithKey(db, store);
    const chat = lockedChat(store, alice.id, alice.key, [['user', 'I keep bees.'], ['assistant', 'Lovely.']]);
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const base = scripted({});
    const json: JsonFn = async (m, schema) => {
      await gate;
      return base(m, schema);
    };
    let clock = 0;
    const read = createLockedMemoryReader(db, store, json, fakeEmbed(), { now: () => clock });
    expect(read.pending(alice.id, chat)).toBe(false);
    read(alice.id, chat, alice.key);
    expect(read.pending(alice.id, chat)).toBe(true);
    expect(read.pending(alice.id, chat + 1)).toBe(false);
    clock += LOCKED_MEMORY_QUIET_MS;
    await vi.advanceTimersByTimeAsync(LOCKED_MEMORY_QUIET_MS);
    expect(read.waiting()).toBe(0);
    expect(read.pending(alice.id, chat)).toBe(true); // under way
    release();
    await read.idle();
    expect(read.pending(alice.id, chat)).toBe(false);
    expect(store.read(alice.id, chat, alice.key)!.memoryThrough).toBe(2);
  });
});

describe('locked memories through the app', () => {
  const json = async (res: Response) => ({ status: res.status, body: await res.json() });
  async function ready(ctx: ReturnType<typeof setupApp>, name = 'alice') {
    const cookie = await signIn(ctx, name);
    expect((await call(ctx.app, cookie, 'PUT', '/private-lock', { pin: PIN, password: PASSWORD })).status).toBe(200);
    const unlocked = await json(await call(ctx.app, cookie, 'POST', '/locked/unlock', { pin: PIN }));
    const id = (ctx.db.prepare('SELECT id FROM users WHERE username = ?').get(name) as { id: number }).id;
    return { cookie, key: unlocked.body.key as string, id };
  }
  const seedMemories = (store: LockedStore, userId: number, key: string) =>
    store.updateMemories(userId, keyFromText(key)!, () => ({
      nextId: 3,
      memories: [
        { id: 1, subject: 'user', content: 'Alice keeps bees.', created_at: '2026-12-20 10:00:00', updated_at: '2026-12-20 10:00:00', chat: 1 },
        { id: 2, subject: 'assistant', content: 'Juniper grew up in Lyon.', created_at: '2026-12-21 10:00:00', updated_at: '2026-12-21 10:00:00', chat: 1 },
      ],
    }));

  it('hands a locked chat its locked memories, keeps the ones it recalled on the reply, and asks for a read after it', async () => {
    const reads: [number, number, Buffer][] = [];
    const ctx = setupApp({ lockedMemories: (userId, chatId, key) => reads.push([userId, chatId, Buffer.from(key)]) });
    const alice = await ready(ctx);
    seedMemories(ctx.locked, alice.id, alice.key);
    ctx.model.remembered = [
      { id: 7, content: 'A normal memory.' },
      { id: 1, content: 'Alice keeps bees.', locked: true },
    ];
    const chat = (await json(await call(ctx.app, alice.cookie, 'POST', '/locked', { key: alice.key }))).body.id as number;
    const res = await call(ctx.app, alice.cookie, 'POST', `/locked/${chat}/messages`, { key: alice.key, content: 'How are my bees?' });
    await res.text();
    expect(ctx.model.lockedRecall).toHaveLength(1);
    expect(ctx.model.lockedRecall[0]!.map((f) => [f.id, f.subject, f.content])).toEqual([
      [1, 'user', 'Alice keeps bees.'],
      [2, 'assistant', 'Juniper grew up in Lyon.'],
    ]);
    expect(reads.map(([u, c, k]) => [u, c, k.toString('base64url')])).toEqual([[alice.id, chat, alice.key]]);
    const body = ctx.locked.read(alice.id, chat, keyFromText(alice.key)!)!;
    expect(body.messages.at(-1)).toMatchObject({ remembered: [7], remembered_locked: [1] });
    // A stored chat is never given them.
    const stored = (await json(await call(ctx.app, alice.cookie, 'POST', '/conversations'))).body.id as number;
    await (await call(ctx.app, alice.cookie, 'POST', `/conversations/${stored}/messages`, { content: 'How are my bees?' })).text();
    expect(ctx.model.lockedRecall).toHaveLength(1);
  });

  it('shows a reply\'s locked memories on its "Remembered" line when the chat opens, as they read now', async () => {
    const ctx = setupApp();
    const alice = await ready(ctx);
    seedMemories(ctx.locked, alice.id, alice.key);
    ctx.model.remembered = [{ id: 1, content: 'Alice keeps bees.', locked: true }];
    const chat = (await json(await call(ctx.app, alice.cookie, 'POST', '/locked', { key: alice.key }))).body.id as number;
    await (await call(ctx.app, alice.cookie, 'POST', `/locked/${chat}/messages`, { key: alice.key, content: 'How are my bees?' })).text();
    await call(ctx.app, alice.cookie, 'POST', '/locked-memories/1', { key: alice.key, content: 'Alice keeps three hives of bees.' });
    const opened = await json(await call(ctx.app, alice.cookie, 'POST', `/locked/${chat}/open`, { key: alice.key }));
    expect(opened.body.messages.at(-1).remembered).toEqual([{ id: 1, content: 'Alice keeps three hives of bees.', locked: true }]);
  });

  it('keeps "[no extraction]" on a locked message and its reply, and says so', async () => {
    const ctx = setupApp();
    const alice = await ready(ctx);
    const chat = (await json(await call(ctx.app, alice.cookie, 'POST', '/locked', { key: alice.key }))).body.id as number;
    const text = await (await call(ctx.app, alice.cookie, 'POST', `/locked/${chat}/messages`, { key: alice.key, content: '[no extraction] I keep bees.' })).text();
    expect(JSON.parse(text.split('\n')[0]!)).toMatchObject({ type: 'start', noExtraction: true });
    const body = ctx.locked.read(alice.id, chat, keyFromText(alice.key)!)!;
    expect(body.messages.map((m) => [m.role, m.content, m.no_extraction])).toEqual([
      ['user', 'I keep bees.', true],
      ['assistant', expect.any(String), true],
    ]);
    const opened = await json(await call(ctx.app, alice.cookie, 'POST', `/locked/${chat}/open`, { key: alice.key }));
    expect(opened.body.messages.map((m: { no_extraction: boolean }) => m.no_extraction)).toEqual([true, true]);
    // A retry keeps it on the new reply.
    await (await call(ctx.app, alice.cookie, 'POST', `/locked/${chat}/retry`, { key: alice.key })).text();
    expect(ctx.locked.read(alice.id, chat, keyFromText(alice.key)!)!.messages.at(-1)!.no_extraction).toBe(true);
  });

  it('keeps "[no extraction]" when a private chat is kept as a locked one', async () => {
    const ctx = setupApp();
    const alice = await ready(ctx);
    const made = await json(
      await call(ctx.app, alice.cookie, 'POST', '/locked', {
        key: alice.key,
        messages: [
          { role: 'user', content: '[no extraction] I keep bees.' },
          { role: 'assistant', content: 'Lovely.' },
          { role: 'user', content: 'I play the cello.' },
          { role: 'assistant', content: 'Nice.' },
        ],
      }),
    );
    const body = ctx.locked.read(alice.id, made.body.id, keyFromText(alice.key)!)!;
    expect(body.messages.map((m) => [m.content, !!m.no_extraction])).toEqual([
      ['I keep bees.', true],
      ['Lovely.', true],
      ['I play the cello.', false],
      ['Nice.', false],
    ]);
  });

  it('tells the page how far a locked chat has been read, only with the key, and nothing without a reader', async () => {
    let pending = true;
    const ctx = setupApp({ lockedMemories: Object.assign(() => {}, { pending: () => pending }) });
    const alice = await ready(ctx);
    const bob = await ready(ctx, 'bob');
    const chat = (await json(await call(ctx.app, alice.cookie, 'POST', '/locked', { key: alice.key }))).body.id as number;
    await (await call(ctx.app, alice.cookie, 'POST', `/locked/${chat}/messages`, { key: alice.key, content: 'Hello there.' })).text();
    const opened = await json(await call(ctx.app, alice.cookie, 'POST', `/locked/${chat}/open`, { key: alice.key }));
    expect(opened.body.memories).toEqual({ through: null, left: 2, reading: true });
    ctx.locked.update(alice.id, chat, keyFromText(alice.key)!, (b) => ({ ...b, memoryThrough: b.messages[0]!.id }));
    pending = false;
    const asked = await json(await call(ctx.app, alice.cookie, 'POST', `/locked/${chat}/memory-progress`, { key: alice.key }));
    expect(asked).toEqual({ status: 200, body: { memories: { through: opened.body.messages[0].created_at, left: 1, reading: false } } });
    expect((await call(ctx.app, alice.cookie, 'POST', `/locked/${chat}/memory-progress`, {})).status).toBe(403);
    expect((await call(ctx.app, alice.cookie, 'POST', `/locked/${chat}/memory-progress`, { key: bob.key })).status).toBe(403);
    expect((await call(ctx.app, bob.cookie, 'POST', `/locked/${chat}/memory-progress`, { key: bob.key })).status).toBe(404);
    // Without a reader (locked memories off), there's no line.
    const off = setupApp();
    const carol = await ready(off, 'carol');
    const offChat = (await json(await call(off.app, carol.cookie, 'POST', '/locked', { key: carol.key }))).body.id as number;
    expect((await json(await call(off.app, carol.cookie, 'POST', `/locked/${offChat}/open`, { key: carol.key }))).body.memories).toBeNull();
  });

  it('lists, changes and forgets locked memories only with the key', async () => {
    const embedded: string[][] = [];
    const ctx = setupApp({ embed: fakeEmbed(embedded) });
    const alice = await ready(ctx);
    const bob = await ready(ctx, 'bob');
    seedMemories(ctx.locked, alice.id, alice.key);
    for (const [path, body] of [
      ['/locked-memories', {}],
      ['/locked-memories/1', { content: 'Changed.' }],
      ['/locked-memories/1/forget', {}],
    ] as const) {
      expect((await call(ctx.app, alice.cookie, 'POST', path, body)).status).toBe(403);
      // Bob's own key doesn't open Alice's; with it, Bob sees his own (none).
      expect((await call(ctx.app, alice.cookie, 'POST', path, { ...body, key: bob.key })).status).toBe(403);
    }
    expect((await json(await call(ctx.app, bob.cookie, 'POST', '/locked-memories', { key: bob.key }))).body).toEqual({ memories: [] });
    expect((await call(ctx.app, bob.cookie, 'POST', '/locked-memories/1/forget', { key: bob.key })).status).toBe(404);

    const listed = await json(await call(ctx.app, alice.cookie, 'POST', '/locked-memories', { key: alice.key }));
    expect(listed.body.memories.map((m: { id: number; subject: string; content: string }) => [m.id, m.subject, m.content])).toEqual([
      [2, 'assistant', 'Juniper grew up in Lyon.'],
      [1, 'user', 'Alice keeps bees.'],
    ]);
    // Each names the chat it came from, for the page to name; no vectors reach the page.
    expect(listed.body.memories.map((m: { chat: number | null }) => m.chat)).toEqual([1, 1]);
    expect(JSON.stringify(listed.body)).not.toMatch(/vector|recall/);

    expect((await call(ctx.app, alice.cookie, 'POST', '/locked-memories/1', { key: alice.key, content: '  ' })).status).toBe(400);
    expect((await call(ctx.app, alice.cookie, 'POST', '/locked-memories/1', { key: alice.key, content: 'x'.repeat(401) })).status).toBe(400);
    expect((await call(ctx.app, alice.cookie, 'POST', '/locked-memories/99', { key: alice.key, content: 'Nope.' })).status).toBe(404);
    const changed = await json(await call(ctx.app, alice.cookie, 'POST', '/locked-memories/1', { key: alice.key, content: 'Alice keeps three   hives.' }));
    expect(changed.body.memories.find((m: { id: number }) => m.id === 1).content).toBe('Alice keeps three hives.');
    const sealed = ctx.locked.memories(alice.id, keyFromText(alice.key)!).memories.find((m) => m.id === 1)!;
    expect(sealed.vector && sealed.recall).toBeTruthy();
    expect(embedded.flat()).toContain('Alice keeps three hives.');

    const forgotten = await json(await call(ctx.app, alice.cookie, 'POST', '/locked-memories/2/forget', { key: alice.key }));
    expect(forgotten.body.memories.map((m: { id: number }) => m.id)).toEqual([1]);
    expect(everything(ctx.db)).not.toMatch(/hives|Juniper|Lyon/);
  });

  it("won't turn the PIN off while locked memories need it, and deletes them when asked", async () => {
    const ctx = setupApp();
    const alice = await ready(ctx);
    seedMemories(ctx.locked, alice.id, alice.key);
    const refused = await json(await call(ctx.app, alice.cookie, 'DELETE', '/private-lock', { password: PASSWORD }));
    expect(refused).toEqual({
      status: 409,
      body: { error: 'You have memories from locked chats, which only your PIN opens. Turning the lock off deletes them.', lockedChats: 0, lockedMemories: true },
    });
    expect((await call(ctx.app, alice.cookie, 'DELETE', '/private-lock', { password: PASSWORD, deleteLockedChats: true })).status).toBe(200);
    expect(ctx.db.prepare('SELECT count(*) AS n FROM locked_memories').get()).toEqual({ n: 0 });
  });

  it('needs the current PIN to change it when only locked memories would be lost to a reset password', async () => {
    const { db, store } = setup();
    const alice = await userWithKey(db, store);
    store.updateMemories(alice.id, alice.key, () => ({ nextId: 1, memories: [] }));
    // An admin reset the password: it no longer opens the key.
    expect(await store.setPin(alice.id, '1357', 'a reset password')).toBe('needs-current-pin');
    expect(await store.setPin(alice.id, '1357', 'a reset password', PIN)).toBe('ok');
    expect(store.memories(alice.id, keyFromText(await store.unlock(alice.id, 'pin', '1357'))!)).toEqual({ nextId: 1, memories: [] });
  });
});
