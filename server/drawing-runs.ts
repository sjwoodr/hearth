// Pictures being drawn, kept so a page that lost its connection can pick one up again (owner's request, 2026-12-30: a
// phone's screen locked for a moment mid-picture, Safari dropped the request, and the server took that for Stop and
// cancelled the job). A page that asks for it (`keep` on POST /drawing, with a run id it made) gets a run: every event
// the drawing sends is kept here, in order, and the request only listens to it, so closing the request leaves the
// picture drawing. POST /drawing/resume listens again from the events the page already has; POST /drawing/stop is Stop.
//
// In memory only, never on disk (pictures are never stored): the finished picture sits in its `done` event until
// RUN_KEEP_MS after the run ends, then goes, as does everything else about the run. A restart loses them all (the page
// says so). One process: a second api replica wouldn't see another's runs.

/** How long a finished run is kept for its page to come back for it. */
export const RUN_KEEP_MS = 5 * 60_000;
/** Runs kept per user at once; past it the oldest finished one goes (a running one is never dropped). */
export const MAX_RUNS_PER_USER = 8;

/** A run id: made by the page (so Stop knows it before the first event arrives), 32 hex characters. */
export const isRunId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);

type Listener = (event: object) => void;

export type DrawingRun = {
  readonly id: string;
  /** Aborted by Stop (or, for a run that isn't kept, by the request closing): cancels the job. */
  readonly stop: AbortController;
  /** Adds an event, sent to everyone listening. */
  push(event: object): void;
  /** No more events. */
  end(): void;
  /** Listens from event `from` (those before it already seen): sends what's kept, then each new one; `onEnd` once it ends. */
  listen(from: number, listener: Listener, onEnd: () => void): () => void;
};

export function drawingRun(id: string, onEnded?: () => void): DrawingRun {
  const events: object[] = [];
  const listeners = new Set<{ send: Listener; onEnd: () => void }>();
  let ended = false;
  return {
    id,
    stop: new AbortController(),
    push(event) {
      if (ended) return;
      events.push(event);
      for (const l of listeners) l.send(event);
    },
    end() {
      if (ended) return;
      ended = true;
      for (const l of [...listeners]) l.onEnd();
      listeners.clear();
      onEnded?.();
    },
    listen(from, send, onEnd) {
      for (const event of events.slice(Math.max(0, from))) send(event);
      if (ended) {
        onEnd();
        return () => undefined;
      }
      const entry = { send, onEnd };
      listeners.add(entry);
      return () => void listeners.delete(entry);
    },
  };
}

export type DrawingRuns = ReturnType<typeof drawingRuns>;

/** The kept runs, per user. `now` for tests. */
export function drawingRuns(now: () => number = Date.now, keepMs = RUN_KEEP_MS) {
  // Keyed `<user>:<id>`, so one user can't reach another's run even with its id.
  const runs = new Map<string, { run: DrawingRun; userId: number; endedAt?: number; started: number }>();
  const keyOf = (userId: number, id: string) => `${userId}:${id}`;
  const sweep = () => {
    const t = now();
    for (const [k, r] of runs) if (r.endedAt !== undefined && t - r.endedAt >= keepMs) runs.delete(k);
  };
  return {
    /** A new kept run, or undefined if that id is taken. */
    start(userId: number, id: string): DrawingRun | undefined {
      sweep();
      const key = keyOf(userId, id);
      if (runs.has(key)) return undefined;
      const mine = [...runs.entries()].filter(([, r]) => r.userId === userId).sort((a, b) => a[1].started - b[1].started);
      let over = mine.length + 1 - MAX_RUNS_PER_USER;
      for (const [k, r] of mine) {
        if (over <= 0) break;
        if (r.endedAt !== undefined) {
          runs.delete(k);
          over--;
        }
      }
      const entry: { run: DrawingRun; userId: number; endedAt?: number; started: number } = {
        run: drawingRun(id, () => (entry.endedAt = now())),
        userId,
        started: now(),
      };
      runs.set(key, entry);
      return entry.run;
    },
    get(userId: number, id: string): DrawingRun | undefined {
      sweep();
      return runs.get(keyOf(userId, id))?.run;
    },
    /** How many are kept (tests). */
    size: () => (sweep(), runs.size),
  };
}
