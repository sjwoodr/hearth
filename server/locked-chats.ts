// Locked chats (owner's request, 2026-11-30): a private chat that can be picked up on another device. Saved, but only
// as ciphertext (locked-crypto.ts), under a key that exists in plain form only in the open page, which got it by
// unlocking with the PIN (or the password), and in the server's memory for the length of a request that sends it,
// plus the summary that request sets off. So:
// - Nothing that runs without the user reads them: memory extraction, the worker's summaries, retitling, look-back,
//   search and the admin console all work on `conversations`/`messages`, and locked chats are a table of their own,
//   so there's nothing to forget to guard (the "[no extraction]" work needed a guard in six places).
// - Recall reads the user's memories for each reply, and their locked memories beside them: what was learned in
//   their locked chats, sealed under the same key (locked-memories.ts), read a couple of minutes after a reply while
//   the api still holds a copy of the key. Nothing from a locked chat ever reaches their normal memories.
// - A long chat still folds into a summary: the api does it right after a reply, while it has the key, then drops
//   it (createLockedSummarizer). A fold is due at half the context budget and trimming starts at all of it, so one
//   that's missed (a restart, a preemption) simply happens after a later reply.
// - Images are seen on their own turn only and never described, as in a private chat: a description would be
//   background work without the key. A waiting search card is kept in memory, never in pending_searches.
// The page asks for the key with the PIN (POST /locked/unlock, private-lock.ts, counted with the private-chat lock's
// tries), keeps it in memory, sends it in the body of every locked-chat request, and forgets it when the page is
// hidden or idle 5 minutes, as a private chat locks, and as soon as they leave the locked chats (ChatApp.tsx).
import type { DB } from './db.ts';
import { foldIn, planFold, contextUseOf, type ContextUse, type FoldMessage, type SummaryFold } from './summarize.ts';
import { isPreempted } from './busy.ts';
import { job } from './metrics.ts';
import type { JsonFn } from './ollama.ts';
import { assistantNameFor } from './persona.ts';
import { currentMemories, type Message } from './conversations.ts';
import type { Drawing } from './drawing.ts';
import type { Recalled } from './lookback.ts';
import type { DrewOn, Source } from './web-search.ts';
import { keyFromText, keyText, newChatKey, open, seal, unwrapKey, wrapKey, type WrapKind } from './locked-crypto.ts';
import { emptyLockedMemories, type LockedMemories } from './locked-memories.ts';

/** A message as a locked chat keeps it, sealed with the rest. */
export type LockedMessage = {
  id: number;
  role: 'user' | 'assistant';
  content: string;
  image_count: number;
  sources: Source[] | null;
  created_at: string;
  drawing?: Drawing | null;
  notes_saved?: boolean;
  recalled?: Recalled[];
  /** Ids of the memories behind the "Remembered" and "For now" lines, read back as they are now. */
  remembered?: number[];
  for_now?: number[];
  /** Ids of locked memories (locked-memories.ts) behind the "Remembered" line. */
  remembered_locked?: number[];
  /** A message they started with "[no extraction]", and its reply: never read for memories. */
  no_extraction?: boolean;
};

/** Everything a locked chat holds, sealed as one. */
export type LockedBody = {
  title: string | null;
  messages: LockedMessage[];
  nextId: number;
  summary: string | null;
  summaryThrough: number;
  folds: SummaryFold[];
  /** The model's private notes (save_notes): never sent to the page. */
  notes: string;
  /** The newest message read for locked memories (locked-memories.ts); absent before any was. */
  memoryThrough?: number;
};

export const emptyLockedBody = (): LockedBody => ({ title: null, messages: [], nextId: 1, summary: null, summaryThrough: 0, folds: [], notes: '' });

/** A locked chat in the list: its title only when the key came with the request. */
export type LockedListItem = { id: number; title?: string | null; created_at: string; updated_at: string };

/** A user's locked chats: off (no server secret), setup (no key yet: no PIN, or one set before locked chats), ready. */
export type LockedStatus = 'off' | 'setup' | 'ready';

const bodyAad = (userId: number, chatId: number) => `hearth-locked-chat:v1:${userId}:${chatId}`;
const memoriesAad = (userId: number) => `hearth-locked-memories:v1:${userId}`;
const checkAad = (userId: number) => `hearth-locked-check:v1:${userId}`;
const KEY_CHECK = 'hearth locked chats';
/** The newest time in SQLite's UTC format, as created_at is everywhere else. */
export const sqliteNow = (now = new Date()) => now.toISOString().slice(0, 19).replace('T', ' ');

type KeyRow = { pin_wrap: string; password_wrap: string; key_check: string };

export type LockedStore = ReturnType<typeof lockedStore>;

/**
 * The locked chats in the database, and the wrapped keys. `secret` is HEARTH_LOCKED_CHATS_SECRET; without one, locked
 * chats are off, though counting and deleting them still work (a PIN can be turned off).
 */
export function lockedStore(db: DB, secret: string | undefined) {
  const keyRow = (userId: number) =>
    db.prepare('SELECT pin_wrap, password_wrap, key_check FROM locked_keys WHERE user_id = ?').get(userId) as KeyRow | undefined;
  const count = (userId: number) => (db.prepare('SELECT count(*) AS n FROM locked_chats WHERE user_id = ?').get(userId) as { n: number }).n;
  const memoryRow = (userId: number) => db.prepare('SELECT body FROM locked_memories WHERE user_id = ?').get(userId) as { body: string } | undefined;
  const hasMemories = (userId: number) => !!memoryRow(userId);
  /** Their locked memories, opened; none yet is an empty set. Throws if their key doesn't open them (it always should). */
  const memories = (userId: number, key: Buffer): LockedMemories => {
    const row = memoryRow(userId);
    if (!row) return emptyLockedMemories();
    const text = open(key, row.body, memoriesAad(userId));
    if (text === undefined) throw new Error("locked memories didn't open with the key that unlocked them");
    return JSON.parse(text) as LockedMemories;
  };
  const need = () => {
    if (!secret) throw new Error('Locked chats are off: HEARTH_LOCKED_CHATS_SECRET is not set.');
    return secret;
  };
  const read = (userId: number, chatId: number, key: Buffer): LockedBody | undefined => {
    const row = db.prepare('SELECT body FROM locked_chats WHERE id = ? AND user_id = ?').get(chatId, userId) as { body: string } | undefined;
    if (!row) return undefined;
    const text = open(key, row.body, bodyAad(userId, chatId));
    if (text === undefined) throw new Error(`locked chat ${chatId} didn't open with the key that unlocked it`);
    return JSON.parse(text) as LockedBody;
  };

  return {
    enabled: !!secret,

    status(userId: number): LockedStatus {
      if (!secret) return 'off';
      const pin = db.prepare('SELECT private_pin_hash IS NOT NULL AS pin FROM users WHERE id = ?').get(userId) as { pin: number } | undefined;
      return pin?.pin && keyRow(userId) ? 'ready' : 'setup';
    },

    count,

    /**
     * After the PIN is set or changed (the password checked already): the key wrapped under the new PIN and the
     * password. A user without one gets a new key. One whose password no longer opens theirs (an admin reset it) needs
     * the current PIN instead: 'needs-current-pin' when it wasn't sent or is wrong, unless they have no locked chats to
     * lose, when a new key is simply made.
     */
    async setPin(userId: number, pin: string, password: string, currentPin?: string): Promise<'ok' | 'needs-current-pin'> {
      const s = need();
      const row = keyRow(userId);
      let key = row ? await unwrapKey(s, 'password', userId, password, row.password_wrap) : undefined;
      if (row && !key && currentPin) key = await unwrapKey(s, 'pin', userId, currentPin, row.pin_wrap);
      if (row && !key && (count(userId) > 0 || hasMemories(userId))) return 'needs-current-pin';
      key ??= newChatKey();
      const [pinWrap, passwordWrap] = await Promise.all([wrapKey(s, 'pin', userId, pin, key), wrapKey(s, 'password', userId, password, key)]);
      db.prepare(
        `INSERT INTO locked_keys (user_id, pin_wrap, password_wrap, key_check) VALUES (?, ?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET pin_wrap = excluded.pin_wrap, password_wrap = excluded.password_wrap, key_check = excluded.key_check`,
      ).run(userId, pinWrap, passwordWrap, seal(key, KEY_CHECK, checkAad(userId)));
      return 'ok';
    },

    /** Whether the user has locked memories (sealed, so how many isn't known without the key). */
    hasMemories,

    /** Whether the user has a key at all (a PIN set since locked chats arrived). */
    hasKey: (userId: number) => !!keyRow(userId),

    /** The key, as the page will hold it, from the PIN or the password; undefined when it doesn't open it. */
    async unlock(userId: number, kind: WrapKind, value: string): Promise<string | undefined> {
      const row = keyRow(userId);
      if (!row) return undefined;
      const key = await unwrapKey(need(), kind, userId, value, kind === 'pin' ? row.pin_wrap : row.password_wrap);
      return key ? keyText(key) : undefined;
    },

    /** The key a request sent, if it's this user's: checked against the sealed check, which only their key opens. */
    keyFor(userId: number, sent: unknown): Buffer | undefined {
      if (!secret) return undefined;
      const key = keyFromText(sent);
      const row = key && keyRow(userId);
      return row && open(key, row.key_check, checkAad(userId)) === KEY_CHECK ? key : undefined;
    },

    /** Deletes every locked chat and locked memory of the user's, and their key: turning the PIN off with nothing left to open them. */
    removeAll(userId: number): number {
      return db.transaction(() => {
        const gone = db.prepare('DELETE FROM locked_chats WHERE user_id = ?').run(userId).changes;
        db.prepare('DELETE FROM locked_memories WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM locked_keys WHERE user_id = ?').run(userId);
        return gone;
      })();
    },

    /** Their locked chats, most recently changed first; the titles only with their key. */
    list(userId: number, key?: Buffer): LockedListItem[] {
      const rows = db
        .prepare('SELECT id, created_at, updated_at FROM locked_chats WHERE user_id = ? ORDER BY updated_at DESC, id DESC')
        .all(userId) as LockedListItem[];
      if (!key) return rows;
      return rows.map((r) => {
        try {
          return { ...r, title: read(userId, r.id, key)?.title ?? null };
        } catch {
          return { ...r, title: null };
        }
      });
    },

    create(userId: number, key: Buffer, body: LockedBody): number {
      return db.transaction(() => {
        const id = Number(db.prepare("INSERT INTO locked_chats (user_id, body) VALUES (?, '')").run(userId).lastInsertRowid);
        db.prepare('UPDATE locked_chats SET body = ? WHERE id = ?').run(seal(key, JSON.stringify(body), bodyAad(userId, id)), id);
        return id;
      })();
    },

    /** The chat, opened; undefined if it isn't theirs. Throws if their key doesn't open it (it always should). */
    read,

    /**
     * Changes a chat in one step (read, change, seal, write: synchronous, so nothing else in this process can come
     * between). `change` returns the new body, or undefined to leave it be. Returns what was written, if anything.
     */
    update(userId: number, chatId: number, key: Buffer, change: (body: LockedBody) => LockedBody | undefined): LockedBody | undefined {
      return db.transaction(() => {
        const body = read(userId, chatId, key);
        const next = body && change(body);
        if (!next) return undefined;
        db.prepare("UPDATE locked_chats SET body = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?").run(
          seal(key, JSON.stringify(next), bodyAad(userId, chatId)),
          chatId,
          userId,
        );
        return next;
      })();
    },

    remove: (userId: number, chatId: number) => db.prepare('DELETE FROM locked_chats WHERE id = ? AND user_id = ?').run(chatId, userId).changes > 0,

    /** Their locked memories (locked-memories.ts), opened with the key. */
    memories,

    /** Changes their locked memories in one step, as `update` does a chat; returns what was written, if anything. */
    updateMemories(userId: number, key: Buffer, change: (now: LockedMemories) => LockedMemories | undefined): LockedMemories | undefined {
      return db.transaction(() => {
        const next = change(memories(userId, key));
        if (!next) return undefined;
        db.prepare(
          `INSERT INTO locked_memories (user_id, body) VALUES (?, ?)
           ON CONFLICT (user_id) DO UPDATE SET body = excluded.body, updated_at = datetime('now')`,
        ).run(userId, seal(key, JSON.stringify(next), memoriesAad(userId)));
        return next;
      })();
    },
  };
}

/** What Suggest reads of a locked chat, as `titleLines` (retitle.ts) does of a stored one: their messages, oldest first. */
export const lockedTitleLines = (body: LockedBody): string[] =>
  body.messages
    .filter((m) => m.role === 'user')
    .map((m) => m.content || (m.image_count ? '[an image]' : ''))
    .filter(Boolean);

/**
 * A locked chat's messages as the page shows them (`Message`): the memories on its lines read as they are now, the
 * locked ones from `lockedMemories` (by id).
 */
export function lockedMessagesForPage(db: DB, userId: number, body: LockedBody, lockedMemories: LockedMemories = emptyLockedMemories()): Message[] {
  const memories = currentMemories(db, userId, body.messages.flatMap((m) => [...(m.remembered ?? []), ...(m.for_now ?? [])]));
  const lines = (ids?: number[]) => (ids ?? []).flatMap((id) => (memories.has(id) ? [{ id, content: memories.get(id)! }] : []));
  const sealed = new Map(lockedMemories.memories.map((m) => [m.id, m.content]));
  const lockedLines = (ids?: number[]) => (ids ?? []).flatMap((id) => (sealed.has(id) ? [{ id, content: sealed.get(id)!, locked: true as const }] : []));
  return body.messages.map((m) => ({
    id: m.id,
    role: m.role,
    content: m.content,
    image_count: m.image_count,
    image_note: null,
    sources: m.sources,
    notes_saved: !!m.notes_saved,
    no_extraction: !!m.no_extraction,
    recalled: m.recalled ?? [],
    remembered: [...lines(m.remembered), ...lockedLines(m.remembered_locked)],
    for_now: lines(m.for_now),
    drawing: m.drawing ?? null,
    created_at: m.created_at,
  }));
}

/** The messages a locked chat's prompt still shows (newer than its summary), as folding reads them. */
const unsummarized = (body: LockedBody): FoldMessage[] =>
  body.messages
    .filter((m) => m.id > body.summaryThrough)
    .map((m) => ({ id: m.id, role: m.role, content: m.content, image_count: m.image_count, image_note: null, no_extraction: 0 }));

/** A locked chat's context meter, counted as its folds count. */
export const lockedContextUse = (body: LockedBody, budget: number): ContextUse => contextUseOf(unsummarized(body), budget);

/** Adds a message, returning the new body and its id. */
export function withMessage(body: LockedBody, message: Omit<LockedMessage, 'id'>): { body: LockedBody; id: number } {
  const id = body.nextId;
  return { body: { ...body, messages: [...body.messages, { ...message, id }], nextId: id + 1 }, id };
}

/** What a reply drew on, as a locked message keeps it: memories by id, as a stored one does, its locked memories apart. */
export const keptDrewOn = (drewOn: DrewOn) => ({
  ...(drewOn.recalled.length ? { recalled: drewOn.recalled } : {}),
  ...(drewOn.remembered.some((m) => !m.locked) ? { remembered: drewOn.remembered.filter((m) => !m.locked).map((m) => m.id) } : {}),
  ...(drewOn.remembered.some((m) => m.locked) ? { remembered_locked: drewOn.remembered.filter((m) => m.locked).map((m) => m.id) } : {}),
  ...(drewOn.for_now?.length ? { for_now: drewOn.for_now.map((m) => m.id) } : {}),
});

/** How long a summary job may wait to start, holding a copy of the key, before it gives up for this time. */
export const LOCKED_SUMMARY_WAIT_MS = 10 * 60_000;

/**
 * Folds long locked chats into their summary, one at a time, right after a reply, with a copy of the key that came
 * with it. The copy is dropped (and zeroed) when the fold is done, fails, is preempted, or has waited
 * LOCKED_SUMMARY_WAIT_MS without starting; a fold that didn't happen is tried again after the chat's next reply.
 */
export function createLockedSummarizer(
  db: DB,
  store: LockedStore,
  json: JsonFn,
  budget: number,
  assistant = 'hearth',
  now: () => number = Date.now,
) {
  const pending = new Set<string>();
  let chain = Promise.resolve();
  async function fold(userId: number, chatId: number, key: Buffer) {
    const body = store.read(userId, chatId, key);
    if (!body) return;
    const messages = unsummarized(body);
    const folding = planFold(messages, budget);
    if (!folding) return;
    const user = db.prepare('SELECT coalesce(display_name, username) AS name FROM users WHERE id = ?').get(userId) as { name: string } | undefined;
    if (!user) return;
    console.log(`summary: folding ${folding.length} older message(s) of locked chat ${chatId}…`);
    const summary = await foldIn(json, body.summary, user.name, assistantNameFor(db, userId, assistant), folding);
    // Only if nothing else folded it meanwhile; the line goes after the newest message at the time, as in a stored chat.
    const done = store.update(userId, chatId, key, (b) =>
      b.summaryThrough !== body.summaryThrough
        ? undefined
        : { ...b, summary, summaryThrough: folding.at(-1)!.id, folds: [...b.folds, { afterMessageId: messages.at(-1)!.id, folded: folding.length }] },
    );
    if (done) {
      job('summary', 'ok');
      console.log(`summary: locked chat ${chatId} updated`);
    }
  }
  /** Queues a fold for this chat if it's long enough; `key` is copied, so the request's own can go. */
  return (userId: number, chatId: number, key: Buffer) => {
    const id = `${userId}:${chatId}`;
    if (pending.has(id)) return;
    pending.add(id);
    const copy = Buffer.from(key);
    const queuedAt = now();
    chain = chain.then(async () => {
      try {
        if (now() - queuedAt > LOCKED_SUMMARY_WAIT_MS) {
          console.log(`summary: locked chat ${chatId} waited too long; it will fold after a later reply`);
          return;
        }
        await fold(userId, chatId, copy);
      } catch (err) {
        const preempted = isPreempted(err);
        job('summary', preempted ? 'preempted' : 'failed');
        if (preempted) console.log(`summary: locked chat ${chatId} put off: ${(err as Error).message}`);
        else console.error(`summary: locked chat ${chatId} failed:`, err instanceof Error ? err.message : err);
      } finally {
        copy.fill(0);
        pending.delete(id);
      }
    });
  };
}
