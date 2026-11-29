import { describe, expect, it, vi } from 'vitest';
import { fitHistory } from './context.ts';
import {
  DRAWING_INSTRUCTIONS,
  DRAWING_OFF,
  DRAWING_SHOWN,
  drawingFromCall,
  drawingInTurn,
  drawingModels,
  drawingService,
  getDrawing,
  parseDrawingModels,
  readJobProgress,
  setDrawing,
  type DrawingConfig,
  type DrawProgress,
} from './drawing.ts';
import { openDb, type DB } from './db.ts';
import type { ChatMessage } from './ollama.ts';
import type { SessionUser } from './sessions.ts';
import { call, ORIGIN, setupApp, signIn, unstamp, type TestApp } from './testing.ts';
import { setRole } from './users.ts';

// A picture's bytes as sd-server sends them: base64 PNG (the signature is enough here).
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString('base64');
const DESCRIPTION = 'A red lighthouse on a rocky coast at sunset, waves breaking below, warm light, oil painting.';

type Request = { url: string; auth?: string; body?: Record<string, unknown> };
type JobState = { status: string; queue_position?: number; progress?: Record<string, unknown>; result?: unknown; error?: unknown } | 'blip';

const KROMA = { diffusion_model: 'diffusion_models/kroma.gguf', llm: 'text_encoders/qwen.gguf', vae: 'vae/wan.safetensors' };
const KROMA_MODELS = 'diffusion_model=diffusion_models/kroma.gguf, llm=text_encoders/qwen.gguf,vae=vae/wan.safetensors';
const sampling = (completed: number) => ({ status: 'generating', progress: { stage: 'sampling', completed, total: 8, unit: 'steps' } });
/** A first picture as the GPU laptop's server reports it: queued, the model loading, getting ready, the steps, decoding, done. */
const FIRST_PICTURE: JobState[] = [
  { status: 'queued', queue_position: 1 },
  { status: 'generating', progress: { stage: 'waiting' } },
  { status: 'generating', progress: { stage: 'loading' } },
  { status: 'generating', progress: { stage: 'preparing', completed: null, total: null, unit: null } },
  sampling(1),
  sampling(1), // the same again: nothing new to say
  sampling(2),
  { status: 'generating', progress: { stage: 'vae_decode' } },
  { status: 'generating', progress: { stage: 'encoding', detail: 'image' } },
  { status: 'completed', result: { output_format: 'png', images: [{ index: 0, b64_json: PNG }] } },
];
const DONE: JobState[] = [sampling(1), { status: 'completed', result: { images: [{ index: 0, b64_json: PNG }] } }];

/**
 * A stand-in for sd-server's native API: its recipes and files, img_gen (202 and a job, unless `refuse` says
 * otherwise), and each job stepping through `script` one poll at a time, staying on the last state. `key` makes
 * every route want it; `down` makes every request fail as an unreachable host does.
 */
function fakeImageServer() {
  let made = 0;
  const server = {
    requests: [] as Request[],
    down: false,
    key: undefined as string | undefined,
    recipes: ['krea2-turbo', 'flux1-schnell'],
    files: [...Object.values(KROMA), 'diffusion_models/flux1-schnell.gguf'],
    refuse: undefined as { status: number; body: object } | undefined,
    script: DONE,
    jobs: new Map<string, { polls: number; cancelled: boolean }>(),
    cancels: [] as string[],
    /** Polls that fail as a dropped connection does, then answer again. */
    pollBlips: 0,
    pollStatus: 200,
    fetcher: (async (input: string | URL | globalThis.Request, init?: RequestInit) => {
      const url = String(input);
      const path = new URL(url).pathname;
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      server.requests.push({ url, ...(auth ? { auth } : {}), ...(init?.body ? { body: JSON.parse(String(init.body)) as Record<string, unknown> } : {}) });
      if (server.down) throw new TypeError('fetch failed');
      if (server.key && auth !== `Bearer ${server.key}`) return Response.json({ error: 'unauthorized' }, { status: 401 });
      if (path === '/sdcpp/v1/recipes') return Response.json({ recipes: server.recipes.map((id) => ({ id })), errors: [] });
      if (path === '/sdcpp/v1/model-files') return Response.json({ files: server.files.map((id) => ({ id, name: id.split('/').pop() })), errors: [] });
      if (path === '/sdcpp/v1/img_gen') {
        if (server.refuse) return Response.json(server.refuse.body, { status: server.refuse.status });
        const id = `job_${++made}`;
        server.jobs.set(id, { polls: 0, cancelled: false });
        return Response.json({ id, kind: 'img_gen', status: 'queued', poll_url: `/sdcpp/v1/jobs/${id}` }, { status: 202 });
      }
      const job = /^\/sdcpp\/v1\/jobs\/([^/]+)(\/cancel)?$/.exec(path);
      if (job) {
        const state = server.jobs.get(job[1]!);
        if (job[2]) {
          server.cancels.push(job[1]!);
          if (state) state.cancelled = true;
          return Response.json({ id: job[1], cancel_requested: true, status: 'generating' });
        }
        if (server.pollBlips > 0) {
          server.pollBlips--;
          throw new TypeError('fetch failed');
        }
        if (server.pollStatus !== 200 || !state) return Response.json({ error: 'job not found' }, { status: state ? server.pollStatus : 404 });
        if (state.cancelled) return Response.json({ id: job[1], status: 'cancelled', error: { code: 'cancelled', message: 'job cancelled by client' } });
        const now = server.script[Math.min(state.polls++, server.script.length - 1)]!;
        if (now === 'blip') throw new TypeError('fetch failed');
        return Response.json({ id: job[1], ...now });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch,
    submits: () => server.requests.filter((r) => r.url.endsWith('/img_gen')),
  };
  return server;
}

const CONFIG: DrawingConfig = { url: 'http://drawing.test:1234/', users: 'admins', recipe: 'krea2-turbo', models: KROMA_MODELS };
/** The service on a fake server, polling every few milliseconds. */
const serviceOn = (server: ReturnType<typeof fakeImageServer>, config: Partial<DrawingConfig> = {}, now?: () => number) =>
  drawingService({ ...CONFIG, ...config }, { fetcher: server.fetcher, pollMs: 2, ...(now ? { now } : {}) })!;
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
  const drawing = serviceOn(server, config);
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
    const admins = serviceOn(server);
    expect([admins.allowed(user('admin')), admins.allowed(user('user'))]).toEqual([true, false]);
    expect(serviceOn(server, { users: 'everyone' }).allowed(user('user'))).toBe(true);
    expect(drawingService({ ...CONFIG, url: '' })).toBeUndefined();
  });

  it('reads the files as slot=id pairs, and refuses anything else at start', () => {
    expect(parseDrawingModels(KROMA_MODELS)).toEqual(KROMA);
    for (const bad of ['', 'vae', '=vae/x.safetensors', 'vae=', 'Diffusion Model=x.gguf']) expect(() => parseDrawingModels(bad), bad).toThrow();
    expect(() => drawingService({ ...CONFIG, models: 'vae' })).toThrow('HEARTH_DRAWING_MODELS');
  });

  it('is available when it has the recipe and every file, asked at most every 30 seconds, and says why not once', async () => {
    const server = fakeImageServer();
    let now = 1_000_000;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const service = serviceOn(server, {}, () => now);
      expect(await service.available()).toBe(true);
      expect(server.requests.map((r) => new URL(r.url).pathname).sort()).toEqual(['/sdcpp/v1/model-files', '/sdcpp/v1/recipes']);
      server.files = server.files.filter((f) => f !== KROMA.vae);
      now += 29_000;
      expect(await service.available()).toBe(true); // still the answer from before
      now += 2000;
      expect(await service.available()).toBe(false);
      now += 31_000;
      expect(await service.available()).toBe(false);
      expect(errors.mock.calls.map((c) => c[0])).toEqual([`drawing: the image server can't draw: it has no file ${KROMA.vae}`]);
      server.files.push(KROMA.vae);
      server.recipes = ['flux1-schnell'];
      now += 31_000;
      expect(await service.available()).toBe(false);
      expect(errors.mock.calls.at(-1)![0]).toBe("drawing: the image server can't draw: it has no recipe krea2-turbo");
      server.down = true; // switched off: the usual state for a laptop, no log line
      now += 31_000;
      expect(await service.available()).toBe(false);
      expect(errors).toHaveBeenCalledTimes(2);
    } finally {
      errors.mockRestore();
    }
  });

  it('sends its key, and is unavailable, saying so, when the key is wrong', async () => {
    const server = fakeImageServer();
    server.key = 'k3y';
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await serviceOn(server, { apiKey: 'k3y' }).available()).toBe(true);
      expect(server.requests.every((r) => r.auth === 'Bearer k3y')).toBe(true);
      expect(await serviceOn(server, { apiKey: 'wrong' }).available()).toBe(false);
      expect(await serviceOn(server).available()).toBe(false);
      expect(errors.mock.calls[0]![0]).toContain("it refused hearth's key");
      await expect(serviceOn(server, { apiKey: 'wrong' }).draw({ prompt: 'x', width: 8, height: 8, seed: 1 })).rejects.toThrow("refused hearth's key");
    } finally {
      errors.mockRestore();
    }
  });

  it('names the recipe and its files on every picture, with the description, size and seed, and the recipe\'s own steps unless set', async () => {
    const server = fakeImageServer();
    expect(await serviceOn(server).draw({ prompt: DESCRIPTION, width: 1024, height: 768, seed: 42 })).toBe(PNG);
    await serviceOn(server, { steps: 20, cfgScale: 4.5 }).draw({ prompt: DESCRIPTION, width: 768, height: 1024, seed: 43 });
    const schnell = 'diffusion_model=diffusion_models/flux1-schnell.gguf,vae=vae/ae.safetensors';
    await serviceOn(server, { recipe: 'flux1-schnell', models: schnell }).draw({ prompt: DESCRIPTION, width: 1024, height: 1024, seed: 44 });
    const base = { prompt: DESCRIPTION, negative_prompt: '', batch_count: 1, output_format: 'png', model: { recipe: 'krea2-turbo', models: KROMA } };
    expect(server.submits().map((r) => r.body)).toEqual([
      { ...base, width: 1024, height: 768, seed: 42 },
      { ...base, width: 768, height: 1024, seed: 43, sample_params: { sample_steps: 20, guidance: { txt_cfg: 4.5 } } },
      { ...base, width: 1024, height: 1024, seed: 44, model: { recipe: 'flux1-schnell', models: { diffusion_model: 'diffusion_models/flux1-schnell.gguf', vae: 'vae/ae.safetensors' } } },
    ]);
  });

  it('reports each new stage once: queued, loading, getting ready, each step, finishing', async () => {
    const server = fakeImageServer();
    server.script = FIRST_PICTURE;
    const seen: DrawProgress[] = [];
    expect(await serviceOn(server).draw({ prompt: 'x', width: 8, height: 8, seed: 1 }, { onProgress: (p) => seen.push(p) })).toBe(PNG);
    expect(seen).toEqual([
      { stage: 'queued', position: 1 },
      { stage: 'preparing' }, // the execution lock, a moment on the way in
      { stage: 'loading' },
      { stage: 'preparing' },
      { stage: 'drawing', step: 1, steps: 8 },
      { stage: 'drawing', step: 2, steps: 8 },
      { stage: 'finishing' },
    ]);
  });

  it('reads stages it doesn\'t know as nothing new, and sampling without steps as getting ready', () => {
    expect(readJobProgress({ status: 'generating', progress: { stage: 'adetailer' } })).toBeUndefined();
    expect(readJobProgress({ status: 'generating', progress: { stage: 'sampling', completed: null, total: null, unit: null } })).toEqual({ stage: 'preparing' });
    expect(readJobProgress({ status: 'generating', progress: { stage: 'sampling', completed: 1, total: 2, unit: 'images' } })).toEqual({ stage: 'preparing' });
    expect(readJobProgress({ status: 'generating', progress: { stage: 'conditioning' } })).toEqual({ stage: 'preparing' });
    expect(readJobProgress({ status: 'queued', queue_position: 0 })).toEqual({ stage: 'queued' });
  });

  it("says what went wrong when the job fails, as when a model won't load", async () => {
    const server = fakeImageServer();
    server.script = [{ status: 'generating', progress: { stage: 'loading' } }, { status: 'failed', error: { code: 'generation_failed', message: 'failed to load diffusion_model' } }];
    await expect(serviceOn(server).draw({ prompt: 'x', width: 8, height: 8, seed: 1 })).rejects.toThrow("The image server couldn't draw it: failed to load diffusion_model.");
  });

  it('cancels the job when stopped, and when it takes too long', async () => {
    const server = fakeImageServer();
    server.script = [sampling(1)]; // never finishes
    const stop = new AbortController();
    const drawing = serviceOn(server).draw({ prompt: 'x', width: 8, height: 8, seed: 1 }, { onProgress: () => stop.abort(), signal: stop.signal });
    await expect(drawing).rejects.toThrow('Stopped.');
    expect(server.cancels).toEqual(['job_1']);

    let now = 0;
    const slow = serviceOn(server, {}, () => now);
    const late = slow.draw({ prompt: 'x', width: 8, height: 8, seed: 1 }, { onProgress: () => (now += 7 * 60_000) });
    await expect(late).rejects.toThrow('The picture took too long, so it was cancelled.');
    expect(server.cancels).toEqual(['job_1', 'job_2']);
  });

  it('says when the job was cancelled on the server, or lost there', async () => {
    const server = fakeImageServer();
    server.script = [{ status: 'cancelled', error: { code: 'cancelled' } }];
    await expect(serviceOn(server).draw({ prompt: 'x', width: 8, height: 8, seed: 1 })).rejects.toThrow('The picture was cancelled on the image server.');
    server.script = DONE;
    server.pollStatus = 410;
    await expect(serviceOn(server).draw({ prompt: 'x', width: 8, height: 8, seed: 1 })).rejects.toThrow('The image server lost the picture');
  });

  it('rides out a few failed polls, and gives up as switched off after more', async () => {
    const server = fakeImageServer();
    server.pollBlips = 5;
    expect(await serviceOn(server).draw({ prompt: 'x', width: 8, height: 8, seed: 1 })).toBe(PNG);
    // Five, an answer, five more: never six in a row, so it carries on.
    const blips = Array<JobState>(5).fill('blip');
    server.script = [...blips, sampling(1), ...blips, ...DONE];
    expect(await serviceOn(server).draw({ prompt: 'x', width: 8, height: 8, seed: 1 })).toBe(PNG);
    server.script = DONE;
    server.pollBlips = 6;
    const service = serviceOn(server);
    await expect(service.draw({ prompt: 'x', width: 8, height: 8, seed: 1 })).rejects.toThrow("The computer that draws pictures isn't answering.");
    const before = server.requests.length;
    expect(await service.available()).toBe(false); // known off: no second wait for a timeout
    expect(server.requests).toHaveLength(before);
  });

  it('says why the server refused the picture', async () => {
    const server = fakeImageServer();
    const draw = () => serviceOn(server).draw({ prompt: 'x', width: 8, height: 8, seed: 1 });
    server.refuse = { status: 400, body: { code: 'invalid_model_config', error: 'unknown model or incorrect category: diffusion_model' } };
    await expect(draw()).rejects.toThrow("The image server doesn't have the model hearth asks for (unknown model or incorrect category: diffusion_model).");
    server.refuse = { status: 429, body: { error: 'queue full' } };
    await expect(draw()).rejects.toThrow('too many pictures waiting');
    server.refuse = { status: 500, body: { error: 'boom' } };
    await expect(draw()).rejects.toThrow('The image server refused the picture (500: boom).');
    server.refuse = undefined;
    server.down = true;
    await expect(draw()).rejects.toThrow("The computer that draws pictures isn't answering. It may be switched off.");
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
    expect(ctx.server.submits()).toEqual([]);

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

  it('is offered to admins only by default, to everyone when set, in private chats too, and keeps the prompt start steady', async () => {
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
    expect(ctx.model.drawingOffered.at(-1)).toBe(true);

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

describe('a private chat', () => {
  const PRIVATE = '/private/0123456789abcdef0123456789abcdef';
  const send = async (ctx: Awaited<ReturnType<typeof setup>>, messages: object[]) =>
    events(await call(ctx.app, ctx.alice, 'POST', `${PRIVATE}/messages`, { messages }));

  it('shows the card and saves nothing; the browser sends the offer back, and the model reads what became of it', async () => {
    const ctx = await setup();
    ctx.model.draws = [{ prompt: DESCRIPTION, shape: 'portrait' }];
    ctx.model.reply = ['Here is what I would draw.'];
    const first = await send(ctx, [{ role: 'user', content: 'Draw me a lighthouse?' }]);
    expect(first.map((e) => e.type)).toEqual(['start', 'drawing', 'delta', 'done']);
    expect(first[1]).toEqual({ type: 'drawing', prompt: DESCRIPTION, shape: 'portrait' });
    expect(ctx.db.prepare('SELECT count(*) AS n FROM messages').get()).toEqual({ n: 0 });

    // Drawn without a reply to record it on: the picture comes back, and nothing is written.
    const drawn = await events(await call(ctx.app, ctx.alice, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'portrait' }));
    expect(drawn.map((e) => e.type)).toEqual(['start', 'progress', 'done']);
    expect(ctx.db.prepare('SELECT count(*) AS n FROM messages').get()).toEqual({ n: 0 });

    ctx.model.reply = ['Glad you like it.'];
    await send(ctx, [
      { role: 'user', content: 'Draw me a lighthouse?' },
      { role: 'assistant', content: 'Here is what I would draw.', drawing: { prompt: DESCRIPTION, shape: 'portrait', state: 'drawn', seed: 5 } },
      { role: 'user', content: 'Love it.' },
    ]);
    const prompt = ctx.model.calls.at(-1)!;
    const at = prompt.findIndex((m) => m.tool_calls?.length);
    expect(prompt.slice(at, at + 3)).toEqual([
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'draw_picture', arguments: { prompt: DESCRIPTION, shape: 'portrait' } } }] },
      { role: 'tool', tool_name: 'draw_picture', content: 'The card was shown under your reply, and they drew the picture and saw it.' },
      { role: 'assistant', content: 'Here is what I would draw.' },
    ]);
  });

  it("ignores a drawing the browser sends that isn't well formed, or that sits on the user's message", async () => {
    const ctx = await setup();
    ctx.model.reply = ['Fine.'];
    const offer = { prompt: DESCRIPTION, shape: 'square', state: 'offered' };
    for (const drawing of [{ ...offer, shape: 'panorama' }, { ...offer, state: 'framed' }, { ...offer, prompt: ' ' }, { ...offer, prompt: 'x'.repeat(2001) }, 'a lighthouse']) {
      await send(ctx, [
        { role: 'user', content: 'Draw me a lighthouse?' },
        { role: 'assistant', content: 'Here is what I would draw.', drawing },
        { role: 'user', content: 'Thanks.' },
      ]);
      expect(ctx.model.calls.at(-1)!.some((m) => m.tool_calls?.length), JSON.stringify(drawing)).toBe(false);
    }
    await send(ctx, [{ role: 'user', content: 'Draw?', drawing: offer }, { role: 'assistant', content: 'Sure.' }, { role: 'user', content: 'Thanks.' }]);
    expect(ctx.model.calls.at(-1)!.some((m) => m.tool_calls?.length)).toBe(false);
  });
});

describe('drawing it', () => {
  it('streams the picture, and records on the reply that it was drawn, with the description used and its seed', async () => {
    const ctx = await setup();
    const { messageId } = await offered(ctx, 'portrait');
    const edited = `${DESCRIPTION} Seen from the beach.`;
    const list = await events(await call(ctx.app, ctx.alice, 'POST', '/drawing', { prompt: edited, shape: 'portrait', messageId }));
    expect(list.map((e) => e.type)).toEqual(['start', 'progress', 'done']);
    const seed = list[0]!.seed as number;
    expect(list[0]).toEqual({ type: 'start', seed, width: 768, height: 1024 });
    expect(list[1]).toEqual({ type: 'progress', stage: 'drawing', step: 1, steps: 8 });
    expect(list[2]).toEqual({ type: 'done', image: PNG, seed, width: 768, height: 1024 });
    expect(ctx.server.submits()[0]!.body).toMatchObject({ prompt: edited, width: 768, height: 1024, seed, model: { recipe: 'krea2-turbo', models: KROMA } });
    expect(getDrawing(ctx.db, userId(ctx.db, 'alice'), messageId)).toEqual({ prompt: edited, shape: 'portrait', state: 'drawn', seed });
    // The picture itself is stored nowhere.
    expect(JSON.stringify(ctx.db.prepare('SELECT * FROM messages').all())).not.toContain(PNG);
  });

  it('cancels the job on the image server when the page stops listening (the card\'s Stop)', async () => {
    const ctx = await setup();
    const { messageId } = await offered(ctx);
    ctx.server.script = [sampling(1)]; // never finishes on its own
    const stop = new AbortController();
    const res = await ctx.app.request('/api/drawing', {
      method: 'POST',
      headers: { Cookie: ctx.alice, Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: DESCRIPTION, shape: 'square', messageId }),
      signal: stop.signal,
    });
    const reader = res.body!.getReader();
    const seen = new TextDecoder();
    let text = '';
    while (!text.includes('"progress"')) text += seen.decode((await reader.read()).value);
    stop.abort();
    await reader.cancel().catch(() => undefined);
    await vi.waitFor(() => expect(ctx.server.cancels).toEqual(['job_1']));
    expect(getDrawing(ctx.db, userId(ctx.db, 'alice'), messageId)!.state).toBe('offered');
  });

  it('draws the same picture again from its seed, after a reload', async () => {
    const ctx = await setup();
    const { messageId } = await offered(ctx);
    await events(await call(ctx.app, ctx.alice, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square', messageId, seed: 1234 }));
    expect(ctx.server.submits()[0]!.body).toMatchObject({ seed: 1234 });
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
    expect(ctx.server.submits()).toEqual([]);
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
    expect(ctx.server.submits()).toEqual([]);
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

// ── the admin's choice of model ──

const KLEIN = { diffusion_model: 'diffusion_models/klein.gguf', llm: 'text_encoders/qwen3.gguf', vae: 'vae/flux2.safetensors' };
const KLEIN_MODELS = 'diffusion_model=diffusion_models/klein.gguf,llm=text_encoders/qwen3.gguf,vae=vae/flux2.safetensors';
/** klein configured for everyone, with hearth's Kroma beside it (as config.ts passes it). */
const WITH_KLEIN: Partial<DrawingConfig> = { recipe: 'flux2-klein-4b', models: KLEIN_MODELS, users: 'everyone', kroma: { recipe: 'krea2-turbo', models: KROMA_MODELS } };
/** A server that has both models. */
const withBoth = (server: ReturnType<typeof fakeImageServer>) => {
  server.recipes.push('flux2-klein-4b');
  server.files.push(...Object.values(KLEIN));
  return server;
};
const stored = (db: DB) => db.prepare("SELECT value FROM settings WHERE key = 'drawing_model'").get() as { value: string } | undefined;
const SQUARE = { prompt: 'A cat.', width: 64, height: 64, seed: 1 };

describe("an admin's choice of drawing model", () => {
  it("offers the configured model first, then hearth's Kroma for admins only; Kroma configured is offered once, as configured", () => {
    const both = drawingModels({ ...CONFIG, ...WITH_KLEIN });
    expect(both.map((m) => [m.id, m.label, m.users])).toEqual([
      ['flux2-klein-4b', 'FLUX.2 klein 4B', 'everyone'],
      ['krea2-turbo', 'Kroma (Krea 2 turbo)', 'admins'],
    ]);
    expect(both.map((m) => m.models)).toEqual([KLEIN, KROMA]);
    // The configured model keeps its own users, steps and guidance; Kroma beside it takes the recipe's.
    const tuned = drawingModels({ ...CONFIG, ...WITH_KLEIN, steps: 6, cfgScale: 1.5 });
    expect(tuned[0]).toMatchObject({ steps: 6, cfgScale: 1.5 });
    expect(tuned[1]).not.toHaveProperty('steps');
    expect(drawingModels({ ...CONFIG, users: 'everyone', kroma: WITH_KLEIN.kroma }).map((m) => [m.id, m.users])).toEqual([['krea2-turbo', 'everyone']]);
    expect(drawingModels(CONFIG)).toHaveLength(1);
  });

  it('lets everyone draw with klein and only admins with Kroma, following each switch', () => {
    const service = serviceOn(withBoth(fakeImageServer()), WITH_KLEIN);
    expect(service.models().current.id).toBe('flux2-klein-4b');
    expect(service.allowed(user('user'))).toBe(true);
    expect(service.choose('krea2-turbo', 'alice')).toBe(true);
    expect(service.allowed(user('user'))).toBe(false);
    expect(service.allowed(user('admin'))).toBe(true);
    expect(service.choose('flux2-klein-4b', 'alice')).toBe(true);
    expect(service.allowed(user('user'))).toBe(true);
    expect(service.choose('flux1-schnell', 'alice')).toBe(false);
    expect(service.models().current.id).toBe('flux2-klein-4b');
  });

  it('names the model in use, and only its own steps, on every picture', async () => {
    const server = withBoth(fakeImageServer());
    const service = serviceOn(server, { ...WITH_KLEIN, steps: 6 });
    await service.draw(SQUARE);
    service.choose('krea2-turbo', 'alice');
    await service.draw(SQUARE);
    expect(server.submits().map((r) => [r.body!.model, r.body!.sample_params])).toEqual([
      [{ recipe: 'flux2-klein-4b', models: KLEIN }, { sample_steps: 6 }],
      [{ recipe: 'krea2-turbo', models: KROMA }, undefined],
    ]);
  });

  it('asks the server about the model in use, again right after a switch', async () => {
    const server = fakeImageServer(); // Kroma's recipe and files, not klein's
    const service = serviceOn(server, WITH_KLEIN);
    expect(await service.available()).toBe(false);
    service.choose('krea2-turbo', 'alice');
    expect(await service.available()).toBe(true);
    service.choose('flux2-klein-4b', 'alice');
    expect(await service.available()).toBe(false);
  });

  it("doesn't let a check that was asked before a switch answer for the new model", async () => {
    const server = fakeImageServer();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const slow = (async (input: string | URL | globalThis.Request, init?: RequestInit) => {
      await held;
      return server.fetcher(input, init);
    }) as typeof fetch;
    const service = drawingService({ ...CONFIG, ...WITH_KLEIN }, { fetcher: slow, pollMs: 2 })!;
    const beforeSwitch = service.available(); // klein: missing on the server
    service.choose('krea2-turbo', 'alice');
    const afterSwitch = service.available(); // Kroma: there
    release();
    expect(await beforeSwitch).toBe(false);
    expect(await afterSwitch).toBe(true);
    expect(await service.available()).toBe(true);
  });

  it('keeps the choice in settings across a restart; the configured model clears it, and one no longer offered falls back', () => {
    const db = openDb(':memory:');
    const server = withBoth(fakeImageServer());
    const start = () => drawingService({ ...CONFIG, ...WITH_KLEIN }, { fetcher: server.fetcher, db })!;
    start().choose('krea2-turbo', 'alice');
    expect(JSON.parse(stored(db)!.value)).toMatchObject({ id: 'krea2-turbo', by: 'alice' });
    const restarted = start();
    expect(restarted.models().current.id).toBe('krea2-turbo');
    restarted.choose('flux2-klein-4b', 'alice');
    expect(stored(db)).toBeUndefined();
    db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('drawing_model', ?, datetime('now'))").run(JSON.stringify({ id: 'gone', by: 'x', since: '' }));
    expect(start().models().current.id).toBe('flux2-klein-4b');
  });

  it('is seen and switched by admins only, and who may draw follows it for everyone', async () => {
    const db = openDb(':memory:');
    const server = withBoth(fakeImageServer());
    const ctx = setupApp({ db, drawing: drawingService({ ...CONFIG, ...WITH_KLEIN }, { fetcher: server.fetcher, pollMs: 2, db })! });
    const alice = await signIn(ctx, 'alice');
    setRole(ctx.db, 'alice', 'admin');
    const bob = await signIn(ctx, 'bob');
    const me = async (cookie: string) => (await (await call(ctx.app, cookie, 'GET', '/me')).json()) as { canDraw: boolean };
    const chat = await newChat(ctx.app, bob);

    // klein: bob may draw, and is offered draw_picture.
    expect((await me(bob)).canDraw).toBe(true);
    await say(ctx.app, bob, chat, 'Hello');
    expect((await events(await call(ctx.app, bob, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square' }))).at(-1)!.type).toBe('done');

    // Only an admin sees or switches the model.
    expect((await call(ctx.app, bob, 'GET', '/drawing/models')).status).toBe(403);
    expect((await call(ctx.app, bob, 'PUT', '/drawing/model', { id: 'krea2-turbo' })).status).toBe(403);
    expect(stored(db)).toBeUndefined();
    expect(await (await call(ctx.app, alice, 'GET', '/drawing/models')).json()).toEqual({
      models: [
        { id: 'flux2-klein-4b', label: 'FLUX.2 klein 4B', users: 'everyone' },
        { id: 'krea2-turbo', label: 'Kroma (Krea 2 turbo)', users: 'admins' },
      ],
      current: 'flux2-klein-4b',
    });
    expect((await call(ctx.app, alice, 'PUT', '/drawing/model', { id: 'nope' })).status).toBe(400);
    expect((await call(ctx.app, alice, 'PUT', '/drawing/model', {})).status).toBe(400);
    const switched = await call(ctx.app, alice, 'PUT', '/drawing/model', { id: 'krea2-turbo' });
    expect(((await switched.json()) as { current: string }).current).toBe('krea2-turbo');

    // Kroma: bob can't draw, isn't offered the tool, and his card's Draw is refused; alice still can.
    expect((await me(bob)).canDraw).toBe(false);
    await say(ctx.app, bob, chat, 'Hello again');
    expect(ctx.model.drawingOffered).toEqual([true, false]);
    expect((await call(ctx.app, bob, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square' })).status).toBe(403);
    expect((await me(alice)).canDraw).toBe(true);
    expect(server.submits().map((r) => (r.body!.model as { recipe: string }).recipe)).toEqual(['flux2-klein-4b']);
  });
});
