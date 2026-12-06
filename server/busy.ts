import type { ChatFn, JsonFn, SpeakFn } from './ollama.ts';

/** A background model call was cancelled so a chat reply could go first. Retry it later. */
export class PreemptedError extends Error {
  constructor() {
    super('Paused so a chat reply could go first.');
    this.name = 'PreemptedError';
  }
}
export const isPreempted = (err: unknown): err is PreemptedError => err instanceof PreemptedError;

/** How long a background call may wait before it takes the next free slot and can't be preempted. */
export const BACKGROUND_MAX_WAIT_MS = 10 * 60 * 1000;

type Job = {
  kind: 'reply' | 'background';
  userId?: number;
  queuedAt: number;
  /** Starts the job once it has a slot. */
  start: () => void;
  /** Cancels a running background call so a reply can have its slot. Cleared once used. */
  preempt?: () => void;
  /** Preempted, and its slot not yet released. */
  freeing?: boolean;
  /** Waited past BACKGROUND_MAX_WAIT_MS: runs next, and isn't preempted. */
  protected?: boolean;
  /** A reply that would rather have the background slot (speech: another model, so chat keeps its slot). */
  backgroundSlotFirst?: boolean;
  /** With pinned slots: the Ollama slot it runs on. */
  slot?: number;
  /** With pinned slots: why it got that one. */
  why?: SlotWhy;
  /** How long it waited for a slot, in ms. */
  waitedMs?: number;
};

/**
 * Why a call got its pinned slot, for the debug view: the user's own slot; a slot nobody had; a move off
 * the user's other slot; a slot whose user had been away past the limit; someone else's slot that was
 * free (overflow); or not a user's reply at all (speech and the popup, or background work).
 */
export type SlotWhy = 'yours' | 'free' | 'moved' | 'lapsed' | 'overflow' | 'aside' | 'background';

/** What a call got from the scheduler: its slot (undefined when not pinning), why, and its wait. */
export type SlotInfo = { slot?: number; why?: SlotWhy; waitedMs: number };

/** A slot held for one model call. Release it exactly once, when the call is over. */
export type Lease = {
  /** Aborts if the caller's signal aborts, or (background only) if a reply preempts this call. */
  signal: AbortSignal;
  isPreempted: () => boolean;
  release: () => void;
  /** With pinned slots: the Ollama slot to send the call to (`options.id_slot`). Undefined otherwise. */
  slot?: number;
  /** For the debug view: the slot, why it was chosen, and how long the call waited. */
  info: SlotInfo;
};

/** Ollama slots (llama.cpp's `id_slot`) for each kind of call; see SchedulerOptions.pin. */
export type SlotPin = { reply: number; background: number };

/** Why a pin can't be used with this many slots, or undefined if it can. */
export function slotPinProblem(pin: SlotPin, slots: number): string | undefined {
  const ok = (n: number) => Number.isInteger(n) && n >= 0;
  if (!ok(pin.reply) || !ok(pin.background)) return 'Pinned Ollama slots must be whole numbers, 0 or more.';
  if (pin.reply === pin.background) return 'The reply and background slots must be different Ollama slots.';
  if (slots !== 2) return `Pinning Ollama slots needs exactly 2 hearth slots (HEARTH_OLLAMA_SLOTS), not ${slots}.`;
  return undefined;
}

/** How long a user keeps their slot after their last reply, unless SchedulerOptions.slotIdleMs says otherwise. */
export const SLOT_IDLE_MS = 10 * 60 * 1000;

/** For startup logs: "2 Ollama slots", or "2 Ollama slots, pinned: replies 0, background 1, a user's for 10 min". */
export function describeSlots(slots: number, pin: SlotPin | undefined, slotIdleMs = SLOT_IDLE_MS): string {
  const count = `${slots} Ollama slot${slots === 1 ? '' : 's'}`;
  if (!pin) return count;
  return `${count}, pinned: replies ${pin.reply}, background ${pin.background}, a user's for ${Math.round(slotIdleMs / 60_000)} min`;
}

export type SchedulerOptions = {
  /**
   * Requests hearth runs at once. Without `pin`, must equal Ollama's OLLAMA_NUM_PARALLEL, or chat-first
   * breaks. With `pin` it must be 2, and Ollama needs at least max(reply, background) + 1 slots.
   */
  slots?: number;
  /**
   * Pins calls to Ollama slots, so a conversation keeps the slot that holds its cache: replies on
   * `reply`, overflowing to `background` (preempting the call there) when another reply holds it;
   * background calls only on `background`. Needs an Ollama that forwards `id_slot` to llama-server.
   */
  pin?: SlotPin;
  /**
   * Pinned: how long a slot stays its user's after their last reply there (default SLOT_IDLE_MS). Past
   * it the reply slot is free for whoever is on the background slot, which then goes back to
   * background work.
   */
  slotIdleMs?: number;
  backgroundMaxWaitMs?: number;
  now?: () => number;
  /** For metrics: a call got a slot after waiting, a background call was preempted, one went overdue. */
  onStart?: (kind: 'reply' | 'background', waitedMs: number) => void;
  onPreempt?: () => void;
  onOverdue?: () => void;
};

/**
 * Ollama runs a fixed number of requests at once (its slots), so chat replies and background jobs
 * (memory extraction, summaries, titles, image descriptions) share them, and chat goes first:
 *
 * - A reply takes a free slot. If none is free, it preempts a running background call (which fails
 *   with PreemptedError and is retried later); if every slot holds a reply, it waits, and
 *   `onQueued` tells the client. Waiting replies take turns between users: a user with no reply
 *   running goes before one who already has one.
 * - A background call only takes a slot when no reply is waiting for one. Once it has waited
 *   BACKGROUND_MAX_WAIT_MS it goes next and can't be preempted, so memories still get written on a
 *   busy day.
 *
 * Holding calls back here, not in Ollama's own queue, is what lets a reply overtake background work.
 * The same scheduler runs in-process (one hearth process, the default) and inside the gateway.
 *
 * Pinned (`pin`), each of the two slots is a real Ollama slot, and every call is sent to the one it
 * holds. Ollama otherwise picks a slot per request and can move a conversation to the other one; on
 * models that can't reuse part of another slot's cache (Gemma 4's sliding-window attention) that
 * re-reads the whole prompt. Replies take the reply slot and overflow to the background slot, so two
 * people can still be answered at once; background calls keep to the background slot, one at a time.
 *
 * A slot also stays its user's while they keep chatting (their last reply there within `slotIdleMs`),
 * so two people talking at once each keep a slot instead of swapping and re-reading: a reply goes to
 * the reply slot if it's unclaimed, its own or idle past `slotIdleMs`; else to its user's own slot,
 * waiting out a preempted background call there rather than taking someone else's; else to any free
 * slot. Speech, the popup and background calls never claim one.
 */
export function createModelScheduler(opts: SchedulerOptions = {}) {
  return new ModelScheduler(opts);
}

export class ModelScheduler {
  readonly slots: number;
  readonly pin: SlotPin | undefined;
  #maxWait: number;
  #now: () => number;
  #running = new Set<Job>();
  #waiting: Job[] = [];
  // When each user's reply last got a slot (a counter, not a clock), so ties go to whoever waited
  // longest for a turn.
  #lastServed = new Map<number | undefined, number>();
  #served = 0;
  // Pinned: whose slot each one is, and when that user's last reply there ended (a running one counts as
  // now). At most one slot per user; a claim older than #slotIdleMs is free to take.
  #claims = new Map<number, { userId: number; lastUsed: number }>();
  // Pinned: when each slot last finished a user's reply, whoever's it was.
  #lastReply = new Map<number, number>();
  #slotIdleMs: number;
  #hooks: Pick<SchedulerOptions, 'onStart' | 'onPreempt' | 'onOverdue'>;

  constructor(opts: SchedulerOptions = {}) {
    this.#hooks = opts;
    this.slots = Math.max(1, Math.floor(opts.slots ?? 1));
    if (opts.pin) {
      const problem = slotPinProblem(opts.pin, this.slots);
      if (problem) throw new Error(problem);
    }
    this.pin = opts.pin;
    this.#slotIdleMs = opts.slotIdleMs ?? SLOT_IDLE_MS;
    this.#maxWait = opts.backgroundMaxWaitMs ?? BACKGROUND_MAX_WAIT_MS;
    this.#now = opts.now ?? Date.now;
  }

  /** True while a reply is generating or waiting for a slot. Background sweeps hold off meanwhile. */
  replyActive = (): boolean => [...this.#running, ...this.#waiting].some((j) => j.kind === 'reply');

  /** What the slots are doing right now (for tests now, metrics later). */
  stats() {
    const running = [...this.#running];
    return {
      slots: this.slots,
      runningReplies: running.filter((j) => j.kind === 'reply').length,
      runningBackground: running.filter((j) => j.kind === 'background').length,
      waitingReplies: this.#repliesWaiting().length,
      waitingBackground: this.#waiting.filter((j) => j.kind === 'background').length,
    };
  }

  /**
   * Waits for a slot and holds it until `release()`. The primitive under chat() and background(),
   * and what the gateway uses to proxy raw Ollama requests.
   */
  async lease(
    kind: 'reply' | 'background',
    opts: {
      userId?: number;
      signal?: AbortSignal;
      onQueued?: (position: number) => void;
      /** Pinned: a reply that takes the background slot when it can (speech, on another model). */
      backgroundSlotFirst?: boolean;
    } = {},
  ): Promise<Lease> {
    const controller = new AbortController();
    let preempted = false;
    opts.signal?.addEventListener('abort', () => controller.abort(opts.signal!.reason), { once: true });
    if (opts.signal?.aborted) controller.abort(opts.signal.reason);
    // Preemptible from the moment it holds a slot, before the caller resumes.
    const preempt =
      kind === 'background'
        ? () => {
            preempted = true;
            controller.abort(new PreemptedError());
          }
        : undefined;
    const job = await this.#acquire(
      { kind, userId: opts.userId, queuedAt: this.#now(), preempt, backgroundSlotFirst: opts.backgroundSlotFirst },
      controller.signal,
      opts.onQueued,
    );
    let released = false;
    return {
      signal: controller.signal,
      slot: job.slot,
      info: { slot: job.slot, why: job.why, waitedMs: job.waitedMs ?? 0 },
      isPreempted: () => preempted,
      release: () => {
        if (released) return;
        released = true;
        this.#release(job);
      },
    };
  }

  chat(fn: ChatFn): ChatFn {
    const scheduler = this;
    return async function* (messages, signal, callOpts) {
      const lease = await scheduler.lease('reply', { userId: callOpts?.userId, signal, onQueued: callOpts?.onQueued });
      callOpts?.onSlot?.(lease.info);
      try {
        yield* fn(messages, signal, lease.slot === undefined ? callOpts : { ...callOpts, slot: lease.slot });
      } finally {
        lease.release();
      }
    };
  }

  /**
   * Speech (reading aloud): a reply's priority, since someone pressed play and is waiting, and the slot
   * held until the last byte of audio is through, not just until it starts.
   */
  speech(fn: SpeakFn): SpeakFn {
    return async (text, voice, callOpts = {}) => {
      // Speech runs on its own model, so it leaves the reply slot (and the chat's cache) to chat.
      const lease = await this.lease('reply', { userId: callOpts.userId, signal: callOpts.signal, backgroundSlotFirst: true });
      try {
        return releaseWhenDone(await fn(text, voice, { ...callOpts, signal: lease.signal }), lease.release);
      } catch (err) {
        lease.release();
        throw err;
      }
    };
  }

  /**
   * A JSON call someone is waiting on, on a model of its own (the translation popup): a reply's priority,
   * like speech, so it never waits behind background work or gets preempted, and with pinned slots the
   * background slot first, so the chat keeps the reply slot.
   */
  replyJson(fn: JsonFn): JsonFn {
    return async (messages, schema, signal, callOpts) => {
      const lease = await this.lease('reply', { signal, backgroundSlotFirst: true });
      try {
        return await fn(messages, schema, lease.signal, lease.slot === undefined ? callOpts : { ...callOpts, slot: lease.slot });
      } finally {
        lease.release();
      }
    };
  }

  background(fn: JsonFn): JsonFn {
    return async (messages, schema, signal, callOpts) => {
      const lease = await this.lease('background', { signal });
      try {
        if (lease.isPreempted()) throw new PreemptedError(); // preempted before it even started
        return await fn(messages, schema, lease.signal, lease.slot === undefined ? callOpts : { ...callOpts, slot: lease.slot });
      } catch (err) {
        if (lease.isPreempted()) throw new PreemptedError();
        throw err;
      } finally {
        lease.release();
      }
    };
  }

  #runningReplies(userId?: number) {
    return [...this.#running].filter((j) => j.kind === 'reply' && j.userId === userId).length;
  }

  #byTurn = (a: Job, b: Job) =>
    this.#runningReplies(a.userId) - this.#runningReplies(b.userId) ||
    (this.#lastServed.get(a.userId) ?? -1) - (this.#lastServed.get(b.userId) ?? -1) ||
    a.queuedAt - b.queuedAt;

  #repliesWaiting() {
    return this.#waiting.filter((j) => j.kind === 'reply');
  }

  #freeing() {
    return [...this.#running].filter((j) => j.freeing).length;
  }

  // Gives free slots out, then makes room for any replies still waiting.
  #pump() {
    this.#markOverdue();
    for (let next = this.#nextStartable(); next; next = this.#nextStartable()) this.#start(next.job, next.slot);
    this.#preemptForWaitingReplies();
  }

  // The first call in turn order that can start now, and its pinned slot (undefined when not pinning).
  #nextStartable(): { job: Job; slot: number | undefined } | undefined {
    for (const job of this.#inTurn()) {
      const slot = this.#slotFor(job);
      if (slot !== null) return { job, slot };
    }
    return undefined;
  }

  // Where a call could start now: undefined for any slot (not pinning), a pinned slot, or null for none.
  #slotFor(job: Job): number | undefined | null {
    if (!this.pin) return this.#running.size < this.slots ? undefined : null;
    const { reply, background } = this.pin;
    const taken = new Set([...this.#running].map((j) => j.slot));
    const free = (slot: number) => !taken.has(slot);
    if (job.kind === 'background' || job.backgroundSlotFirst || job.userId === undefined) {
      const order = job.kind === 'background' ? [background] : job.backgroundSlotFirst ? [background, reply] : [reply, background];
      return order.find(free) ?? null;
    }
    // A user's reply: the slots that are theirs to take, best first, then the rest.
    const user = job.userId;
    const open = (slot: number) => {
      const claim = this.#claims.get(slot);
      return !claim || claim.userId === user || this.#lapsed(slot, claim);
    };
    const own = [reply, background].find((slot) => this.#claims.get(slot)?.userId === user && !this.#lapsed(slot, this.#claims.get(slot)!));
    let preferred: number[];
    if (own === reply) preferred = [reply, ...[background].filter(open)];
    // On the background slot: back to the reply slot only once it's theirs to take and has had no reply
    // for #slotIdleMs, so a user doesn't hop back and re-read the moment it frees.
    else if (own === background) preferred = open(reply) && this.#idle(reply) ? [reply, background] : [background, ...[reply].filter(open)];
    else preferred = [reply, background].filter(open);
    const first = preferred.find(free);
    if (first !== undefined) return first;
    // Its best slot is only held by background work, which is being preempted for it: wait for that
    // rather than take a slot that's someone else's.
    if (preferred.length > 0 && this.#heldByBackground(preferred[0]!)) return null;
    return [reply, background].find(free) ?? null;
  }

  // A claim whose user hasn't had a reply there for #slotIdleMs (a running reply keeps it fresh).
  #lapsed(slot: number, claim: { userId: number; lastUsed: number }) {
    const running = [...this.#running].some((j) => j.slot === slot && j.kind === 'reply' && j.userId === claim.userId);
    return !running && this.#now() - claim.lastUsed > this.#slotIdleMs;
  }

  // No user's reply running on it, and none there for #slotIdleMs.
  #idle(slot: number) {
    const running = [...this.#running].some((j) => j.slot === slot && this.#isUserReply(j));
    return !running && this.#now() - (this.#lastReply.get(slot) ?? Number.NEGATIVE_INFINITY) > this.#slotIdleMs;
  }

  // A chat reply for someone, as opposed to background work or speech and the popup (other models).
  #isUserReply(job: Job) {
    return job.kind === 'reply' && !job.backgroundSlotFirst && job.userId !== undefined;
  }

  #heldByBackground(slot: number) {
    return [...this.#running].some((j) => j.slot === slot && j.kind === 'background' && !j.protected);
  }

  #markOverdue() {
    for (const job of this.#waiting) {
      if (job.kind === 'background' && !job.protected && this.#now() - job.queuedAt >= this.#maxWait) {
        job.protected = true;
        this.#hooks.onOverdue?.();
      }
    }
  }

  // Overdue background calls first, then replies (the user with the fewest replies running, then the
  // one served least recently, then the longest waiting), then background calls in order. Not pinning,
  // any call fits any free slot, so only the first is ever started; pinned, a later call can start
  // when the slot the earlier one needs is busy.
  #inTurn(): Job[] {
    const overdue = this.#waiting.filter((j) => j.protected);
    const background = this.#waiting.filter((j) => j.kind === 'background' && !j.protected);
    return [...overdue, ...this.#repliesWaiting().sort(this.#byTurn), ...background];
  }

  #start(job: Job, slot: number | undefined) {
    this.#waiting.splice(this.#waiting.indexOf(job), 1);
    job.slot = slot;
    job.waitedMs = this.#now() - job.queuedAt;
    if (slot !== undefined) job.why = this.#why(job, slot);
    this.#claim(job);
    this.#running.add(job);
    if (job.kind === 'reply') this.#lastServed.set(job.userId, ++this.#served);
    this.#hooks.onStart?.(job.kind, this.#now() - job.queuedAt);
    job.start();
  }

  // One preempted background call per waiting reply, beyond those already freeing a slot.
  #preemptForWaitingReplies() {
    const preemptible = [...this.#running].filter((j) => j.kind === 'background' && !j.protected && j.preempt);
    for (const job of preemptible.slice(0, Math.max(0, this.#repliesWaiting().length - this.#freeing()))) {
      const preempt = job.preempt!;
      job.preempt = undefined; // once is enough; its slot frees when the call unwinds
      job.freeing = true;
      this.#hooks.onPreempt?.();
      preempt();
    }
  }

  // Why a call is starting on `slot`, read before #claim changes the claims.
  #why(job: Job, slot: number): SlotWhy {
    if (job.kind === 'background') return 'background';
    if (!this.#isUserReply(job)) return 'aside';
    const claim = this.#claims.get(slot);
    if (claim && !this.#lapsed(slot, claim)) return claim.userId === job.userId ? 'yours' : 'overflow';
    if (claim && claim.userId !== job.userId) return 'lapsed';
    const hadOther = [...this.#claims].some(([other, c]) => other !== slot && c.userId === job.userId && !this.#lapsed(other, c));
    return hadOther ? 'moved' : 'free';
  }

  // A user's reply on a slot that's theirs to take (unclaimed, theirs, or lapsed) makes it theirs, and
  // their only one. On someone else's live slot it's an overflow: the claim stays put.
  #claim(job: Job) {
    if (job.slot === undefined || !this.#isUserReply(job)) return;
    const slot = job.slot;
    const claim = this.#claims.get(slot);
    if (claim && claim.userId !== job.userId && !this.#lapsed(slot, claim)) return;
    for (const [other, c] of this.#claims) if (c.userId === job.userId && other !== slot) this.#claims.delete(other);
    this.#claims.set(slot, { userId: job.userId!, lastUsed: this.#now() });
  }

  #release(job: Job) {
    this.#running.delete(job);
    if (job.slot !== undefined && this.#isUserReply(job)) {
      this.#lastReply.set(job.slot, this.#now());
      const claim = this.#claims.get(job.slot);
      if (claim && claim.userId === job.userId) claim.lastUsed = this.#now();
    }
    this.#pump();
  }

  // Waits for a slot; rejects if `signal` aborts first (the user pressed Stop while queued).
  #acquire(job: Omit<Job, 'start'>, signal: AbortSignal | undefined, onQueued?: (position: number) => void) {
    return new Promise<Job>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
      const entry: Job = { ...job, start: () => resolve(entry) };
      const onAbort = () => {
        const at = this.#waiting.indexOf(entry);
        if (at === -1) return;
        this.#waiting.splice(at, 1);
        reject(signal!.reason ?? new Error('aborted'));
        this.#pump();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#waiting.push(entry);
      this.#pump();
      if (!this.#waiting.includes(entry)) {
        signal?.removeEventListener('abort', onAbort);
        return;
      }
      // Queued only if no preempted background call is about to hand this reply its slot.
      const position = this.#repliesWaiting().sort(this.#byTurn).indexOf(entry) + 1;
      if (entry.kind === 'reply' && position > this.#freeing()) onQueued?.(position - this.#freeing());
    });
  }
}

/**
 * `body` passed on unchanged, with `release` called once it ends, fails or is cancelled (the client
 * went away): a model call whose answer streams as bytes holds its slot for exactly as long as they flow.
 */
export function releaseWhenDone(body: ReadableStream<Uint8Array>, release: () => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          release();
          controller.close();
        } else controller.enqueue(value);
      } catch (err) {
        release();
        controller.error(err);
      }
    },
    cancel(reason) {
      release();
      return reader.cancel(reason);
    },
  });
}
