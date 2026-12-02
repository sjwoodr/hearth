// An admin's pause on every model call, for maintenance or a benchmark on the same machine: replies,
// background jobs, word lookups and reading aloud stop until it ends, and hearth's models are unloaded,
// so nothing of hearth's is in memory or loads meanwhile. Stored in `settings` like the model switch
// (active-model.ts), so the api and the worker see it within CACHE_MS. A pause always has an end: a
// forgotten one can't leave hearth off for good.
import { PreemptedError } from './busy.ts';
import type { DB } from './db.ts';
import type { ChatFn } from './ollama.ts';

const KEY = 'model_pause';
/** How long a read is reused: every model call asks, so this keeps it off the database. */
const CACHE_MS = 2000;
/** The longest pause an admin can set (the page offers 1, 2 and 4 hours). */
export const MAX_PAUSE_MINUTES = 8 * 60;

/** A pause length for the admin console: "90", "90m", "2h" or "1h30m", in minutes; undefined if unreadable. */
export function parsePauseLength(text: string): number | undefined {
  const m = /^(?:(\d+)h)?(?:(\d+)m?)?$/i.exec(text.trim());
  if (!m || (m[1] === undefined && m[2] === undefined)) return undefined;
  return Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0);
}

/** A pause in force: until when, since when and who started it (ISO times). */
export type ModelPauseInfo = { until: string; since: string; by: string };

export type ModelPause = {
  /** The pause in force, or undefined (none, or it has run out). */
  current(): ModelPauseInfo | undefined;
  active(): boolean;
  /** Pauses for `minutes` from now (replacing a pause in force). */
  start(minutes: number, by: string): ModelPauseInfo;
  /** Ends a pause early. */
  end(): void;
};

/**
 * A model call refused because of a pause. It is a PreemptedError, so every background job already
 * treats it as "write nothing, try again later", without a failure backoff.
 */
export class PausedError extends PreemptedError {
  readonly until: string;
  constructor(until: string) {
    super();
    this.name = 'PausedError';
    this.message = `Model access is paused by an admin until ${until}.`;
    this.until = until;
  }
}

export function createModelPause(db: DB, opts: { now?: () => number } = {}): ModelPause {
  const now = opts.now ?? Date.now;
  let cached: { at: number; stored: ModelPauseInfo | undefined } | undefined;

  function stored(): ModelPauseInfo | undefined {
    if (cached && now() - cached.at < CACHE_MS) return cached.stored;
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(KEY) as { value: string } | undefined;
    let value: ModelPauseInfo | undefined;
    try {
      value = row ? (JSON.parse(row.value) as ModelPauseInfo) : undefined;
    } catch {
      value = undefined;
    }
    cached = { at: now(), stored: value };
    return value;
  }

  function current(): ModelPauseInfo | undefined {
    const s = stored();
    // An unreadable end counts as over: a pause must never outlive its time.
    return s && Date.parse(s.until) > now() ? s : undefined;
  }

  function write(value: ModelPauseInfo | undefined) {
    if (value) {
      db.prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(KEY, JSON.stringify(value));
    } else {
      db.prepare('DELETE FROM settings WHERE key = ?').run(KEY);
    }
    cached = { at: now(), stored: value };
  }

  return {
    current,
    active: () => current() !== undefined,
    start(minutes, by) {
      const span = Math.min(Math.max(Math.round(minutes), 1), MAX_PAUSE_MINUTES);
      const pause = { until: new Date(now() + span * 60_000).toISOString(), since: new Date(now()).toISOString(), by };
      write(pause);
      return pause;
    },
    end: () => write(undefined),
  };
}

/** `fn`, refusing each call with PausedError while a pause is in force (before it takes a slot). */
export function pausable<A extends unknown[], R>(pause: ModelPause, fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return async (...args) => {
    const p = pause.current();
    if (p) throw new PausedError(p.until);
    return fn(...args);
  };
}

/** The same for a streaming chat function. */
export function pausableChat(pause: ModelPause, fn: ChatFn): ChatFn {
  return async function* (messages, signal, opts) {
    const p = pause.current();
    if (p) throw new PausedError(p.until);
    yield* fn(messages, signal, opts);
  };
}

/**
 * The /api routes that call a model (all POST): a pause refuses them with 503 before anything is
 * saved, so a sent message comes back to its box. A new route that calls a model belongs here; the
 * model functions refuse too (pausable), so one left out fails after saving instead.
 */
const MODEL_ROUTES = [
  /^\/conversations\/[^/]+\/(messages|retry|search|title-suggestion)$/,
  /^\/private\/[^/]+\/(messages|search)$/,
  /^\/locked\/[^/]+\/(messages|retry|search|title-suggestion)$/,
  /^\/(word|speech)$/,
];

/** Whether a request to `path` (under /api) calls a model. */
export function callsModel(method: string, path: string): boolean {
  if (method !== 'POST') return false;
  const route = path.replace(/^\/api(?=\/)/, '');
  return MODEL_ROUTES.some((re) => re.test(route));
}

/**
 * Unloads hearth's models once at the start of each pause, wherever it was started (the page or the
 * admin console): models still loaded would hold memory the pause is meant to free. Returns the
 * check to run on a timer; it remembers which pause it has handled, so it unloads once per pause.
 */
export function unloadOnPause(pause: ModelPause, unload: () => Promise<string[]>): () => Promise<void> {
  let handled: string | undefined;
  return async () => {
    const p = pause.current();
    if (!p || p.since === handled) return;
    handled = p.since;
    try {
      const names = await unload();
      console.log(`model: paused by ${p.by} until ${p.until}; unloaded ${names.join(', ') || 'nothing'}`);
    } catch (err) {
      console.error('model: paused, but unloading failed:', err instanceof Error ? err.message : err);
    }
  };
}

/** Runs unloadOnPause every few seconds in the api process. */
export function startPauseUnloader(pause: ModelPause, unload: () => Promise<string[]>, everyMs = 5000): () => void {
  const check = unloadOnPause(pause, unload);
  const timer = setInterval(() => void check(), everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
