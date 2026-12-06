// Pinned Ollama slots (HEARTH_OLLAMA_PIN_SLOTS): which slot each call holds in the scheduler, and that
// the slot reaches Ollama as options.id_slot, both in-process and through the gateway.
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createModelScheduler, describeSlots, PreemptedError, slotPinProblem, type Lease } from './busy.ts';
import { pinSlots, slotIdleMs } from './config.ts';
import { createGateway, withSlot } from './gateway.ts';
import { ollamaChat, ollamaJson, type ChatOptions, type JsonFn } from './ollama.ts';

const PIN = { reply: 0, background: 1 };
const pinned = (extra: Parameters<typeof createModelScheduler>[0] = {}) => createModelScheduler({ slots: 2, pin: PIN, ...extra });

async function until(ready: () => boolean) {
  for (let i = 0; i < 200 && !ready(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(ready()).toBe(true);
}

/** A background call that runs until aborted, recording the slot it was given. */
const hanging = (slots: (number | undefined)[]): JsonFn => (_m, _s, signal, opts) => {
  slots.push(opts?.slot);
  return new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(new Error('aborted by fetch'))));
};

/** A reply held open until `open()`, recording the options it was called with. */
function heldReply(model: ReturnType<typeof createModelScheduler>, userId: number) {
  let open!: () => void;
  const held = new Promise<void>((r) => (open = r));
  const seen: { opts?: ChatOptions } = {};
  const chat = model.chat(async function* (_messages, _signal, opts) {
    seen.opts = opts;
    await held;
    yield 'x';
  });
  const done = (async () => {
    for await (const _ of chat([], new AbortController().signal, { userId })) void _;
  })();
  return { seen, done, open, started: () => seen.opts !== undefined };
}

describe('pinned slots in the scheduler', () => {
  it('runs a reply on the reply slot beside background work on the background slot', async () => {
    const model = pinned();
    const bg: (number | undefined)[] = [];
    let preempted = false;
    void model.background(hanging(bg))([], null).catch((e) => (preempted = e instanceof PreemptedError));
    await until(() => bg.length === 1);
    const reply = heldReply(model, 1);
    await until(reply.started);
    expect(bg).toEqual([1]);
    expect(reply.seen.opts?.slot).toBe(0);
    expect(preempted).toBe(false);
    reply.open();
    await reply.done;
  });

  it('sends a second reply to the background slot, preempting the call there', async () => {
    const model = pinned();
    const bg: (number | undefined)[] = [];
    let preempted = false;
    void model.background(hanging(bg))([], null).catch((e) => (preempted = e instanceof PreemptedError));
    const first = heldReply(model, 1);
    await until(first.started);
    const second = heldReply(model, 2);
    await until(second.started);
    expect(preempted).toBe(true);
    expect([first.seen.opts?.slot, second.seen.opts?.slot]).toEqual([0, 1]);
    first.open();
    second.open();
    await Promise.all([first.done, second.done]);
  });

  it('runs background calls one at a time on their slot, even with the reply slot free', async () => {
    const model = pinned();
    const first = await model.lease('background');
    let second: Lease | undefined;
    void model.lease('background').then((l) => (second = l));
    await new Promise((r) => setTimeout(r, 20));
    expect(first.slot).toBe(1);
    expect(second).toBeUndefined();
    expect(model.stats()).toMatchObject({ runningBackground: 1, waitingBackground: 1 });
    first.release();
    await until(() => second !== undefined);
    expect(second!.slot).toBe(1);
    second!.release();
  });

  it('gives speech the background slot first, so the chat reply after it keeps the reply slot', async () => {
    const model = pinned();
    const speech = await model.lease('reply', { userId: 1, backgroundSlotFirst: true });
    expect(speech.slot).toBe(1);
    const reply = heldReply(model, 1);
    await until(reply.started);
    expect(reply.seen.opts?.slot).toBe(0);
    reply.open();
    await reply.done;
    speech.release();
  });

  it('lets an overdue background call have its slot before a reply that would overflow there', async () => {
    let now = 0;
    const model = pinned({ backgroundMaxWaitMs: 1000, now: () => now });
    const first = await model.lease('reply', { userId: 1 });
    const second = await model.lease('reply', { userId: 2 });
    expect([first.slot, second.slot]).toEqual([0, 1]);
    let background: Lease | undefined;
    void model.lease('background').then((l) => (background = l));
    now = 2000; // past the background call's wait
    let third: Lease | undefined;
    void model.lease('reply', { userId: 3 }).then((l) => (third = l));
    second.release();
    await until(() => background !== undefined);
    expect(background!.slot).toBe(1);
    expect(third).toBeUndefined();
    first.release();
    await until(() => third !== undefined);
    expect(third!.slot).toBe(0);
    background!.release();
    third!.release();
  });

  it('leaves calls unpinned without a pin', async () => {
    const model = createModelScheduler({ slots: 2 });
    const reply = heldReply(model, 1);
    await until(reply.started);
    expect(reply.seen.opts).toEqual({ userId: 1 });
    const lease = await model.lease('background');
    expect(lease.slot).toBeUndefined();
    lease.release();
    reply.open();
    await reply.done;
  });

  it('refuses a pin it cannot serve', () => {
    expect(slotPinProblem(PIN, 2)).toBeUndefined();
    expect(() => createModelScheduler({ slots: 3, pin: PIN })).toThrow(/exactly 2/);
    expect(() => createModelScheduler({ slots: 2, pin: { reply: 1, background: 1 } })).toThrow(/different/);
    expect(() => createModelScheduler({ slots: 2, pin: { reply: Number.NaN, background: 1 } })).toThrow(/whole numbers/);
    expect(describeSlots(2, PIN)).toBe("2 Ollama slots, pinned: replies 0, background 1, a user's for 10 min");
    expect(describeSlots(2, PIN, 5 * 60_000)).toMatch(/for 5 min$/);
    expect(describeSlots(1, undefined)).toBe('1 Ollama slot');
  });
});

describe('HEARTH_OLLAMA_PIN_SLOTS', () => {
  it('reads "reply,background", and leaves anything malformed for the scheduler to refuse', () => {
    expect(pinSlots('')).toBeUndefined();
    expect(pinSlots(' 0, 1 ')).toEqual({ reply: 0, background: 1 });
    const bad = pinSlots('a,1')!;
    expect(Number.isNaN(bad.reply)).toBe(true);
    expect(Number.isNaN(pinSlots('0')!.background)).toBe(true);
  });

  it('HEARTH_OLLAMA_SLOT_IDLE_MINUTES reads minutes, 10 when empty or not a number', () => {
    expect(slotIdleMs('')).toBe(600_000);
    expect(slotIdleMs('2.5')).toBe(150_000);
    expect(slotIdleMs('0')).toBe(0);
    expect(slotIdleMs('soon')).toBe(600_000);
    expect(slotIdleMs('-1')).toBe(600_000);
  });
});

describe('the slot reaching Ollama', () => {
  afterEach(() => vi.restoreAllMocks());

  /** Records every body sent to Ollama, answering a chat stream or a JSON reply. */
  function recordFetch() {
    const bodies: { options?: Record<string, unknown> }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      if (body.stream === false) return Response.json({ message: { content: '"ok"' }, done: true });
      return new Response(`${JSON.stringify({ message: { content: 'hi' } })}\n${JSON.stringify({ done: true })}\n`);
    });
    return bodies;
  }

  it('in-process: a reply and a background call carry their slots as options.id_slot', async () => {
    const bodies = recordFetch();
    const model = pinned();
    const chat = model.chat(ollamaChat('http://ollama.test', 'm', 4096));
    for await (const _ of chat([{ role: 'user', content: 'hi' }], new AbortController().signal, { userId: 1 })) void _;
    await model.background(ollamaJson('http://ollama.test', 'm', 4096))([{ role: 'user', content: 'x' }], { type: 'string' });
    expect(bodies.map((b) => b.options)).toEqual([
      { num_ctx: 4096, id_slot: 0 },
      { num_ctx: 4096, temperature: 0.2, num_predict: 2048, id_slot: 1 },
    ]);
  });

  it('unpinned, the bodies have no id_slot', async () => {
    const bodies = recordFetch();
    const model = createModelScheduler({ slots: 2 });
    const chat = model.chat(ollamaChat('http://ollama.test', 'm', 4096));
    for await (const _ of chat([{ role: 'user', content: 'hi' }], new AbortController().signal)) void _;
    await model.background(ollamaJson('http://ollama.test', 'm', 4096))([], null);
    expect(bodies.map((b) => b.options && 'id_slot' in b.options)).toEqual([false, false]);
  });

  it('through the gateway: the slot it leased is written into the body, replacing a sent one', async () => {
    const seen: { path: string; body: { options?: Record<string, unknown>; input?: string } }[] = [];
    const ollama = new Hono();
    ollama.post('/api/chat', async (c) => {
      const body = await c.req.json();
      seen.push({ path: '/api/chat', body });
      return body.stream === false ? c.json({ message: { content: 'ok' }, done: true }) : c.text(`${JSON.stringify({ done: true })}\n`);
    });
    ollama.post('/v1/audio/speech', async (c) => {
      seen.push({ path: '/v1/audio/speech', body: await c.req.json() });
      return c.body(new Uint8Array([1]), 200, { 'Content-Type': 'audio/wav' });
    });
    const gateway = createGateway({
      upstream: 'http://ollama.test',
      token: 't',
      scheduler: pinned(),
      fetch: ((url: string, init?: RequestInit) => ollama.request(url, init)) as typeof fetch,
    });
    const send = (path: string, priority: string, body: object) =>
      gateway.request(path, {
        method: 'POST',
        headers: { Authorization: 'Bearer t', 'X-Hearth-Priority': priority, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    await (await send('/api/chat', 'reply', { model: 'm', messages: [], options: { num_ctx: 8192, id_slot: 7 } })).text();
    await (await send('/api/chat', 'background', { model: 'm', stream: false, messages: [] })).text();
    await (await send('/v1/audio/speech', 'reply', { model: 's', input: 'bonjour' })).arrayBuffer();
    expect(seen).toEqual([
      { path: '/api/chat', body: { model: 'm', messages: [], options: { num_ctx: 8192, id_slot: 0 } } },
      { path: '/api/chat', body: { model: 'm', stream: false, messages: [], options: { id_slot: 1 } } },
      { path: '/v1/audio/speech', body: { model: 's', input: 'bonjour' } },
    ]);
  });

  it('withSlot leaves a body byte for byte when there is no slot', () => {
    const body = '{"model":"m",  "messages":[]}';
    expect(withSlot(body, undefined)).toBe(body);
    expect(JSON.parse(withSlot(body, 0))).toEqual({ model: 'm', messages: [], options: { id_slot: 0 } });
  });
});

describe('the translation popup (a reply on a model of its own)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('takes the background slot first, and the reply slot rather than wait behind background work', async () => {
    const model = pinned();
    const seen: (number | undefined)[] = [];
    const lookup = model.replyJson(async (_m, _s, _signal, opts) => (seen.push(opts?.slot), 'mot'));
    await lookup([], null);
    expect(seen).toEqual([1]);

    const bg: (number | undefined)[] = [];
    let preempted = false;
    void model.background(hanging(bg))([], null).catch((e) => (preempted = e instanceof PreemptedError));
    await until(() => bg.length === 1);
    await lookup([], null);
    expect(seen).toEqual([1, 0]);
    expect(preempted).toBe(false);
  });

  it('is sent to the gateway as a reply that asks for the background slot first', async () => {
    const sent: Record<string, string>[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      sent.push(init?.headers as Record<string, string>);
      return Response.json({ message: { content: '"ok"' }, done: true });
    });
    const gateway = { url: 'http://gateway.test', token: 't' };
    await ollamaJson(gateway, 'w', 4096, 'aside')([], null);
    await ollamaJson(gateway, 'w', 4096)([], null);
    expect(sent.map((h) => [h['X-Hearth-Priority'], h['X-Hearth-Slot-First']])).toEqual([
      ['reply', 'background'],
      ['background', undefined],
    ]);
  });

  it('the gateway honours X-Hearth-Slot-First, and refuses a value it does not know', async () => {
    const seen: { options?: Record<string, unknown> }[] = [];
    const ollama = new Hono();
    ollama.post('/api/chat', async (c) => (seen.push(await c.req.json()), c.json({ message: { content: 'ok' }, done: true })));
    const gateway = createGateway({
      upstream: 'http://ollama.test',
      token: 't',
      scheduler: pinned(),
      fetch: ((url: string, init?: RequestInit) => ollama.request(url, init)) as typeof fetch,
    });
    const send = (slotFirst?: string) =>
      gateway.request('/api/chat', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer t',
          'X-Hearth-Priority': 'reply',
          'Content-Type': 'application/json',
          ...(slotFirst ? { 'X-Hearth-Slot-First': slotFirst } : {}),
        },
        body: JSON.stringify({ model: 'w', stream: false, messages: [] }),
      });
    expect((await send('background')).status).toBe(200);
    expect((await send()).status).toBe(200);
    expect((await send('reply')).status).toBe(400);
    expect(seen.map((b) => b.options?.id_slot)).toEqual([1, 0]);
  });
});

describe('pinned slots stay with their users', () => {
  /** A user's reply lease, released by hand. */
  const reply = (model: ReturnType<typeof createModelScheduler>, userId: number) => model.lease('reply', { userId });

  it("keeps two people chatting on their own slots instead of swapping when one's slot frees", async () => {
    const model = pinned();
    const a = await reply(model, 1);
    const b = await reply(model, 2); // A holds the reply slot, so B overflows
    expect([a.slot, b.slot]).toEqual([0, 1]);
    a.release();
    b.release();
    // B again, with the reply slot free and A between messages: B stays on its own slot.
    const b2 = await reply(model, 2);
    expect(b2.slot).toBe(1);
    const a2 = await reply(model, 1);
    expect(a2.slot).toBe(0);
    a2.release();
    b2.release();
  });

  it("waits out background work on a user's own slot rather than take the other user's", async () => {
    const model = pinned();
    (await reply(model, 1)).release(); // A's slot: 0
    const a = await reply(model, 1);
    (await reply(model, 2)).release(); // B overflowed: B's slot is 1
    a.release();
    const bg: (number | undefined)[] = [];
    let preempted = false;
    void model.background(hanging(bg))([], null).catch((e) => (preempted = e instanceof PreemptedError));
    await until(() => bg.length === 1);
    const b = await reply(model, 2);
    expect(preempted).toBe(true);
    expect(b.slot).toBe(1);
    b.release();
  });

  it('moves the user on the background slot to the reply slot once it has been idle past the limit', async () => {
    let now = 0;
    const model = pinned({ slotIdleMs: 60_000, now: () => now });
    const a = await reply(model, 1);
    const b = await reply(model, 2);
    expect([a.slot, b.slot]).toEqual([0, 1]);
    a.release();
    b.release();
    now = 30_000; // within the limit: B keeps its slot
    const b2 = await reply(model, 2);
    expect(b2.slot).toBe(1);
    b2.release();
    now = 100_000; // A gone past the limit: B moves to the reply slot, and A gets the other one back
    const b3 = await reply(model, 2);
    expect(b3.slot).toBe(0);
    b3.release();
    const a2 = await reply(model, 1);
    expect(a2.slot).toBe(1);
    a2.release();
  });

  it("doesn't hop back to the reply slot the moment it frees, only once it's idle", async () => {
    let now = 0;
    const model = pinned({ slotIdleMs: 60_000, now: () => now });
    const first = await reply(model, 1);
    const second = await reply(model, 1); // the same user twice at once: the second runs on slot 1
    expect([first.slot, second.slot]).toEqual([0, 1]);
    first.release();
    second.release(); // the user's latest reply, and their slot, is now slot 1
    now = 10_000;
    const next = await reply(model, 1);
    expect(next.slot).toBe(1);
    next.release();
    now = 80_000; // slot 0 idle past the limit
    const later = await reply(model, 1);
    expect(later.slot).toBe(0);
    later.release();
  });

  it('never gives a slot to speech, the popup or background work', async () => {
    let now = 0;
    const model = pinned({ slotIdleMs: 60_000, now: () => now });
    (await reply(model, 1)).release(); // user 1's slot: 0
    (await model.lease('reply', { userId: 1, backgroundSlotFirst: true })).release(); // speech on slot 1
    (await model.lease('background')).release();
    now = 10_000;
    const b = await reply(model, 2); // slot 1 is still nobody's: the new user gets it
    expect(b.slot).toBe(1);
    b.release();
  });
});

describe('slot info for the debug view', () => {
  afterEach(() => vi.restoreAllMocks());
  const reply = (model: ReturnType<typeof createModelScheduler>, userId: number) => model.lease('reply', { userId });

  it('says why each call got its slot, and how long it waited', async () => {
    let now = 0;
    const model = pinned({ slotIdleMs: 60_000, now: () => now });
    const a = await reply(model, 1);
    expect(a.info).toEqual({ slot: 0, why: 'free', waitedMs: 0 });
    const b = await reply(model, 2);
    expect(b.info.why).toBe('free'); // slot 1 was nobody's
    a.release();
    b.release();
    const a2 = await reply(model, 1);
    expect(a2.info.why).toBe('yours');
    const b2 = await reply(model, 2);
    expect(b2.info).toMatchObject({ slot: 1, why: 'yours' });
    b2.release();
    // A third person while A holds slot 0: B's slot is free, but it's B's, so this is an overflow.
    const c = await reply(model, 3);
    expect(c.info).toMatchObject({ slot: 1, why: 'overflow' });
    a2.release();
    c.release();
    now = 100_000; // everyone away past the limit
    const b3 = await reply(model, 2);
    expect(b3.info).toMatchObject({ slot: 0, why: 'lapsed' }); // A's old slot, A long gone
    b3.release();
    const speech = await model.lease('reply', { userId: 2, backgroundSlotFirst: true });
    expect(speech.info.why).toBe('aside');
    speech.release();
    const bg = await model.lease('background');
    expect(bg.info.why).toBe('background');
    bg.release();
  });

  it('says "moved" when a user goes from their other slot to the idle reply slot, and counts a wait', async () => {
    let now = 0;
    const model = pinned({ slotIdleMs: 60_000, now: () => now });
    const first = await reply(model, 1);
    const second = await reply(model, 1);
    first.release();
    second.release(); // user 1's slot is now 1
    now = 50_000;
    const stays = await reply(model, 1); // still chatting on slot 1, while slot 0 idles
    expect(stays.info).toMatchObject({ slot: 1, why: 'yours' });
    stays.release();
    now = 100_000; // slot 0 idle past the limit, the user's own slot used 50 s ago
    const moved = await reply(model, 1);
    expect(moved.info).toMatchObject({ slot: 0, why: 'moved' });
    const other = await reply(model, 2);
    let third: Lease | undefined;
    void reply(model, 3).then((l) => (third = l));
    now = 103_000;
    other.release();
    await until(() => third !== undefined);
    expect(third!.info.waitedMs).toBe(3000);
    moved.release();
    third!.release();
  });

  it('reaches a chat reply: from the scheduler in-process, Ollama timings from the last line', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(
        `${JSON.stringify({ message: { content: 'hi' } })}\n` +
          `${JSON.stringify({ done: true, prompt_eval_count: 900, prompt_eval_duration: 1_400_000_000, eval_count: 20, eval_duration: 800_000_000 })}\n`,
      ),
    );
    const slots: unknown[] = [];
    const stats: unknown[] = [];
    const chat = pinned().chat(ollamaChat('http://ollama.test', 'm', 4096));
    for await (const _ of chat([], new AbortController().signal, { userId: 1, onSlot: (i) => slots.push(i), onStats: (s) => stats.push(s) })) void _;
    expect(slots).toEqual([{ slot: 0, why: 'free', waitedMs: expect.any(Number) }]);
    expect(stats).toEqual([{ promptTokens: 900, promptMs: 1400, outputTokens: 20, outputMs: 800 }]);
  });

  it('reaches a chat reply through the gateway as a stream line the client turns into onSlot', async () => {
    const ollama = new Hono();
    ollama.post('/api/chat', (c) => c.text(`${JSON.stringify({ message: { content: 'hi' } })}\n${JSON.stringify({ done: true })}\n`));
    const gateway = createGateway({
      upstream: 'http://ollama.test',
      token: 't',
      scheduler: pinned(),
      fetch: ((url: string, init?: RequestInit) => ollama.request(url, init)) as typeof fetch,
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(((url: string, init?: RequestInit) =>
      gateway.request(new URL(url).pathname, init)) as typeof fetch);
    const slots: unknown[] = [];
    const out: string[] = [];
    const chat = ollamaChat({ url: 'http://gateway.test', token: 't' }, 'm', 4096);
    for await (const t of chat([], new AbortController().signal, { userId: 4, onSlot: (i) => slots.push(i) })) out.push(t);
    expect(out).toEqual(['hi']);
    expect(slots).toEqual([{ slot: 0, why: 'free', waitedMs: expect.any(Number) }]);
  });
});
