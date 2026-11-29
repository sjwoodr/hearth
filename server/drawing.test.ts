import { describe, expect, it } from 'vitest';
import { fitHistory } from './context.ts';
import {
  DRAWING_INSTRUCTIONS,
  DRAWING_OFF,
  DRAWING_SHOWN,
  drawingFromCall,
  drawingInTurn,
  drawingService,
  getDrawing,
  setDrawing,
  type DrawingConfig,
} from './drawing.ts';
import type { DB } from './db.ts';
import type { ChatMessage } from './ollama.ts';
import type { SessionUser } from './sessions.ts';
import { call, setupApp, signIn, unstamp, type TestApp } from './testing.ts';
import { setRole } from './users.ts';

// A picture's bytes as sd-server sends them: base64 PNG (the signature is enough here).
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString('base64');
const DESCRIPTION = 'A red lighthouse on a rocky coast at sunset, waves breaking below, warm light, oil painting.';

type Request = { url: string; body?: Record<string, unknown> };

/** A stand-in for sd-server: its model list, txt2img (held while `hold` is set), or nothing at all when down. */
function fakeImageServer() {
  const server = {
    requests: [] as Request[],
    models: [{ id: 'sd-cpp-local', object: 'model' }] as unknown[],
    down: false,
    status: 200,
    hold: undefined as Promise<void> | undefined,
    fetcher: (async (input: string | URL | globalThis.Request, init?: RequestInit) => {
      const url = String(input);
      server.requests.push({ url, ...(init?.body ? { body: JSON.parse(String(init.body)) as Record<string, unknown> } : {}) });
      if (server.down) throw new TypeError('fetch failed');
      if (url.endsWith('/v1/models')) return Response.json({ data: server.models });
      if (url.endsWith('/sdapi/v1/txt2img')) {
        await server.hold;
        if (server.status !== 200) return Response.json({ error: 'prompt required' }, { status: server.status });
        return Response.json({ images: [PNG], parameters: {}, info: '' });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch,
    draws: () => server.requests.filter((r) => r.url.endsWith('/txt2img')),
  };
  return server;
}

const CONFIG: DrawingConfig = { url: 'http://drawing.test:1234/', users: 'admins', steps: 8, cfgScale: 1 };
const user = (role: 'user' | 'admin'): SessionUser => ({ id: 1, username: 'u', name: 'u', role });

type Event = { type: string; [k: string]: unknown };
const events = async (res: Response) => (await res.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l) as Event);
const newChat = async (app: TestApp, cookie: string) => ((await (await call(app, cookie, 'POST', '/conversations')).json()) as { id: number }).id;
const say = async (app: TestApp, cookie: string, id: number, content: string) =>
  events(await call(app, cookie, 'POST', `/conversations/${id}/messages`, { content }));
const userId = (db: DB, name: string) => (db.prepare('SELECT id FROM users WHERE username = ?').get(name) as { id: number }).id;
type Stored = { messages: { id: number; role: string; content: string; drawing: unknown }[] };
const messagesOf = async (app: TestApp, cookie: string, id: number) =>
  ((await (await call(app, cookie, 'GET', `/conversations/${id}`)).json()) as Stored).messages;

/** An app with an image server, alice an admin (and bob not, unless the server lets everyone draw). */
async function setup(config: Partial<DrawingConfig> = {}) {
  const server = fakeImageServer();
  const drawing = drawingService({ ...CONFIG, ...config }, server.fetcher)!;
  const ctx = setupApp({ drawing });
  const alice = await signIn(ctx, 'alice');
  setRole(ctx.db, 'alice', 'admin');
  const bob = await signIn(ctx, 'bob');
  return { ...ctx, server, alice, bob };
}

/** A chat in which alice's assistant offered to draw DESCRIPTION; the reply's message id. */
async function offered(ctx: Awaited<ReturnType<typeof setup>>, shape?: string) {
  const id = await newChat(ctx.app, ctx.alice);
  ctx.model.draws = [{ prompt: DESCRIPTION, ...(shape ? { shape } : {}) }];
  ctx.model.reply = ['Here is what I would draw.'];
  await say(ctx.app, ctx.alice, id, 'Can you draw me a lighthouse?');
  const reply = (await messagesOf(ctx.app, ctx.alice, id)).at(-1)!;
  return { id, messageId: reply.id };
}

describe('the draw_picture call', () => {
  it('reads the description and shape, square by default, and ignores other calls and empty ones', () => {
    expect(drawingFromCall({ function: { name: 'draw_picture', arguments: { prompt: ` ${DESCRIPTION} `, shape: 'portrait' } } })).toEqual({
      prompt: DESCRIPTION,
      shape: 'portrait',
    });
    expect(drawingFromCall({ function: { name: 'draw_picture', arguments: { prompt: 'A cat.', shape: 'panorama' } } })).toEqual({ prompt: 'A cat.', shape: 'square' });
    expect(drawingFromCall({ function: { name: 'draw_picture', arguments: { prompt: 'x'.repeat(5000) } } })!.prompt).toHaveLength(2000);
    expect(drawingFromCall({ function: { name: 'draw_picture', arguments: { prompt: '  ' } } })).toBeUndefined();
    expect(drawingFromCall({ function: { name: 'save_notes', arguments: { prompt: 'A cat.' } } })).toBeUndefined();
  });

  it('finds the card a reply already showed, and only one that was shown, after the last user message', () => {
    const draw = (prompt: string) => ({ function: { name: 'draw_picture', arguments: { prompt } } });
    const prompt: ChatMessage[] = [
      { role: 'system', content: 's' },
      { role: 'user', content: 'Draw a fox.' },
      { role: 'assistant', content: '', tool_calls: [draw('An old fox.')] },
      { role: 'tool', tool_name: 'draw_picture', content: DRAWING_SHOWN },
      { role: 'assistant', content: 'Done offering.' },
      { role: 'user', content: 'And a cat, then look it up.' },
      { role: 'assistant', content: '', tool_calls: [draw('A cat.'), { function: { name: 'web_search', arguments: { query: 'cats' } } }] },
      { role: 'tool', tool_name: 'draw_picture', content: DRAWING_SHOWN },
      { role: 'tool', tool_name: 'web_search', content: 'results' },
    ];
    expect(drawingInTurn(prompt)).toEqual({ prompt: 'A cat.', shape: 'square' });
    const off = prompt.map((m) => (m.content === DRAWING_SHOWN ? { ...m, content: DRAWING_OFF } : m));
    expect(drawingInTurn(off)).toBeUndefined();
    expect(drawingInTurn(prompt.slice(0, 6))).toBeUndefined();
  });

  it("drops a tool's answer cut off from its call when history is trimmed", () => {
    const history: ChatMessage[] = [
      { role: 'assistant', content: 'x'.repeat(4000), tool_calls: [{ function: { name: 'draw_picture', arguments: { prompt: 'A fox.' } } }] },
      { role: 'tool', tool_name: 'draw_picture', content: 'The card was shown.' },
      { role: 'assistant', content: 'Here it is.' },
      { role: 'user', content: 'Thanks!' },
    ];
    const kept = fitHistory('system', history, 400);
    expect(kept.map((m) => m.role)).toEqual(['system', 'assistant', 'user']);
  });
});

describe('the image server', () => {
  it('lets admins draw, or everyone when set', () => {
    const server = fakeImageServer();
    const admins = drawingService(CONFIG, server.fetcher)!;
    expect([admins.allowed(user('admin')), admins.allowed(user('user'))]).toEqual([true, false]);
    const everyone = drawingService({ ...CONFIG, users: 'everyone' }, server.fetcher)!;
    expect(everyone.allowed(user('user'))).toBe(true);
    expect(drawingService({ ...CONFIG, url: '' }, server.fetcher)).toBeUndefined();
  });

  it('is available only with a model loaded, asked at most every 30 seconds', async () => {
    const server = fakeImageServer();
    let now = 1_000_000;
    const service = drawingService(CONFIG, server.fetcher, () => now)!;
    expect(await service.available()).toBe(true);
    expect(server.requests.map((r) => r.url)).toEqual(['http://drawing.test:1234/v1/models']);
    server.models = []; // started without a model: it answers but can't draw
    now += 29_000;
    expect(await service.available()).toBe(true); // still the answer from before
    now += 2000;
    expect(await service.available()).toBe(false);
    server.down = true;
    now += 31_000;
    expect(await service.available()).toBe(false);
    expect(server.requests).toHaveLength(3);
  });

  it("sends the description, the size, the model's steps and guidance and the seed, and returns the picture", async () => {
    const server = fakeImageServer();
    const service = drawingService({ ...CONFIG, steps: 20, cfgScale: 4.5 }, server.fetcher)!;
    expect(await service.draw({ prompt: DESCRIPTION, width: 1024, height: 768, seed: 42 })).toBe(PNG);
    expect(server.draws()).toEqual([
      {
        url: 'http://drawing.test:1234/sdapi/v1/txt2img',
        body: { prompt: DESCRIPTION, negative_prompt: '', width: 1024, height: 768, steps: 20, cfg_scale: 4.5, seed: 42, batch_size: 1 },
      },
    ]);
  });

  it('draws one picture at a time, and says when one waits', async () => {
    const server = fakeImageServer();
    const service = drawingService(CONFIG, server.fetcher)!;
    let release!: () => void;
    server.hold = new Promise<void>((r) => (release = r));
    const queued: string[] = [];
    const first = service.draw({ prompt: 'one', width: 8, height: 8, seed: 1 }, { onQueued: () => queued.push('one') });
    const second = service.draw({ prompt: 'two', width: 8, height: 8, seed: 2 }, { onQueued: () => queued.push('two') });
    await new Promise((r) => setTimeout(r, 20));
    expect(server.draws().map((r) => r.body!.prompt)).toEqual(['one']);
    expect(queued).toEqual(['two']);
    release();
    await Promise.all([first, second]);
    expect(server.draws().map((r) => r.body!.prompt)).toEqual(['one', 'two']);
  });

  it('says plainly when the computer is off, and remembers it for the next offer', async () => {
    const server = fakeImageServer();
    const service = drawingService(CONFIG, server.fetcher)!;
    server.down = true;
    await expect(service.draw({ prompt: 'x', width: 8, height: 8, seed: 1 })).rejects.toThrow("The computer that draws pictures isn't answering. It may be switched off.");
    const before = server.requests.length;
    expect(await service.available()).toBe(false);
    expect(server.requests).toHaveLength(before); // known off: no second wait for a timeout
    server.down = false;
    server.status = 500;
    await expect(service.draw({ prompt: 'x', width: 8, height: 8, seed: 1 })).rejects.toThrow('The image server answered 500.');
  });
});

describe('a reply that offers a picture', () => {
  it('shows the card, tells the model, saves the offer on the reply and lets the reply carry on', async () => {
    const ctx = await setup();
    const id = await newChat(ctx.app, ctx.alice);
    ctx.model.draws = [{ prompt: DESCRIPTION, shape: 'landscape' }];
    ctx.model.reply = ['Here is ', 'what I would draw.'];
    const list = await say(ctx.app, ctx.alice, id, 'Can you draw me a lighthouse?');
    expect(list.map((e) => e.type)).toEqual(['start', 'drawing', 'delta', 'delta', 'done']);
    expect(list[1]).toEqual({ type: 'drawing', prompt: DESCRIPTION, shape: 'landscape' });

    const [offering, writing] = ctx.model.calls;
    expect(offering![0]!.content).toContain(DRAWING_INSTRUCTIONS);
    expect(writing!.slice(0, -2)).toEqual(offering);
    expect(writing!.slice(-2)).toEqual([
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'draw_picture', arguments: { prompt: DESCRIPTION, shape: 'landscape' } } }] },
      { role: 'tool', tool_name: 'draw_picture', content: DRAWING_SHOWN },
    ]);
    // Nothing is drawn by the offer itself: only the availability check went out.
    expect(ctx.server.draws()).toEqual([]);

    const reply = (await messagesOf(ctx.app, ctx.alice, id)).at(-1)!;
    expect(reply.content).toBe('Here is what I would draw.');
    expect(reply.drawing).toEqual({ prompt: DESCRIPTION, shape: 'landscape', state: 'offered' });
  });

  it('shows nothing when the image server is off, and the model is told to say so', async () => {
    const ctx = await setup();
    ctx.server.down = true;
    const id = await newChat(ctx.app, ctx.alice);
    ctx.model.draws = [{ prompt: DESCRIPTION }];
    ctx.model.reply = ["I can't draw right now."];
    const list = await say(ctx.app, ctx.alice, id, 'Draw me a lighthouse?');
    expect(list.map((e) => e.type)).toEqual(['start', 'delta', 'done']);
    expect(ctx.model.calls[1]!.at(-1)).toEqual({ role: 'tool', tool_name: 'draw_picture', content: DRAWING_OFF });
    expect((await messagesOf(ctx.app, ctx.alice, id)).at(-1)!.drawing).toBeNull();
  });

  it('is offered to admins only by default, to everyone when set, never in private chats, and keeps the prompt start steady', async () => {
    const ctx = await setup();
    const forAlice = await newChat(ctx.app, ctx.alice);
    await say(ctx.app, ctx.alice, forAlice, 'Hello');
    const forBob = await newChat(ctx.app, ctx.bob);
    await say(ctx.app, ctx.bob, forBob, 'Hello');
    expect(ctx.model.drawingOffered).toEqual([true, false]);
    expect(ctx.model.calls[0]![0]!.content).toContain(DRAWING_INSTRUCTIONS);
    expect(ctx.model.calls[1]![0]!.content).not.toContain(DRAWING_INSTRUCTIONS);

    // Offered whether or not the server is on, so the system prompt doesn't change when it comes and goes.
    ctx.server.down = true;
    await say(ctx.app, ctx.alice, forAlice, 'Still there?');
    expect(ctx.model.drawingOffered.at(-1)).toBe(true);
    expect(ctx.model.calls.at(-1)![0]!.content).toBe(ctx.model.calls[0]![0]!.content);

    const res = await call(ctx.app, ctx.alice, 'POST', '/private/0123456789abcdef0123456789abcdef/messages', { messages: [{ role: 'user', content: 'Hi' }] });
    await res.text();
    expect(ctx.model.drawingOffered.at(-1)).toBe(false);

    const open = await setup({ users: 'everyone' });
    const chat = await newChat(open.app, open.bob);
    await say(open.app, open.bob, chat, 'Hello');
    expect(open.model.drawingOffered).toEqual([true]);
    expect(await (await call(open.app, open.bob, 'GET', '/me')).json()).toMatchObject({ canDraw: true });
    expect(await (await call(ctx.app, ctx.bob, 'GET', '/me')).json()).toMatchObject({ canDraw: false });
    expect(await (await call(ctx.app, ctx.alice, 'GET', '/me')).json()).toMatchObject({ canDraw: true });
  });

  it('isn\'t offered without an image server, and its routes don\'t exist', async () => {
    const ctx = setupApp();
    const alice = await signIn(ctx, 'alice');
    setRole(ctx.db, 'alice', 'admin');
    const id = await newChat(ctx.app, alice);
    await say(ctx.app, alice, id, 'Hello');
    expect(ctx.model.drawingOffered).toEqual([false]);
    expect((await call(ctx.app, alice, 'POST', '/drawing', { prompt: 'A cat.', shape: 'square' })).status).toBe(404);
  });

  it('reads in later turns as the call, what became of the card, then the reply', async () => {
    const ctx = await setup();
    const { id, messageId } = await offered(ctx);
    const reread = () => {
      const prompt = ctx.model.calls.at(-1)!;
      const at = prompt.findIndex((m) => m.tool_calls?.some((c) => c.function.name === 'draw_picture'));
      return prompt.slice(at, at + 3);
    };
    ctx.model.reply = ['Sure.'];
    await say(ctx.app, ctx.alice, id, 'Nice.');
    expect(reread()).toEqual([
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'draw_picture', arguments: { prompt: DESCRIPTION, shape: 'square' } } }] },
      { role: 'tool', tool_name: 'draw_picture', content: "The card was shown under your reply; they haven't drawn it." },
      { role: 'assistant', content: 'Here is what I would draw.' },
    ]);
    await events(await call(ctx.app, ctx.alice, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square', messageId }));
    await say(ctx.app, ctx.alice, id, 'Love it.');
    expect(reread()[1]!.content).toBe('The card was shown under your reply, and they drew the picture and saw it.');
    // The user's messages read as they always do.
    expect(unstamp(ctx.model.calls.at(-1)!.find((m) => m.content.includes('lighthouse?'))!.content)).toBe('Can you draw me a lighthouse?');
  });
});

describe('drawing it', () => {
  it('streams the picture, and records on the reply that it was drawn, with the description used and its seed', async () => {
    const ctx = await setup();
    const { messageId } = await offered(ctx, 'portrait');
    const edited = `${DESCRIPTION} Seen from the beach.`;
    const list = await events(await call(ctx.app, ctx.alice, 'POST', '/drawing', { prompt: edited, shape: 'portrait', messageId }));
    expect(list.map((e) => e.type)).toEqual(['start', 'done']);
    const seed = list[0]!.seed as number;
    expect(list[0]).toEqual({ type: 'start', seed, width: 768, height: 1024 });
    expect(list[1]).toEqual({ type: 'done', image: PNG, seed, width: 768, height: 1024 });
    expect(ctx.server.draws()[0]!.body).toMatchObject({ prompt: edited, width: 768, height: 1024, seed });
    expect(getDrawing(ctx.db, userId(ctx.db, 'alice'), messageId)).toEqual({ prompt: edited, shape: 'portrait', state: 'drawn', seed });
    // The picture itself is stored nowhere.
    expect(JSON.stringify(ctx.db.prepare('SELECT * FROM messages').all())).not.toContain(PNG);
  });

  it('draws the same picture again from its seed, after a reload', async () => {
    const ctx = await setup();
    const { messageId } = await offered(ctx);
    await events(await call(ctx.app, ctx.alice, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square', messageId, seed: 1234 }));
    expect(ctx.server.draws()[0]!.body).toMatchObject({ seed: 1234 });
    const fresh = await events(await call(ctx.app, ctx.alice, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square' }));
    expect(fresh[0]!.seed).not.toBe(1234);
  });

  it('says why when it fails, and leaves the card as it was', async () => {
    const ctx = await setup();
    const { messageId } = await offered(ctx);
    ctx.server.down = true;
    const list = await events(await call(ctx.app, ctx.alice, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square', messageId }));
    expect(list.map((e) => e.type)).toEqual(['start', 'error']);
    expect(list[1]!.error).toBe("The computer that draws pictures isn't answering. It may be switched off.");
    expect(getDrawing(ctx.db, userId(ctx.db, 'alice'), messageId)!.state).toBe('offered');
  });

  it('is refused to users who may not draw, and checks what it is asked', async () => {
    const ctx = await setup();
    const { messageId } = await offered(ctx);
    const draw = (cookie: string, body: object) => call(ctx.app, cookie, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square', ...body });
    expect((await draw(ctx.bob, {})).status).toBe(403);
    expect((await call(ctx.app, ctx.bob, 'POST', '/drawing/decline', { messageId })).status).toBe(403);
    expect((await draw(ctx.alice, { prompt: ' ' })).status).toBe(400);
    expect((await draw(ctx.alice, { prompt: 'x'.repeat(2001) })).status).toBe(400);
    expect((await draw(ctx.alice, { shape: 'panorama' })).status).toBe(400);
    expect((await draw(ctx.alice, { messageId: 'one' })).status).toBe(404);
    expect(ctx.server.draws()).toEqual([]);
  });

  it("never touches another user's reply, nor a reply that offered nothing", async () => {
    const ctx = await setup({ users: 'everyone' });
    const { messageId } = await offered(ctx);
    const draw = (cookie: string, id: number) => call(ctx.app, cookie, 'POST', '/drawing', { prompt: 'Mine now.', shape: 'square', messageId: id });
    expect((await draw(ctx.bob, messageId)).status).toBe(404);
    expect((await call(ctx.app, ctx.bob, 'POST', '/drawing/decline', { messageId })).status).toBe(404);
    expect(getDrawing(ctx.db, userId(ctx.db, 'alice'), messageId)).toEqual({ prompt: DESCRIPTION, shape: 'square', state: 'offered' });
    const question = (await messagesOf(ctx.app, ctx.alice, (await offered(ctx)).id))[0]!;
    expect((await draw(ctx.alice, question.id)).status).toBe(404);
    expect(ctx.server.draws()).toEqual([]);
  });

  it("can't record anything on another user's reply, even past the routes", async () => {
    const ctx = await setup({ users: 'everyone' });
    const { messageId } = await offered(ctx);
    expect(setDrawing(ctx.db, userId(ctx.db, 'bob'), messageId, { prompt: 'x', shape: 'square', state: 'declined' })).toBe(false);
    expect(getDrawing(ctx.db, userId(ctx.db, 'bob'), messageId)).toBeUndefined();
    expect(getDrawing(ctx.db, userId(ctx.db, 'alice'), messageId)!.state).toBe('offered');
  });

  it('records No thanks, but a picture already drawn stays drawn', async () => {
    const ctx = await setup();
    const { messageId } = await offered(ctx);
    expect(await (await call(ctx.app, ctx.alice, 'POST', '/drawing/decline', { messageId })).json()).toEqual({ ok: true });
    expect(getDrawing(ctx.db, userId(ctx.db, 'alice'), messageId)!.state).toBe('declined');
    const other = await offered(ctx);
    await events(await call(ctx.app, ctx.alice, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square', messageId: other.messageId }));
    await call(ctx.app, ctx.alice, 'POST', '/drawing/decline', { messageId: other.messageId });
    expect(getDrawing(ctx.db, userId(ctx.db, 'alice'), other.messageId)!.state).toBe('drawn');
  });
});
