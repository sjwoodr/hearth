// Private chats: nothing is written to the database, so nothing is remembered, summarized, titled,
// searchable or backed up. The browser holds the transcript and sends it with every message; the
// server builds the prompt, streams the reply and forgets it. A search card waits in server memory
// only (one per private chat, for an hour), so a restart drops it and Retry asks again.
import type { PendingSearch, Source } from './web-search.ts';
import { readDrawing, type Drawing } from './drawing.ts';

/** A private chat's id, made by the browser: random, so one user's chats can't be guessed by another. */
export const PRIVATE_CHAT_ID = /^[A-Za-z0-9-]{8,64}$/;

export const MAX_PRIVATE_MESSAGES = 400;
// Replies run longer than what a person types; a few long ones are fine, a pasted book is not.
const MAX_REPLY_CHARS = 64_000;
const MAX_HISTORY_CHARS = 1_000_000;
const MAX_SOURCES = 20;

/** `at`: when the browser says it was sent (SQLite's UTC format), or null. */
export type PrivateMessage = {
  role: 'user' | 'assistant';
  content: string;
  imageCount: number;
  sources: Source[] | null;
  at: string | null;
  /** A reply that offered a picture, and what became of its card (drawing.ts): the browser keeps it. */
  drawing: Drawing | null;
};

const isWebUrl = (url: unknown): url is string => {
  if (typeof url !== 'string' || url.length > 2000) return false;
  try {
    return ['http:', 'https:'].includes(new URL(url).protocol);
  } catch {
    return false;
  }
};

function parseSources(value: unknown): Source[] | null {
  if (!Array.isArray(value)) return null;
  const sources = value
    .filter((s) => isWebUrl(s?.url))
    .slice(0, MAX_SOURCES)
    .map((s) => ({ title: typeof s.title === 'string' ? s.title.slice(0, 200) : s.url, url: s.url as string }));
  return sources.length ? sources : null;
}

/**
 * A private chat's history as the browser sent it, checked like anything else from a client: only
 * user and assistant turns (never a system message), bounded sizes, and ending with the user's
 * message to answer. Faking an assistant turn only fools the sender's own chat.
 */
export function parsePrivateHistory(
  value: unknown,
  maxUserChars: number,
  opts: { endsWithUser?: boolean } = {},
): { messages: PrivateMessage[] } | { error: string } {
  if (!Array.isArray(value) || value.length === 0) return { error: 'A private chat needs its messages.' };
  if (value.length > MAX_PRIVATE_MESSAGES) return { error: `A private chat can send at most ${MAX_PRIVATE_MESSAGES} messages.` };
  const messages: PrivateMessage[] = [];
  let total = 0;
  for (const m of value) {
    if (m?.role !== 'user' && m?.role !== 'assistant') return { error: 'Messages must be from the user or the assistant.' };
    if (typeof m.content !== 'string') return { error: 'Each message needs its text.' };
    const max = m.role === 'user' ? maxUserChars : MAX_REPLY_CHARS;
    if (m.content.length > max) return { error: `A message is too long (max ${max} characters).` };
    total += m.content.length;
    const imageCount = Number.isInteger(m.imageCount) && m.imageCount > 0 ? Math.min(m.imageCount, 4) : 0;
    const at = typeof m.at === 'string' && SQLITE_TIME.test(m.at) && !Number.isNaN(timeOf(m.at)) ? (m.at as string) : null;
    const assistant = m.role === 'assistant';
    messages.push({ role: m.role, content: m.content, imageCount, sources: assistant ? parseSources(m.sources) : null, at, drawing: assistant ? readDrawing(m.drawing) : null });
  }
  if (total > MAX_HISTORY_CHARS) return { error: 'This private chat is too long to send. Start a new one.' };
  // A turn ends with the message to answer; a private chat being kept as a locked one may end with a reply.
  if (opts.endsWithUser !== false && messages.at(-1)!.role !== 'user') return { error: 'The last message must be yours.' };
  return { messages };
}

const SQLITE_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const timeOf = (sqliteUtc: string) => Date.parse(`${sqliteUtc.replace(' ', 'T')}Z`);
/** How far ahead of the server's clock a browser's may be before its times are ignored. */
const CLOCK_SLACK_MS = 5 * 60 * 1000;

/**
 * When each message of a private chat was sent, by the browser's clock (it keeps the chat, so it keeps
 * the times, as the database does for stored chats), or null to send the chat without times: a page from
 * before they were sent, or one missing, out of order or ahead of the server's clock. All or none, so a
 * stamp never sits beside a message without one. A wrong time only misleads the sender's own chat.
 */
export function privateTimes(messages: PrivateMessage[], now: Date): string[] | null {
  const times = messages.map((m) => m.at);
  if (times.some((t) => t === null)) return null;
  const ms = times.map((t) => timeOf(t!));
  if (ms.some((t, i) => i > 0 && t < ms[i - 1]!) || ms.at(-1)! > now.getTime() + CLOCK_SLACK_MS) return null;
  return times as string[];
}

/** How long a private chat's search card stays answerable. */
export const PRIVATE_SEARCH_TTL_MS = 60 * 60 * 1000;
const MAX_PRIVATE_SEARCHES = 100;

/**
 * Search requests waiting in private chats, in memory only. Unlike stored chats' (web-search.ts),
 * these may hold image bytes: nothing here reaches the disk. Keyed by user and chat.
 */
export class PrivateSearches {
  #waiting = new Map<string, PendingSearch>();
  #now: () => Date;

  constructor(now: () => Date = () => new Date()) {
    this.#now = now;
  }

  set(key: string, search: Omit<PendingSearch, 'askedAt'>) {
    this.#expire();
    this.#waiting.delete(key);
    this.#waiting.set(key, { ...search, askedAt: this.#now() });
    // Oldest first (a Map keeps insertion order).
    for (const k of this.#waiting.keys()) {
      if (this.#waiting.size <= MAX_PRIVATE_SEARCHES) break;
      this.#waiting.delete(k);
    }
  }

  /** Removes and returns the chat's request, so a double tap can't run it twice. */
  take(key: string, userId: number): PendingSearch | undefined {
    this.#expire();
    const search = this.#waiting.get(key);
    if (search?.userId !== userId) return undefined;
    this.#waiting.delete(key);
    return search;
  }

  forget(key: string) {
    this.#waiting.delete(key);
  }

  /** The query of the chat's waiting request, without taking it: for a page opening the chat. */
  peek(key: string, userId: number): string | undefined {
    this.#expire();
    const search = this.#waiting.get(key);
    return search?.userId === userId ? search.query : undefined;
  }

  #expire() {
    const cutoff = this.#now().getTime() - PRIVATE_SEARCH_TTL_MS;
    for (const [k, s] of this.#waiting) if (s.askedAt.getTime() <= cutoff) this.#waiting.delete(k);
  }
}
