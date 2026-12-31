// Locked memories (owner's request, 2026-12-31): what's learned in a user's locked chats, kept sealed and recalled only
// in their locked chats. A locked chat used to learn nothing, so a new one knew none of what the last had settled; its
// facts can't go among the normal memories either, where every normal chat (stored in plain text) would recall them.
// - One sealed set per user (`locked_memories`, under the locked chats' key, locked-chats.ts): the facts, when they
//   were learned, and both their vectors (raw text for near-duplicate checks, EmbeddingGemma's document prompt for
//   recall). A vector is a rough copy of the words, so it's sealed with them; recall opens the set in the request.
// - Read by the same model calls as normal extraction (extract.ts `decideMemories`): lasting, stated by the user,
//   near-duplicates, and what they established about the assistant. A locked chat can't change a normal memory: a
//   correction to one becomes a locked memory of its own. Nor does it learn their name (that's a normal setting).
// - The key exists on the server only in a request, so extraction can't wait for a chat to go quiet as the worker's
//   does. After each reply in a locked chat, the api keeps a copy of the key for LOCKED_MEMORY_QUIET_MS, then reads what
//   the chat said since it last read it; a new reply in that chat starts the wait over (its copy replaces the last),
//   and LOCKED_MEMORY_BATCH unread messages read at once. The copy is zeroed when the read is done, fails, or has
//   waited LOCKED_MEMORY_HOLD_MS. What a restart or a long wait skips is read after the chat's next reply.
// - A read takes the unread messages in pieces, oldest first, each as much as normal extraction reads at once
//   (TRANSCRIPT_BUDGET_TOKENS), and marks each piece read once its memories are written, up to LOCKED_MEMORY_PIECES a
//   read (owner's call, 2026-12-31: a locked chat from before this, or a long one, is read whole, not just its newest
//   stretch). A newer reply, a pause or a preemption stops it between pieces; the rest waits for the next read.
// - Recalled in locked chats beside the normal memories, by the same rules (memories.ts `memoryContext`); "for now"
//   ones don't ride on every reply as normal ones do: they're recalled when relevant, with their end date.
import type { DB } from './db.ts';
import { isPreempted } from './busy.ts';
import { job } from './metrics.ts';
import type { EmbedFn, JsonFn } from './ollama.ts';
import { assistantNameFor } from './persona.ts';
import { DOC_PREFIX, MAX_MEMORY_CHARS, withEmbeddings, type LockedFact, type MemorySubject } from './memories.ts';
import { decideMemories, MAX_EXISTING_SHOWN, memoriesToShow, TRANSCRIPT_BUDGET_TOKENS, transcriptOf, type Existing, type NewMemory, type Vectored } from './extract.ts';
import { estimateTokens } from '../shared/memory-budget.ts';
import type { LockedBody, LockedStore } from './locked-chats.ts';
import { localDay } from '../shared/for-now.ts';

/** One locked memory, as it's sealed. */
export type LockedMemory = {
  id: number;
  subject: MemorySubject;
  content: string;
  created_at: string;
  updated_at: string;
  /** The locked chat it was learned in. */
  chat: number | null;
  /** A "for now" memory's last day; recalled with it, never riding on every reply. */
  until?: string;
  /** The raw-text vector (near-duplicate checks), float32 in base64; absent if embedding failed. */
  vector?: string;
  /** The recall vector (DOC_PREFIX), float32 in base64; absent if embedding failed (recall then embeds it). */
  recall?: string;
};

/** A user's locked memories, sealed as one. */
export type LockedMemories = { memories: LockedMemory[]; nextId: number };

export const emptyLockedMemories = (): LockedMemories => ({ memories: [], nextId: 1 });

/** A locked memory as the page lists it: no vectors. */
export type LockedMemoryItem = Pick<LockedMemory, 'id' | 'subject' | 'content' | 'created_at' | 'updated_at' | 'chat'> & { until: string | null };

/**
 * How far a locked chat has been read for memories, for the line in the chat: when the last message read was sent
 * (null: none yet), how many messages are left to read ("[no extraction]" ones aren't counted, as they're never read),
 * and whether a read is waiting or under way.
 */
export type LockedMemoryProgress = { through: string | null; left: number; reading: boolean };

export function memoryProgress(body: LockedBody, reading: boolean): LockedMemoryProgress {
  const mark = body.memoryThrough ?? 0;
  const last = mark ? body.messages.filter((m) => m.id <= mark).at(-1) : undefined;
  const left = body.messages.filter((m) => m.id > mark && !m.no_extraction).length;
  return { through: last?.created_at ?? null, left, reading };
}

export const forPage = (set: LockedMemories): LockedMemoryItem[] =>
  [...set.memories]
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id - a.id)
    .map(({ id, subject, content, created_at, updated_at, chat, until }) => ({ id, subject, content, created_at, updated_at, chat: chat ?? null, until: until ?? null }));

const encode = (v: ArrayLike<number>) => Buffer.from(new Float32Array(v).buffer).toString('base64');
const decode = (text: string) => {
  const bytes = Buffer.from(text, 'base64');
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
};

/** Locked memories as recall reads them (memories.ts `memoryContext`). */
export const lockedFacts = (set: LockedMemories): LockedFact[] =>
  set.memories.map((m) => ({
    id: m.id,
    subject: m.subject,
    content: m.content,
    created_at: m.created_at,
    until: m.until ?? null,
    ...(m.recall ? { vector: decode(m.recall) } : {}),
  }));

/** SQLite's UTC "YYYY-MM-DD HH:MM:SS", as every other created_at. */
const stamp = (at: Date) => at.toISOString().slice(0, 19).replace('T', ' ');

/** A memory's text as typed on the page: one line, trimmed, within the length limit; undefined if it isn't one. */
export function cleanMemoryText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/\s+/g, ' ').trim();
  return text && text.length <= MAX_MEMORY_CHARS ? text : undefined;
}

/** Both vectors for some texts, or none if embedding fails: recall embeds what has none, and duplicates then go unseen. */
async function vectorsFor(texts: string[], embed: EmbedFn | undefined): Promise<{ vector?: string; recall?: string }[]> {
  if (!embed || texts.length === 0) return texts.map(() => ({}));
  try {
    const all = await embed([...texts, ...texts.map((t) => DOC_PREFIX + t)]);
    return texts.map((_, i) => ({ vector: encode(all[i]!), recall: encode(all[texts.length + i]!) }));
  } catch (err) {
    console.error('locked memories: embedding failed, kept without vectors:', err instanceof Error ? err.message : err);
    return texts.map(() => ({}));
  }
}

/** A locked memory's text changed on the page: new vectors (best effort), the time it changed. */
export async function rewritten(memory: LockedMemory, content: string, embed: EmbedFn | undefined, now = new Date()): Promise<LockedMemory> {
  const [vectors] = await vectorsFor([content], embed);
  const { vector: _v, recall: _r, ...rest } = memory;
  return { ...rest, content, updated_at: stamp(now), ...vectors };
}

/** What one piece's read did; `more`: unread messages are left after it. */
export type LockedExtractResult = {
  read: number;
  added: number;
  updated: number;
  self: number;
  duplicates: number;
  unstated: number;
  fleeting: number;
  more: boolean;
};

const NOTHING: LockedExtractResult = { read: 0, added: 0, updated: 0, self: 0, duplicates: 0, unstated: 0, fleeting: 0, more: false };

/** A message as the extractor reads it: its words, or what stood for its images. */
const readText = (m: { content: string; image_count?: number }) =>
  m.content || (m.image_count ? `[${m.image_count === 1 ? 'an image' : `${m.image_count} images`}]` : '');

/**
 * Reads the oldest piece of what a locked chat said since it was last read (as much as normal extraction reads at once)
 * and keeps what's worth remembering among the user's locked memories, then marks the chat read through that piece;
 * `more` says whether unread messages are left. A preemption throws with nothing of the piece written.
 */
export async function extractLocked(
  db: DB,
  store: LockedStore,
  json: JsonFn,
  embed: EmbedFn | undefined,
  userId: number,
  chatId: number,
  key: Buffer,
  opts: { assistant?: string; today?: string; now?: () => Date } = {},
): Promise<LockedExtractResult> {
  const now = opts.now ?? (() => new Date());
  const chat = store.read(userId, chatId, key);
  if (!chat) return NOTHING;
  const through = chat.memoryThrough ?? 0;
  const all = chat.messages.filter((m) => m.id > through);
  if (all.length === 0) return NOTHING;
  // The oldest piece that fits what extraction reads at once (at least one message; "[no extraction]" ones cost nothing).
  let used = 0;
  let end = 0;
  for (; end < all.length; end++) {
    const m = all[end]!;
    if (m.no_extraction) continue;
    used += estimateTokens(`${m.role}: ${readText(m)}`) + 8;
    if (used > TRANSCRIPT_BUDGET_TOKENS && end > 0) break;
  }
  const since = all.slice(0, end);
  const more = end < all.length;
  const lastId = since.at(-1)!.id;
  const markRead = (b: LockedBody) => ((b.memoryThrough ?? 0) === through ? { ...b, memoryThrough: lastId } : undefined);
  // "[no extraction]" and its reply are never read, but the chat is marked read past them.
  const unread = since.filter((m) => !m.no_extraction);
  if (unread.length === 0) {
    store.update(userId, chatId, key, markRead);
    return { ...NOTHING, more };
  }
  const user = db.prepare('SELECT coalesce(display_name, username) AS name FROM users WHERE id = ?').get(userId) as { name: string } | undefined;
  if (!user) return NOTHING;
  const assistant = assistantNameFor(db, userId, opts.assistant ?? 'hearth');
  const { transcript, said } = transcriptOf(
    unread.map((m) => ({ role: m.role, text: readText(m) })),
    user.name,
    assistant,
  );

  // What the extractor is shown: their locked memories (the ones it may rewrite) first, then their normal ones. Its
  // ids are its own (1, 2, …): the two sets number theirs apart.
  const sealed = store.memories(userId, key);
  const lockedTheirs = sealed.memories.filter((m) => m.subject === 'user').sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id - a.id);
  const shownLocked = lockedTheirs.slice(0, MAX_EXISTING_SHOWN / 2);
  const normal = await memoriesToShow(db, userId, said, embed, MAX_EXISTING_SHOWN - shownLocked.length);
  const lockedIdOf = new Map<number, number>();
  const existing: Existing[] = [
    ...shownLocked.map((m, i) => {
      lockedIdOf.set(i + 1, m.id);
      return { id: i + 1, kind: 'fact' as const, content: m.content, until: m.until ?? null };
    }),
    ...normal.map((m, i) => ({ ...m, id: shownLocked.length + i + 1 })),
  ];
  const withVectors = async (subject: MemorySubject): Promise<Vectored[]> => {
    const mine = sealed.memories.filter((m) => m.subject === subject);
    const missing = mine.filter((m) => !m.vector);
    const fresh = missing.length ? await embed!(missing.map((m) => m.content)) : [];
    return [
      ...(await withEmbeddings(db, userId, embed!, undefined, subject)),
      ...mine.filter((m) => m.vector).map((m) => ({ content: m.content, vector: decode(m.vector!) })),
      ...missing.map((m, i) => ({ content: m.content, vector: fresh[i]! })),
    ];
  };
  const normalSelf = (db.prepare("SELECT content FROM memories WHERE user_id = ? AND subject = 'assistant' ORDER BY id").all(userId) as { content: string }[]).map((r) => r.content);
  const decided = await decideMemories(
    {
      username: user.name,
      assistant,
      transcript,
      existing,
      updatable: (id) => lockedIdOf.has(id),
      userVectors: () => withVectors('user'),
      selfKnown: [...normalSelf, ...sealed.memories.filter((m) => m.subject === 'assistant').map((m) => m.content)],
      selfVectors: () => withVectors('assistant'),
    },
    json,
    embed,
    opts.today ?? localDay(),
  );

  // Both vectors for everything new or rewritten, in one call (a failure keeps them without).
  const adds: { subject: MemorySubject; memory: NewMemory }[] = [
    ...decided.kept.map((memory) => ({ subject: 'user' as const, memory })),
    ...decided.selfKept.map((memory) => ({ subject: 'assistant' as const, memory })),
  ];
  const vectors = await vectorsFor([...adds.map((a) => a.memory.content), ...decided.updates.map((u) => u.content)], embed);
  const at = stamp(now());
  let added = 0;
  let self = 0;
  let updated = 0;
  db.transaction(() => {
    store.updateMemories(userId, key, (current) => {
      const memories = [...current.memories];
      let { nextId } = current;
      decided.updates.forEach((u, i) => {
        const id = lockedIdOf.get(u.id);
        const index = memories.findIndex((m) => m.id === id);
        if (index < 0) return;
        const { vector: _v, recall: _r, ...was } = memories[index]!;
        memories[index] = { ...was, content: u.content, ...(u.until ? { until: u.until } : {}), updated_at: at, ...vectors[adds.length + i] };
        updated++;
      });
      adds.forEach(({ subject, memory }, i) => {
        // Exact repeats only: rewordings were judged above.
        if (memories.some((m) => m.subject === subject && m.content.toLowerCase() === memory.content.toLowerCase())) return;
        memories.push({
          id: nextId++,
          subject,
          content: memory.content,
          created_at: at,
          updated_at: at,
          chat: chatId,
          ...(memory.until ? { until: memory.until } : {}),
          ...vectors[i],
        });
        if (subject === 'user') added++;
        else self++;
      });
      return added || self || updated ? { memories, nextId } : undefined;
    });
    store.update(userId, chatId, key, markRead);
  })();
  return {
    read: unread.length,
    added,
    updated,
    self,
    duplicates: decided.duplicates,
    unstated: decided.unstated,
    fleeting: decided.fleeting,
    more,
  };
}

/** How long after a reply in a locked chat its new messages are read, if no other reply comes first. */
export const LOCKED_MEMORY_QUIET_MS = 2 * 60_000;
/** The longest a copy of the key waits for a read to start, counted from the reply it came with. */
export const LOCKED_MEMORY_HOLD_MS = 10 * 60_000;
/** Unread messages that are read at once, without waiting for the chat to go quiet. */
export const LOCKED_MEMORY_BATCH = 12;
/** The most pieces one read takes (each one extraction's worth of model calls); the rest waits for the next read. */
export const LOCKED_MEMORY_PIECES = 10;

/** A read waiting to start: the copy of the key it holds, and when the reply that brought it ended. */
type Waiting = { key: Buffer; timer: ReturnType<typeof setTimeout>; firstAt: number };

/**
 * Reads locked chats for locked memories after their replies: returns what each reply calls with the key that came
 * with it (copied, so the request's own can go). `paused` (a reply being written, a switched or paused model) puts a
 * read off by another quiet spell, within LOCKED_MEMORY_HOLD_MS.
 */
export function createLockedMemoryReader(
  db: DB,
  store: LockedStore,
  json: JsonFn,
  embed: EmbedFn | undefined,
  opts: { assistant?: string; paused?: () => boolean; quietMs?: number; holdMs?: number; now?: () => number } = {},
) {
  const quietMs = opts.quietMs ?? LOCKED_MEMORY_QUIET_MS;
  const holdMs = opts.holdMs ?? LOCKED_MEMORY_HOLD_MS;
  const now = opts.now ?? Date.now;
  const waiting = new Map<string, Waiting>();
  /** Reads taken off the wait and queued or under way, by chat. */
  const going = new Map<string, number>();
  let chain = Promise.resolve();

  const drop = (id: string, entry: Waiting) => {
    clearTimeout(entry.timer);
    entry.key.fill(0);
    if (waiting.get(id) === entry) waiting.delete(id);
  };

  function arm(id: string, userId: number, chatId: number, key: Buffer, firstAt: number, delay: number) {
    const entry: Waiting = { key, firstAt, timer: setTimeout(() => void fire(id, userId, chatId, entry), delay) };
    entry.timer.unref?.();
    waiting.set(id, entry);
  }

  /** Waits again, with the same copy, if there's time left; otherwise lets the copy go. */
  function again(id: string, userId: number, chatId: number, entry: Waiting) {
    if (waiting.get(id) !== entry) return entry.key.fill(0); // a newer reply took over
    if (now() - entry.firstAt + quietMs > holdMs) {
      console.log(`memory: locked chat ${chatId} waited too long; it will be read after a later reply`);
      return drop(id, entry);
    }
    arm(id, userId, chatId, entry.key, entry.firstAt, quietMs);
  }

  function fire(id: string, userId: number, chatId: number, entry: Waiting) {
    if (waiting.get(id) !== entry) return;
    if (opts.paused?.()) return again(id, userId, chatId, entry);
    waiting.delete(id);
    going.set(id, (going.get(id) ?? 0) + 1);
    chain = chain.then(async () => {
      const started = Date.now();
      let retry = false;
      try {
        // Piece by piece, oldest first, each marked read once written: stopped anywhere, the rest is read later.
        for (let piece = 1; piece <= LOCKED_MEMORY_PIECES; piece++) {
          const r = await extractLocked(db, store, json, embed, userId, chatId, entry.key, { assistant: opts.assistant });
          if (r.read) {
            job('memory', 'ok');
            // Counts only: nothing of what was said or learned.
            console.log(
              `memory: locked chat ${chatId}${r.more || piece > 1 ? ` piece ${piece}` : ''} done in ${((Date.now() - started) / 1000).toFixed(1)}s: read ${r.read}, added ${r.added}, ` +
                `updated ${r.updated}, ${r.self} about the assistant, skipped ${r.duplicates} duplicate(s), ${r.unstated} not said by the user, ${r.fleeting} only for the day` +
                (r.more ? ', more to read' : ''),
            );
          }
          if (!r.more) break;
          // A newer reply's read carries on from here; a pause waits, as before the first piece.
          if (waiting.has(id)) break;
          if (opts.paused?.()) {
            retry = true;
            break;
          }
        }
      } catch (err) {
        if (isPreempted(err)) {
          job('memory', 'preempted');
          retry = !waiting.has(id); // a newer reply's wait will read it anyway
        } else {
          job('memory', 'failed');
          console.error(`memory: locked chat ${chatId} failed:`, err instanceof Error ? err.message : err);
        }
      } finally {
        const n = (going.get(id) ?? 1) - 1;
        if (n > 0) going.set(id, n);
        else going.delete(id);
        if (retry && now() - entry.firstAt + quietMs <= holdMs) {
          arm(id, userId, chatId, entry.key, entry.firstAt, quietMs);
        } else entry.key.fill(0);
      }
    });
  }

  const read = (userId: number, chatId: number, key: Buffer) => {
    const id = `${userId}:${chatId}`;
    const before = waiting.get(id);
    if (before) drop(id, before);
    const copy = Buffer.from(key);
    let unread = 0;
    try {
      const chat = store.read(userId, chatId, copy);
      unread = chat ? chat.messages.filter((m) => m.id > (chat.memoryThrough ?? 0)).length : 0;
    } catch {
      // Read when it fires, which says what's wrong.
    }
    arm(id, userId, chatId, copy, now(), unread >= LOCKED_MEMORY_BATCH ? 0 : quietMs);
  };
  /** The reads still waiting (tests). */
  read.waiting = () => waiting.size;
  /** Whether a read of this chat is waiting, queued or under way (the line in the chat). */
  read.pending = (userId: number, chatId: number) => waiting.has(`${userId}:${chatId}`) || going.has(`${userId}:${chatId}`);
  /** Resolves when every read started so far is done (tests). */
  read.idle = () => chain;
  return read;
}
