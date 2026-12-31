import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { config } from './config.ts';
import { fitHistory } from './context.ts';
import {
  DRAWING_INSTRUCTIONS,
  DRAWING_OFF,
  DRAWING_SHOWN,
  drawingFromCall,
  defaultTiers,
  drawingCatalog,
  drawingInTurn,
  drawingService,
  editNote,
  getDrawing,
  laterPictures,
  parseDrawingModels,
  readDrawing,
  readJobProgress,
  saveLook,
  setDrawing,
  withDrawing,
  type DrawingConfig,
  type DrawProgress,
} from './drawing.ts';
import { DEFAULT_SEED, MAX_EXTRA_PICTURES, withoutTrigger, withTrigger } from '../shared/drawing.ts';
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
    /** Its models/loras, as GET /sdapi/v1/loras lists them (`path`). */
    loras: [] as string[],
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
      if (path === '/sdapi/v1/loras') return Response.json(server.loras.map((file) => ({ name: file.replace(/\.[^.]+$/, ''), path: file })));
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

/** The main image server and a backup, each a fake, behind one fetch that sends each request to its host. */
function twoServers() {
  const main = fakeImageServer();
  const backup = fakeImageServer();
  const fetcher = ((input: string | URL | globalThis.Request, init?: RequestInit) =>
    (new URL(String(input)).host === 'backup.test:1234' ? backup : main).fetcher(input, init)) as typeof fetch;
  return { main, backup, fetcher };
}
const BACKUP = { url: 'http://backup.test:1234/' };
const withBackup = (s: ReturnType<typeof twoServers>, config: Partial<DrawingConfig> = {}, now?: () => number) =>
  drawingService({ ...CONFIG, fallback: BACKUP, ...config }, { fetcher: s.fetcher, pollMs: 2, ...(now ? { now } : {}) })!;
const JOB = { prompt: 'x', width: 8, height: 8, seed: 1 };

describe('the backup image server', () => {
  it('stays unasked while the main server can draw', async () => {
    const s = twoServers();
    const service = withBackup(s);
    const onBackup = vi.fn();
    expect(await service.available()).toBe(true);
    expect(await service.draw(JOB, { onBackup })).toBe(PNG);
    expect(s.main.submits()).toHaveLength(1);
    expect(s.backup.requests).toEqual([]);
    expect(onBackup).not.toHaveBeenCalled();
  });

  it('draws when the main server is off, saying so once, and is asked again only after 30 seconds', async () => {
    const s = twoServers();
    let now = 1_000_000;
    const service = withBackup(s, {}, () => now);
    s.main.down = true;
    const onBackup = vi.fn();
    expect(await service.available()).toBe(true);
    expect(await service.draw(JOB, { onBackup })).toBe(PNG);
    expect(onBackup).toHaveBeenCalledTimes(1);
    expect(s.main.submits()).toHaveLength(0);
    expect(s.backup.submits()).toHaveLength(1);
    expect(s.backup.submits()[0]!.body).toMatchObject({ prompt: 'x', seed: 1, model: { recipe: 'krea2-turbo', models: KROMA } });
    // Back on: the next picture goes to it, once the main server's answer is 30 seconds old.
    s.main.down = false;
    expect(await service.draw(JOB)).toBe(PNG);
    expect(s.backup.submits()).toHaveLength(2);
    now += 31_000;
    expect(await service.draw(JOB, { onBackup })).toBe(PNG);
    expect(s.main.submits()).toHaveLength(1);
    expect(onBackup).toHaveBeenCalledTimes(1);
  });

  it('takes a picture the main server turns out to be off for, though it answered a moment ago', async () => {
    const s = twoServers();
    const service = withBackup(s);
    expect(await service.available()).toBe(true);
    s.main.down = true;
    const onBackup = vi.fn();
    expect(await service.draw(JOB, { onBackup })).toBe(PNG);
    expect(s.main.submits()).toHaveLength(1); // tried, unreachable
    expect(s.backup.submits()).toHaveLength(1);
    expect(onBackup).toHaveBeenCalledTimes(1);
  });

  it("doesn't take over a picture that failed on the main server after it was handed over", async () => {
    const s = twoServers();
    s.main.script = [{ status: 'failed', error: { message: 'out of memory' } }];
    await expect(withBackup(s).draw(JOB)).rejects.toThrow("The image server couldn't draw it: out of memory.");
    s.main.script = DONE;
    s.main.pollBlips = 6; // POLL_FAILURES in a row: given up as switched off
    await expect(withBackup(s).draw(JOB)).rejects.toThrow("The computer that draws pictures isn't answering. It may be switched off.");
    expect(s.backup.submits()).toEqual([]);
  });

  it('draws a model the main server lacks, and is off when neither has it', async () => {
    const s = twoServers();
    let now = 1_000_000;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const service = withBackup(s, {}, () => now);
      s.main.files = s.main.files.filter((f) => f !== KROMA.vae);
      expect(await service.available()).toBe(true);
      expect(await service.draw(JOB)).toBe(PNG);
      expect(s.backup.submits()).toHaveLength(1);
      s.backup.files = s.backup.files.filter((f) => f !== KROMA.vae);
      now += 31_000;
      expect(await service.available()).toBe(false);
      expect(errors.mock.calls.map((c) => c[0])).toEqual([
        `drawing: the image server can't draw: it has no file ${KROMA.vae}`,
        `drawing: the backup image server can't draw: it has no file ${KROMA.vae}`,
      ]);
    } finally {
      errors.mockRestore();
    }
  });

  it('says the backup stopped answering when it goes off mid-picture', async () => {
    const s = twoServers();
    s.main.down = true;
    s.backup.pollBlips = 6; // POLL_FAILURES in a row: given up as switched off
    await expect(withBackup(s).draw(JOB)).rejects.toThrow("The backup computer that draws pictures isn't answering. It may be switched off.");
  });

  it('says the main server is off when both are', async () => {
    const s = twoServers();
    s.main.down = true;
    s.backup.down = true;
    const service = withBackup(s);
    expect(await service.available()).toBe(false);
    await expect(service.draw(JOB)).rejects.toThrow("The computer that draws pictures isn't answering. It may be switched off.");
    expect(s.backup.submits()).toEqual([]);
  });

  it('sends the backup its own key, or the main one when it has none, and logs a refused one as its own', async () => {
    const s = twoServers();
    s.main.down = true;
    s.backup.key = 'sh4red';
    expect(await withBackup(s, { apiKey: 'sh4red' }).draw(JOB)).toBe(PNG);
    expect(s.backup.submits().at(-1)!.auth).toBe('Bearer sh4red');
    s.backup.key = 'b4ckup';
    expect(await withBackup(s, { apiKey: 'sh4red', fallback: { ...BACKUP, apiKey: 'b4ckup' } }).draw(JOB)).toBe(PNG);
    expect(s.backup.submits().at(-1)!.auth).toBe('Bearer b4ckup');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await withBackup(s, { apiKey: 'sh4red' }).available()).toBe(false);
      expect(errors.mock.calls.map((c) => c[0])).toEqual(["drawing: the backup image server can't draw: it refused hearth's key (HEARTH_DRAWING_FALLBACK_API_KEY)"]);
    } finally {
      errors.mockRestore();
    }
  });

  it("gives a picture there 15 minutes, against the main server's 6", async () => {
    const steps: JobState[] = [sampling(1), sampling(2), sampling(3), sampling(4)];
    const run = async (backup: boolean) => {
      const s = twoServers();
      s.main.down = backup;
      (backup ? s.backup : s.main).script = steps;
      let now = 0;
      let seen = 0;
      const drawing = withBackup(s, {}, () => now).draw(JOB, { onProgress: () => ((now += 7 * 60_000), seen++) });
      await expect(drawing).rejects.toThrow('The picture took too long, so it was cancelled.');
      expect((backup ? s.backup : s.main).cancels).toEqual(['job_1']);
      return seen;
    };
    expect(await run(false)).toBe(1); // 7 minutes in: past 6
    expect(await run(true)).toBe(3); // 7 and 14 minutes go on; 21 is past 15
  });

  it('streams a backup event when it draws, before the picture, and none when the main server does', async () => {
    const s = twoServers();
    const ctx = setupApp({ drawing: withBackup(s) });
    const alice = await signIn(ctx, 'alice');
    setRole(ctx.db, 'alice', 'admin');
    const types = async () =>
      (await events(await call(ctx.app, alice, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square' }))).map((e) => e.type).filter((t) => t !== 'progress');
    expect(await types()).toEqual(['start', 'done', 'seen']);
    s.main.down = true;
    expect(await types()).toEqual(['start', 'backup', 'done', 'seen']);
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
    // What the model saw in the picture (looked at once it was drawn) rides on the card's outcome.
    expect(reread()[1]!.content).toBe(`The card was shown under your reply, and they drew the picture and saw it.\nYou looked at the picture. It shows: ${ctx.model.description}`);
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
    expect(drawn.map((e) => e.type)).toEqual(['start', 'progress', 'done', 'seen']);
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

  it('reads another one drawn from the card at the end of the chat on the next message after its place, by time', async () => {
    const ctx = await setup();
    ctx.model.reply = ['Fine.'];
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString().slice(0, 19).replace('T', ' ');
    const card = { prompt: DESCRIPTION, shape: 'square', state: 'drawn', seed: 5, extra: [{ prompt: DESCRIPTION, shape: 'square', state: 'drawn', seed: 6, seen: 'A second one.', afterAt: at(8) }] };
    await send(ctx, [
      { role: 'user', content: 'Draw me a lighthouse?', at: at(10) },
      { role: 'assistant', content: 'Here is what I would draw.', drawing: card, at: at(9) },
      { role: 'user', content: 'Love it.', at: at(8) },
      { role: 'assistant', content: 'Glad.', at: at(7) },
      { role: 'user', content: 'Anything else?', at: at(1) },
    ]);
    const prompt = ctx.model.calls.at(-1)!;
    expect(prompt.find((m) => m.content.includes('Love it.'))!.content).not.toContain('Draw another');
    expect(prompt.findLast((m) => m.role === 'user')!.content).toContain('drew picture 2 from it, from the same description.\nYou looked at the picture. It shows: A second one.]');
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
    expect(list.map((e) => e.type)).toEqual(['start', 'progress', 'done', 'seen']);
    const seed = list[0]!.seed as number;
    expect(list[0]).toEqual({ type: 'start', seed, width: 768, height: 1024 });
    expect(list[1]).toEqual({ type: 'progress', stage: 'drawing', step: 1, steps: 8 });
    expect(list[2]).toEqual({ type: 'done', image: PNG, seed, width: 768, height: 1024, tier: 'fast' });
    expect(ctx.server.submits()[0]!.body).toMatchObject({ prompt: edited, width: 768, height: 1024, seed, model: { recipe: 'krea2-turbo', models: KROMA } });
    expect(getDrawing(ctx.db, userId(ctx.db, 'alice'), messageId)).toEqual({ prompt: edited, shape: 'portrait', state: 'drawn', seed, tier: 'fast', seen: ctx.model.description });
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

  describe('a kept run (the page can pick the picture up again)', () => {
    const RUN = 'a'.repeat(32);
    /** Opens a draw naming RUN, reads until a progress line, then drops the connection as a locked phone does. */
    async function dropMidway(ctx: Awaited<ReturnType<typeof setup>>, body: Record<string, unknown>) {
      const drop = new AbortController();
      const res = await ctx.app.request('/api/drawing', {
        method: 'POST',
        headers: { Cookie: ctx.alice, Origin: ORIGIN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: DESCRIPTION, shape: 'square', run: RUN, ...body }),
        signal: drop.signal,
      });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const seen = new TextDecoder();
      let text = '';
      while (!text.includes('"progress"')) text += seen.decode((await reader.read()).value);
      drop.abort();
      await reader.cancel().catch(() => undefined);
      return text.split('\n').filter(Boolean).length;
    }

    it('keeps drawing when the connection drops, and the page gets the rest from where it was', async () => {
      const ctx = await setup();
      const { messageId } = await offered(ctx);
      ctx.server.script = [sampling(1)]; // until the test lets it finish
      const got = await dropMidway(ctx, { messageId });
      await new Promise((r) => setTimeout(r, 30));
      expect(ctx.server.cancels).toEqual([]);
      ctx.server.script = DONE;
      const rest = await events(await call(ctx.app, ctx.alice, 'POST', '/drawing/resume', { run: RUN, from: got }));
      expect(rest.map((e) => e.type)).not.toContain('start');
      expect(rest.at(-1)!.type).toBe('end');
      const done = rest.find((e) => e.type === 'done')!;
      expect(done.image).toBe(PNG);
      // Recorded as drawn, as a picture that finished with its page there is.
      expect(getDrawing(ctx.db, userId(ctx.db, 'alice'), messageId)!.state).toBe('drawn');
      // From the start again: every event once, in order, the start first.
      const all = await events(await call(ctx.app, ctx.alice, 'POST', '/drawing/resume', { run: RUN, from: 0 }));
      // The start says what's drawn, for a page that kept only the run's id (a reload).
      expect(all[0]).toMatchObject({ type: 'start', prompt: DESCRIPTION, shape: 'square', tier: 'fast', comment: false });
      expect(all.slice(got).map((e) => e.type)).toEqual(rest.map((e) => e.type));
      expect(all.filter((e) => e.type === 'working')).toEqual([]);
    });

    it('a resume while it still draws follows it to the end', async () => {
      const ctx = await setup();
      const { messageId } = await offered(ctx);
      ctx.server.script = [sampling(1)];
      const got = await dropMidway(ctx, { messageId });
      const resumed = call(ctx.app, ctx.alice, 'POST', '/drawing/resume', { run: RUN, from: got });
      await new Promise((r) => setTimeout(r, 30));
      ctx.server.script = DONE;
      const rest = await events(await resumed);
      expect(rest.map((e) => e.type)).toContain('done');
      expect(rest.at(-1)!.type).toBe('end');
    });

    it('Stop is its own request, and cancels the job', async () => {
      const ctx = await setup();
      const { messageId } = await offered(ctx);
      ctx.server.script = [sampling(1)];
      await dropMidway(ctx, { messageId });
      expect((await call(ctx.app, ctx.bob, 'POST', '/drawing/stop', { run: RUN })).status).toBe(404);
      await new Promise((r) => setTimeout(r, 30));
      expect(ctx.server.cancels).toEqual([]);
      expect((await call(ctx.app, ctx.alice, 'POST', '/drawing/stop', { run: RUN })).status).toBe(200);
      await vi.waitFor(() => expect(ctx.server.cancels).toEqual(['job_1']));
      const rest = await events(await call(ctx.app, ctx.alice, 'POST', '/drawing/resume', { run: RUN, from: 0 }));
      expect(rest.map((e) => e.type)).not.toContain('done');
      expect(rest.at(-1)!.type).toBe('end');
      expect(getDrawing(ctx.db, userId(ctx.db, 'alice'), messageId)!.state).toBe('offered');
    });

    it("is the user's own: another user, an unknown run and a malformed id get nothing", async () => {
      const ctx = await setup();
      const { messageId } = await offered(ctx);
      await events(await call(ctx.app, ctx.alice, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square', messageId, run: RUN }));
      expect((await call(ctx.app, ctx.bob, 'POST', '/drawing/resume', { run: RUN, from: 0 })).status).toBe(404);
      expect((await call(ctx.app, ctx.alice, 'POST', '/drawing/resume', { run: 'b'.repeat(32), from: 0 })).status).toBe(404);
      expect((await call(ctx.app, ctx.alice, 'POST', '/drawing/resume', { run: '../x', from: 0 })).status).toBe(404);
      expect((await call(ctx.app, ctx.alice, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square', run: 'NOT-HEX' })).status).toBe(400);
      // One id, one picture.
      expect((await call(ctx.app, ctx.alice, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square', run: RUN })).status).toBe(409);
      expect(ctx.server.submits()).toHaveLength(1);
    });

    it('a private chat (no reply to record on) keeps its picture too, and its look', async () => {
      const ctx = await setup();
      ctx.server.script = [sampling(1)];
      const got = await dropMidway(ctx, {});
      ctx.server.script = DONE;
      const rest = await events(await call(ctx.app, ctx.alice, 'POST', '/drawing/resume', { run: RUN, from: got }));
      expect(rest.find((e) => e.type === 'done')!.image).toBe(PNG);
    });

    it('nothing of it reaches the database', async () => {
      const ctx = await setup();
      const { messageId } = await offered(ctx);
      await events(await call(ctx.app, ctx.alice, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square', messageId, run: RUN }));
      const dump = ctx.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
      for (const { name } of dump) {
        const rows = JSON.stringify(ctx.db.prepare(`SELECT * FROM "${name}"`).all());
        expect(rows).not.toContain(PNG);
        expect(rows).not.toContain(RUN);
      }
    });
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

// ── the catalog and the two tiers ──

const KLEIN = { diffusion_model: 'diffusion_models/klein.gguf', llm: 'text_encoders/qwen3.gguf', vae: 'vae/flux2.safetensors' };
const KLEIN_MODELS = 'diffusion_model=diffusion_models/klein.gguf,llm=text_encoders/qwen3.gguf,vae=vae/flux2.safetensors';
const SCHNELL = { diffusion_model: 'diffusion_models/flux1-schnell.gguf', vae: 'vae/ae.safetensors' };
/** The owner's catalog: klein (open) and Kroma (needs review), plus schnell, an open model for "Hi-Res for everyone". */
const CATALOG = JSON.stringify([
  { id: 'klein', label: 'FLUX.2 klein 4B', recipe: 'flux2-klein-4b', models: KLEIN },
  { id: 'kroma', recipe: 'krea2-turbo', models: KROMA, review: true },
  { id: 'schnell', label: 'FLUX.1 schnell', recipe: 'flux1-schnell', models: SCHNELL, steps: 4 },
]);
/** Fast klein for everyone, Hi-Res Kroma for admins (the defaults: first and second, admins for Hi-Res). */
const TIERED: Partial<DrawingConfig> = { catalog: CATALOG, fast: { users: 'everyone' } };
/** A server that has every catalog model. */
const withAll = (server: ReturnType<typeof fakeImageServer>) => {
  server.recipes.push('flux2-klein-4b');
  server.files.push(...Object.values(KLEIN), ...Object.values(SCHNELL));
  return server;
};
const storedTiers = (db: DB) => db.prepare("SELECT value FROM settings WHERE key = 'drawing_tiers'").get() as { value: string } | undefined;
const SQUARE = { prompt: 'A cat.', width: 64, height: 64, seed: 1 };
const ids = (tiers: { id: string }[]) => tiers.map((t) => t.id);

describe('the drawing catalog', () => {
  it('reads HEARTH_DRAWING_CATALOG: files as a map or slot=file pairs, a label from the recipe when none is given, review only when said', () => {
    const catalog = drawingCatalog({ ...CONFIG, catalog: CATALOG });
    expect(catalog.map((m) => [m.id, m.label, m.recipe, m.review])).toEqual([
      ['klein', 'FLUX.2 klein 4B', 'flux2-klein-4b', false],
      ['kroma', 'Kroma (Krea 2 turbo)', 'krea2-turbo', true],
      ['schnell', 'FLUX.1 schnell', 'flux1-schnell', false],
    ]);
    expect(catalog.map((m) => m.models)).toEqual([KLEIN, KROMA, SCHNELL]);
    expect(catalog[2]).toMatchObject({ steps: 4 });
    expect(drawingCatalog({ ...CONFIG, catalog: JSON.stringify([{ id: 'k', recipe: 'flux2-klein-4b', models: KLEIN_MODELS }]) })[0]!.models).toEqual(KLEIN);
  });

  it("without one, is the configured model as configured, and hearth's Kroma beside another, needing review", () => {
    expect(drawingCatalog({ ...CONFIG, recipe: 'flux2-klein-4b', models: KLEIN_MODELS, kroma: { recipe: 'krea2-turbo', models: KROMA_MODELS } }).map((m) => [m.id, m.review])).toEqual([
      ['flux2-klein-4b', false],
      ['krea2-turbo', true],
    ]);
    expect(drawingCatalog({ ...CONFIG, kroma: { recipe: 'krea2-turbo', models: KROMA_MODELS } }).map((m) => [m.id, m.review])).toEqual([['krea2-turbo', false]]);
  });

  it('stops the start on a malformed catalog or a tier naming a model it lacks', () => {
    expect(() => drawingCatalog({ ...CONFIG, catalog: '{nope' })).toThrow(/isn't JSON/);
    expect(() => drawingCatalog({ ...CONFIG, catalog: '[]' })).toThrow(/list of models/);
    expect(() => drawingCatalog({ ...CONFIG, catalog: JSON.stringify([{ id: 'a', recipe: 'r', models: KLEIN }, { id: 'a', recipe: 'r', models: KLEIN }]) })).toThrow(/a twice/);
    expect(() => drawingCatalog({ ...CONFIG, catalog: JSON.stringify([{ id: 'a', recipe: 'r' }]) })).toThrow(/names no files/);
    expect(() => drawingCatalog({ ...CONFIG, catalog: JSON.stringify([{ id: 'a b', recipe: 'r', models: KLEIN }]) })).toThrow(/id must be/);
    const catalog = drawingCatalog({ ...CONFIG, catalog: CATALOG });
    expect(() => defaultTiers({ ...CONFIG, hires: { model: 'nope' } }, catalog)).toThrow(/HEARTH_DRAWING_HIRES names nope/);
  });

  it('defaults Fast to the first model for the configured users, Hi-Res to the second for admins, or off', () => {
    const catalog = drawingCatalog({ ...CONFIG, catalog: CATALOG });
    // Changes start on Fast's model when it can change pictures, for Fast's users: how they worked before their own setting.
    expect(defaultTiers({ ...CONFIG, catalog: CATALOG }, catalog)).toEqual({
      fast: { model: 'klein', users: 'admins' },
      hires: { model: 'kroma', users: 'admins' },
      edit: { model: 'klein', users: 'admins' },
    });
    expect(defaultTiers({ ...CONFIG, fast: { model: 'schnell', users: 'everyone' }, hires: { model: 'off' } }, catalog)).toEqual({
      fast: { model: 'schnell', users: 'everyone' },
      hires: { model: null, users: 'admins' },
      edit: { model: null, users: 'everyone' }, // schnell can't change pictures, so Changes starts off
    });
    expect(defaultTiers(CONFIG, drawingCatalog(CONFIG)).hires.model).toBeNull();
  });
});

describe('the two tiers', () => {
  it('give everyone Fast and admins Hi-Res by default, Fast first', () => {
    const service = serviceOn(withAll(fakeImageServer()), TIERED);
    // klein can change a picture (edits), Kroma can't.
    expect(service.tiersFor(user('user'))).toEqual([{ id: 'fast', model: 'FLUX.2 klein 4B', edits: true }]);
    expect(service.tiersFor(user('admin'))).toEqual([
      { id: 'fast', model: 'FLUX.2 klein 4B', edits: true },
      { id: 'hires', model: 'Kroma (Krea 2 turbo)' },
    ]);
    expect(service.mayUse(user('user'), 'hires')).toBe(false);
    expect(service.allowed(user('user'))).toBe(true);
  });

  it("keep a model that needs review to admins whatever the tier allows, and open a tier whose model doesn't", () => {
    const service = serviceOn(withAll(fakeImageServer()), TIERED);
    expect(service.setTiers({ hires: { users: 'everyone' } }, 'alice')).toBeUndefined();
    expect(service.mayUse(user('user'), 'hires')).toBe(false); // Kroma: review
    expect(service.setTiers({ hires: { model: 'schnell' } }, 'alice')).toBeUndefined();
    expect(ids(service.tiersFor(user('user')))).toEqual(['fast', 'hires']);
    // Kroma in Fast, open to everyone, still isn't anyone's but an admin's: a member can't draw at all.
    service.setTiers({ fast: { model: 'kroma' }, hires: { model: null } }, 'alice');
    expect(service.allowed(user('user'))).toBe(false);
    expect(ids(service.tiersFor(user('admin')))).toEqual(['fast']);
  });

  it("take an admin's changes field by field, refuse what isn't on offer, and keep only what changed", () => {
    const db = openDb(':memory:');
    const start = () => drawingService({ ...CONFIG, ...TIERED }, { fetcher: withAll(fakeImageServer()).fetcher, db })!;
    const service = start();
    expect(service.setTiers({ fast: { model: 'nope' } }, 'alice')).toMatch(/Fast needs one of the catalog's models/);
    expect(service.setTiers({ fast: { model: null } }, 'alice')).toMatch(/Fast needs/);
    expect(service.setTiers({ hires: { users: 'some' } }, 'alice')).toMatch(/admins or everyone/);
    expect(service.setTiers(null, 'alice')).toMatch(/Say what/);
    expect(storedTiers(db)).toBeUndefined();
    expect(service.setTiers({ hires: { model: 'schnell' } }, 'alice')).toBeUndefined();
    expect(JSON.parse(storedTiers(db)!.value)).toMatchObject({ hires: { model: 'schnell' }, by: 'alice' });
    // After a restart: the change, and the defaults for everything else.
    expect(start().tiers()).toEqual({ fast: { model: 'klein', users: 'everyone' }, hires: { model: 'schnell', users: 'admins' }, edit: { model: 'klein', users: 'everyone' } });
    // A stored model that's left the catalog falls back to the default.
    db.prepare("UPDATE settings SET value = ? WHERE key = 'drawing_tiers'").run(JSON.stringify({ fast: { model: 'gone' } }));
    expect(start().tiers().fast.model).toBe('klein');
  });

  it("draw with the tier's model and its own steps, Fast unless said, and refuse a tier that's off", async () => {
    const server = withAll(fakeImageServer());
    const service = serviceOn(server, TIERED);
    await service.draw(SQUARE);
    await service.draw({ ...SQUARE, tier: 'hires' });
    service.setTiers({ hires: { model: 'schnell' } }, 'alice');
    await service.draw({ ...SQUARE, tier: 'hires' });
    expect(server.submits().map((r) => [r.body!.model, r.body!.sample_params])).toEqual([
      [{ recipe: 'flux2-klein-4b', models: KLEIN }, undefined],
      [{ recipe: 'krea2-turbo', models: KROMA }, undefined],
      [{ recipe: 'flux1-schnell', models: SCHNELL }, { sample_steps: 4 }],
    ]);
    service.setTiers({ hires: { model: null } }, 'alice');
    await expect(service.draw({ ...SQUARE, tier: 'hires' })).rejects.toThrow(/Hi-Res is switched off/);
  });

  it("ask the server about the user's first tier's model, again after a change", async () => {
    const server = fakeImageServer(); // Kroma's recipe and files only
    const service = serviceOn(server, TIERED);
    expect(await service.available(user('user'))).toBe(false); // Fast: klein, missing
    service.setTiers({ fast: { model: 'kroma' } }, 'alice');
    expect(await service.available(user('admin'))).toBe(true);
  });

  it("ask about a member's own first tier when Fast isn't theirs", async () => {
    // Fast on Kroma (needs review) and Hi-Res on schnell, both for everyone: a member's first tier is Hi-Res.
    const server = fakeImageServer(); // Kroma's files; schnell's recipe, but not its VAE
    const service = serviceOn(server, { catalog: CATALOG, fast: { model: 'kroma', users: 'everyone' }, hires: { model: 'schnell', users: 'everyone' } });
    expect(ids(service.tiersFor(user('user')))).toEqual(['hires']);
    expect(await service.available(user('user'))).toBe(false);
    expect(await service.available(user('admin'))).toBe(true);
  });

  it("don't let a check asked before a change answer for the model after it", async () => {
    const server = fakeImageServer();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const slow = (async (input: string | URL | globalThis.Request, init?: RequestInit) => {
      await held;
      return server.fetcher(input, init);
    }) as typeof fetch;
    const service = drawingService({ ...CONFIG, ...TIERED }, { fetcher: slow, pollMs: 2 })!;
    const before = service.available(user('admin')); // klein: missing
    service.setTiers({ fast: { model: 'kroma' } }, 'alice');
    const after = service.available(user('admin')); // Kroma: there
    release();
    expect(await before).toBe(false);
    expect(await after).toBe(true);
    expect(await service.available(user('admin'))).toBe(true);
  });

  it('are seen and changed by admins only; a member draws Fast, is refused Hi-Res, and the tier is kept with the picture', async () => {
    const db = openDb(':memory:');
    const server = withAll(fakeImageServer());
    const ctx = setupApp({ db, drawing: drawingService({ ...CONFIG, ...TIERED }, { fetcher: server.fetcher, pollMs: 2, db })! });
    const alice = await signIn(ctx, 'alice');
    setRole(ctx.db, 'alice', 'admin');
    const bob = await signIn(ctx, 'bob');
    const me = async (cookie: string) => (await (await call(ctx.app, cookie, 'GET', '/me')).json()) as { canDraw: boolean; drawTiers: { id: string }[] };
    const draw = async (cookie: string, body: object) => call(ctx.app, cookie, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square', ...body });

    expect(await me(bob)).toMatchObject({ canDraw: true, drawTiers: [{ id: 'fast', model: 'FLUX.2 klein 4B' }] });
    expect(ids((await me(alice)).drawTiers)).toEqual(['fast', 'hires']);

    // bob: Fast by default; Hi-Res refused, by its name; a tier that isn't one, a 400.
    expect((await events(await draw(bob, {}))).find((e) => e.type === 'done')).toMatchObject({ type: 'done', tier: 'fast' });
    const refused = await draw(bob, { tier: 'hires' });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: 'Hi-Res is only for admins here.' });
    expect((await draw(bob, { tier: 'ultra' })).status).toBe(400);
    // A seed the user typed is used as typed; one that isn't a seed is refused, not quietly replaced. The card's
    // starting seed is the owner's 42, and the server takes it.
    expect(DEFAULT_SEED).toBe(42);
    expect((await events(await draw(bob, { seed: DEFAULT_SEED }))).find((e) => e.type === 'done')).toMatchObject({ type: 'done', seed: 42 });
    expect(server.submits().at(-1)!.body!.seed).toBe(42);
    expect((await events(await draw(bob, { seed: 0 }))).find((e) => e.type === 'done')).toMatchObject({ type: 'done', seed: 0 });
    for (const seed of [-1, 1.5, 2 ** 31, '42', null]) {
      const res = await draw(bob, { seed });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'A seed is a whole number from 0 to 2147483647.' });
    }
    const before = server.submits().length;
    expect((await events(await draw(bob, {}))).at(0)).toMatchObject({ type: 'start', seed: expect.any(Number) });
    expect(server.submits().length).toBe(before + 1);
    // alice: Hi-Res, kept on the reply's card with its seed.
    const { messageId } = await offered({ ...ctx, server, alice, bob });
    expect((await events(await draw(alice, { tier: 'hires', messageId, seed: 7 }))).find((e) => e.type === 'done')).toMatchObject({ type: 'done', tier: 'hires' });
    expect(getDrawing(ctx.db, userId(ctx.db, 'alice'), messageId)).toMatchObject({ state: 'drawn', seed: 7, tier: 'hires' });
    expect(server.submits().map((r) => (r.body!.model as { recipe: string }).recipe).filter((r, i, all) => all.indexOf(r) === i)).toEqual(['flux2-klein-4b', 'krea2-turbo']);
    expect((server.submits().at(-1)!.body!.model as { recipe: string }).recipe).toBe('krea2-turbo');

    // Only an admin sees or changes the tiers.
    expect((await call(ctx.app, bob, 'GET', '/drawing/tiers')).status).toBe(403);
    expect((await call(ctx.app, bob, 'PUT', '/drawing/tiers', { hires: { users: 'everyone', model: 'schnell' } })).status).toBe(403);
    expect(storedTiers(db)).toBeUndefined();
    expect(await (await call(ctx.app, alice, 'GET', '/drawing/tiers')).json()).toEqual({
      catalog: [
        { id: 'klein', label: 'FLUX.2 klein 4B', review: false, edits: true },
        { id: 'kroma', label: 'Kroma (Krea 2 turbo)', review: true, edits: false },
        { id: 'schnell', label: 'FLUX.1 schnell', review: false, edits: false },
      ],
      tiers: { fast: { model: 'klein', users: 'everyone' }, hires: { model: 'kroma', users: 'admins' }, edit: { model: 'klein', users: 'everyone' } },
    });
    expect((await call(ctx.app, alice, 'PUT', '/drawing/tiers', { fast: { model: 'nope' } })).status).toBe(400);

    // Hi-Res opened to everyone: Kroma still needs review, so bob still can't; on schnell he can.
    await call(ctx.app, alice, 'PUT', '/drawing/tiers', { hires: { users: 'everyone' } });
    expect(ids((await me(bob)).drawTiers)).toEqual(['fast']);
    expect((await draw(bob, { tier: 'hires' })).status).toBe(403);
    const opened = await call(ctx.app, alice, 'PUT', '/drawing/tiers', { hires: { model: 'schnell' } });
    expect(((await opened.json()) as { tiers: { hires: unknown } }).tiers.hires).toEqual({ model: 'schnell', users: 'everyone' });
    expect(ids((await me(bob)).drawTiers)).toEqual(['fast', 'hires']);
    expect((await events(await draw(bob, { tier: 'hires' }))).find((e) => e.type === 'done')).toMatchObject({ type: 'done', tier: 'hires' });

    // Fast on Kroma for everyone: bob can still draw Hi-Res (schnell), and Fast is refused him.
    await call(ctx.app, alice, 'PUT', '/drawing/tiers', { fast: { model: 'kroma' } });
    expect(ids((await me(bob)).drawTiers)).toEqual(['hires']);
    expect((await draw(bob, { tier: 'fast' })).status).toBe(403);
    expect((await events(await draw(bob, {}))).find((e) => e.type === 'done')).toMatchObject({ type: 'done', tier: 'hires' });
  });
});

// ── changing a picture: a photo they sent, or one drawn here ──

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]).toString('base64');
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBPVP8 ')]).toString('base64');
const CHANGE = 'Make the sky dark and stormy; keep everything else the same.';
const drawCall = (args: Record<string, unknown>) => ({ function: { name: 'draw_picture', arguments: args } });

describe('changing a picture', () => {
  it('reads an edit from the call: which picture and the change, the description standing in for a change left out', () => {
    expect(drawingFromCall(drawCall({ prompt: DESCRIPTION, edit: 'picture', change: ` ${CHANGE} ` }))).toEqual({
      prompt: DESCRIPTION,
      shape: 'square',
      edit: 'picture',
      change: CHANGE,
    });
    expect(drawingFromCall(drawCall({ prompt: DESCRIPTION, shape: 'portrait', edit: 'photo' }))).toEqual({
      prompt: DESCRIPTION,
      shape: 'portrait',
      edit: 'photo',
      change: DESCRIPTION,
    });
    // Anything but a photo or a picture is a new picture; a change alone means nothing.
    expect(drawingFromCall(drawCall({ prompt: DESCRIPTION, edit: 'video', change: CHANGE }))).toEqual({ prompt: DESCRIPTION, shape: 'square' });
    expect(drawingFromCall(drawCall({ prompt: DESCRIPTION, change: CHANGE }))).toEqual({ prompt: DESCRIPTION, shape: 'square' });
    expect(DRAWING_INSTRUCTIONS).toContain('edit ("photo" or "picture")');
  });

  it('tells the model later what it offered, and whether they changed the picture or drew a new one', () => {
    const reply: ChatMessage = { role: 'assistant', content: 'Like this?' };
    const offer = { prompt: DESCRIPTION, shape: 'landscape', edit: 'picture', change: CHANGE } as const;
    const [called, answered] = withDrawing(reply, { ...offer, state: 'offered' });
    expect(called!.tool_calls![0]!.function.arguments).toEqual({ prompt: DESCRIPTION, shape: 'landscape', edit: 'picture', change: CHANGE });
    expect(answered!.content).toBe("The card was shown under your reply; they haven't drawn it.");
    expect(withDrawing(reply, { ...offer, state: 'drawn', edited: true })[1]!.content).toBe(
      'The card was shown under your reply, and they changed the picture as asked and saw the result.',
    );
    expect(withDrawing(reply, { ...offer, state: 'drawn' })[1]!.content).toBe(
      'The card was shown under your reply, and they drew a new picture from your description instead of changing it, and saw it.',
    );
    // A plain picture reads as before.
    expect(withDrawing(reply, { prompt: DESCRIPTION, shape: 'square', state: 'drawn' })[0]!.tool_calls![0]!.function.arguments).toEqual({ prompt: DESCRIPTION, shape: 'square' });
  });

  it("reads an edit a private chat sends back, and drops what isn't one", () => {
    const base = { prompt: DESCRIPTION, shape: 'square' };
    expect(readDrawing({ ...base, state: 'drawn', edit: 'photo', change: CHANGE, edited: true, seed: 3 })).toEqual({ ...base, state: 'drawn', edit: 'photo', change: CHANGE, edited: true });
    expect(readDrawing({ ...base, state: 'offered', edit: 'photo', change: CHANGE, edited: true })).toEqual({ ...base, state: 'offered', edit: 'photo', change: CHANGE });
    expect(readDrawing({ ...base, state: 'drawn', edit: 'nope', change: CHANGE, edited: true })).toEqual({ ...base, state: 'drawn' });
    expect(readDrawing({ ...base, state: 'offered', edit: 'picture', change: 'x'.repeat(2001) })).toEqual({ ...base, state: 'offered', edit: 'picture', change: DESCRIPTION });
    expect(readDrawing({ ...base, state: 'offered', edit: 'picture', change: 7 })).toEqual({ ...base, state: 'offered', edit: 'picture', change: DESCRIPTION });
  });

  it('knows which models change pictures: klein by its recipe, not Kroma, and a catalog entry saying otherwise', () => {
    expect(drawingCatalog({ ...CONFIG, catalog: CATALOG }).map((m) => [m.id, m.edits])).toEqual([
      ['klein', true],
      ['kroma', false],
      ['schnell', false],
    ]);
    const said = JSON.stringify([
      { id: 'klein', recipe: 'flux2-klein-4b', models: KLEIN, edits: false },
      { id: 'schnell', recipe: 'flux1-schnell', models: SCHNELL, edits: true },
    ]);
    expect(drawingCatalog({ ...CONFIG, catalog: said }).map((m) => m.edits)).toEqual([false, true]);
    // Without a catalog: the configured model by its recipe, and hearth's Kroma beside it can't.
    expect(drawingCatalog({ ...CONFIG, recipe: 'flux2-klein-4b', models: KLEIN_MODELS, kroma: { recipe: 'krea2-turbo', models: KROMA_MODELS } }).map((m) => m.edits)).toEqual([true, false]);
  });

  it('sends the picture to change, with the change, to the Changes model whatever the tier, and refuses with Changes off', async () => {
    const server = withAll(fakeImageServer());
    const service = serviceOn(server, TIERED);
    expect(await service.draw({ ...SQUARE, prompt: CHANGE, source: JPEG })).toBe(PNG);
    expect(server.submits()[0]!.body).toMatchObject({ prompt: CHANGE, ref_images: [JPEG], model: { recipe: 'flux2-klein-4b', models: KLEIN } });
    await service.draw(SQUARE);
    expect(server.submits()[1]!.body).not.toHaveProperty('ref_images');
    // Hi-Res is Kroma, which can't change pictures: a change still goes to Changes' klein.
    await service.draw({ ...SQUARE, source: JPEG, tier: 'hires' });
    expect(server.submits()[2]!.body).toMatchObject({ ref_images: [JPEG], model: { recipe: 'flux2-klein-4b' } });
    expect(service.setTiers({ edit: { model: null } }, 'alice')).toBeUndefined();
    await expect(service.draw({ ...SQUARE, source: JPEG })).rejects.toThrow('Changes is switched off.');
    expect(server.submits()).toHaveLength(3);
  });

  async function tiered() {
    const server = withAll(fakeImageServer());
    const ctx = setupApp({ drawing: drawingService({ ...CONFIG, ...TIERED }, { fetcher: server.fetcher, pollMs: 2 })! });
    const alice = await signIn(ctx, 'alice');
    setRole(ctx.db, 'alice', 'admin');
    const bob = await signIn(ctx, 'bob');
    const draw = async (cookie: string, body: object) => call(ctx.app, cookie, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square', ...body });
    return { ...ctx, server, alice, bob, draw };
  }

  it("changes the reply's picture with Fast and records it; drawing it new afterwards keeps the offer", async () => {
    const ctx = await tiered();
    const bobId = userId(ctx.db, 'bob');
    const chat = await newChat(ctx.app, ctx.bob);
    ctx.model.draws = [{ prompt: DESCRIPTION, edit: 'picture', change: CHANGE }];
    ctx.model.reply = ['Darker sky, coming up.'];
    const offer = await say(ctx.app, ctx.bob, chat, 'Make the sky darker?');
    expect(offer.find((e) => e.type === 'drawing')).toEqual({ type: 'drawing', prompt: DESCRIPTION, shape: 'square', edit: 'picture', change: CHANGE });
    const messageId = (await messagesOf(ctx.app, ctx.bob, chat)).at(-1)!.id;
    expect(getDrawing(ctx.db, bobId, messageId)).toEqual({ prompt: DESCRIPTION, shape: 'square', state: 'offered', edit: 'picture', change: CHANGE });

    // Changed: with Fast whatever tier the card asks for, the picture and the card's change sent, never kept.
    const changed = await events(await ctx.draw(ctx.bob, { shape: 'landscape', messageId, seed: 42, source: JPEG, change: 'Make it night.', tier: 'hires' }));
    expect(changed.find((e) => e.type === 'done')).toEqual({ type: 'done', image: PNG, seed: 42, width: 1024, height: 768, tier: 'fast', edited: true });
    expect(ctx.server.submits().at(-1)!.body).toMatchObject({ prompt: 'Make it night.', ref_images: [JPEG], width: 1024, height: 768, seed: 42, model: { recipe: 'flux2-klein-4b' } });
    expect(getDrawing(ctx.db, bobId, messageId)).toEqual({
      prompt: DESCRIPTION,
      shape: 'landscape',
      state: 'drawn',
      seed: 42,
      tier: 'fast',
      edit: 'picture',
      change: 'Make it night.',
      edited: true,
      seen: ctx.model.description,
    });
    expect(JSON.stringify(ctx.db.prepare('SELECT * FROM messages').all())).not.toContain(JPEG);

    // Drawn new from the description instead: the offer stays an offer to change, no longer edited.
    const fresh = await events(await ctx.draw(ctx.bob, { messageId, seed: 7 }));
    expect(fresh.find((e) => e.type === 'done')).toEqual({ type: 'done', image: PNG, seed: 7, width: 1024, height: 1024, tier: 'fast' });
    expect(ctx.server.submits().at(-1)!.body).not.toHaveProperty('ref_images');
    expect(ctx.server.submits().at(-1)!.body).toMatchObject({ prompt: DESCRIPTION });
    expect(getDrawing(ctx.db, bobId, messageId)).toEqual({ prompt: DESCRIPTION, shape: 'square', state: 'drawn', seed: 7, tier: 'fast', edit: 'picture', change: 'Make it night.', seen: ctx.model.description });

    // The next reply's prompt says what became of it.
    ctx.model.reply = ['Nice.'];
    await say(ctx.app, ctx.bob, chat, 'Thanks!');
    expect(JSON.stringify(ctx.model.calls.at(-1))).toContain('they drew a new picture from your description instead of changing it');
  });

  it("refuses a picture that isn't PNG or JPEG, one too big, a missing change, and a change nobody may make", async () => {
    const ctx = await tiered();
    const refused = async (cookie: string, body: object, status: number, error: string) => {
      const res = await ctx.draw(cookie, body);
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ error });
    };
    const notImage = 'The picture to change must be a PNG or JPEG image.';
    await refused(ctx.bob, { source: 'not base64!', change: CHANGE }, 400, notImage);
    await refused(ctx.bob, { source: WEBP, change: CHANGE }, 400, notImage);
    await refused(ctx.bob, { source: Buffer.from('GIF89a....').toString('base64'), change: CHANGE }, 400, notImage);
    await refused(ctx.bob, { source: 42, change: CHANGE }, 400, notImage);
    const big = Buffer.concat([Buffer.from(JPEG, 'base64'), Buffer.alloc(3_000_000)]).toString('base64');
    await refused(ctx.bob, { source: big, change: CHANGE }, 400, 'The picture to change must be under 3 MB.');
    await refused(ctx.bob, { source: JPEG }, 400, 'Say what to change in 1 to 2000 characters.');
    await refused(ctx.bob, { source: JPEG, change: '  ' }, 400, 'Say what to change in 1 to 2000 characters.');
    // Changes off: nothing to change pictures with, even for an admin, who can still draw it new.
    await call(ctx.app, ctx.alice, 'PUT', '/drawing/tiers', { edit: { model: null } });
    await refused(ctx.alice, { source: JPEG, change: CHANGE }, 403, 'Changing pictures is switched off.');
    // Changes for admins only: a member can't change one, though Fast is still theirs.
    await call(ctx.app, ctx.alice, 'PUT', '/drawing/tiers', { edit: { model: 'klein', users: 'admins' } });
    await refused(ctx.bob, { source: JPEG, change: CHANGE }, 403, 'Changing pictures is only for admins here.');
    expect(ctx.server.submits()).toHaveLength(0);
    expect((await events(await ctx.draw(ctx.alice, { source: JPEG, change: CHANGE }))).find((e) => e.type === 'done')).toMatchObject({ type: 'done', edited: true });
  });
});

describe('the note that a drawn picture is on their screen', () => {
  const reply: ChatMessage = { role: 'assistant', content: 'Here it is.' };
  const asked: ChatMessage = { role: 'user', content: 'Now make the sky darker.' };
  const card = (d: Partial<Parameters<typeof withDrawing>[1]> & { state: 'offered' | 'drawn' | 'declined' }) =>
    withDrawing(reply, { prompt: DESCRIPTION, shape: 'square', ...d });

  it("is there when the chat's latest card was drawn, changed or drawn new, and not otherwise", () => {
    const note = editNote('Sam', [...card({ state: 'drawn' }), asked]);
    expect(note).toContain("The last picture you drew for Sam is on their screen.");
    expect(note).toContain('edit "picture", change (one short sentence');
    expect(editNote('Sam', [...card({ state: 'drawn', edit: 'picture', change: CHANGE, edited: true }), asked])).toBe(note);
    expect(editNote('Sam', [...card({ state: 'drawn', edit: 'picture', change: CHANGE }), asked])).toBe(note);
    expect(editNote('Sam', [...card({ state: 'offered' }), asked])).toBe('');
    expect(editNote('Sam', [...card({ state: 'declined' }), asked])).toBe('');
    expect(editNote('Sam', [reply, asked])).toBe('');
    // The latest card decides: a drawn picture followed by a card they turned down gets no note.
    expect(editNote('Sam', [...card({ state: 'drawn' }), asked, ...card({ state: 'declined' }), asked])).toBe('');
    expect(editNote('Sam', [...card({ state: 'declined' }), asked, ...card({ state: 'drawn' }), asked])).toBe(note);
  });

  it('rides on the newest message of a chat whose picture was drawn, only while the tool is offered', async () => {
    const ctx = await setup();
    const { id, messageId } = await offered(ctx);
    await events(await call(ctx.app, ctx.alice, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square', messageId }));
    ctx.model.reply = ['Darker it is.'];
    await say(ctx.app, ctx.alice, id, 'Now make the sky darker.');
    const prompt = ctx.model.calls.at(-1)!;
    expect(prompt.at(-1)!.content).toContain('is on their screen');
    expect(prompt.at(-1)!.content).toContain('Now make the sky darker.');
    // Only the newest message carries it: the one before reads as it was.
    expect(prompt.filter((m) => m.content.includes('is on their screen'))).toHaveLength(1);
  });

  it("isn't there for someone who can no longer draw (no tool, nothing to call)", async () => {
    const ctx = await setup({ users: 'everyone' });
    const chat = await newChat(ctx.app, ctx.bob);
    ctx.model.draws = [{ prompt: DESCRIPTION }];
    ctx.model.reply = ['Here is what I would draw.'];
    await say(ctx.app, ctx.bob, chat, 'Draw me a lighthouse?');
    const messageId = (await messagesOf(ctx.app, ctx.bob, chat)).at(-1)!.id;
    await events(await call(ctx.app, ctx.bob, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square', messageId }));
    ctx.model.reply = ['Sure.'];
    await say(ctx.app, ctx.bob, chat, 'Now make the sky darker.');
    expect(ctx.model.calls.at(-1)!.at(-1)!.content).toContain('is on their screen');
    await call(ctx.app, ctx.alice, 'PUT', '/drawing/tiers', { fast: { users: 'admins' } });
    await say(ctx.app, ctx.bob, chat, 'Darker still?');
    expect(ctx.model.calls.at(-1)!.at(-1)!.content).not.toContain('is on their screen');
  });
});

describe('looking at a finished picture', () => {
  it('looks at every picture once it is drawn, keeps what it saw as text, and reads it back later', async () => {
    const ctx = await setup();
    const { id, messageId } = await offered(ctx);
    ctx.model.description = 'A red lighthouse on dark rocks at sunset; no waves are visible.';
    const before = ctx.model.calls.length;
    const list = await events(await call(ctx.app, ctx.alice, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square', messageId }));
    expect(list.map((e) => e.type)).toEqual(['start', 'progress', 'done', 'seen']);
    expect(list.at(-1)).toEqual({ type: 'seen', seen: ctx.model.description });
    // The picture went to the model with what it was drawn from; no comment asked, so no reply-priority call.
    const asked = ctx.model.describeCalls.at(-1)!;
    expect(asked).toHaveLength(1);
    expect(asked[0]!.images).toEqual([PNG]);
    expect(asked[0]!.content).toContain(`«${DESCRIPTION}»`);
    expect(ctx.model.calls.length).toBe(before);
    expect(getDrawing(ctx.db, userId(ctx.db, 'alice'), messageId)).toMatchObject({ state: 'drawn', seen: ctx.model.description });
    expect(getDrawing(ctx.db, userId(ctx.db, 'alice'), messageId)).not.toHaveProperty('comment');
    // Only the text is kept, never the picture.
    expect(JSON.stringify(ctx.db.prepare('SELECT * FROM messages').all())).not.toContain(PNG);
    ctx.model.reply = ['Glad you like it.'];
    await say(ctx.app, ctx.alice, id, 'Thanks!');
    const answer = ctx.model.calls.at(-1)!.find((m) => m.role === 'tool')!;
    expect(answer.content).toContain(`You looked at the picture. It shows: ${ctx.model.description}`);
  });

  it("comments when the card asks, in the assistant's own voice with the picture, and keeps it beside what it saw", async () => {
    const ctx = await setup();
    const { id, messageId } = await offered(ctx);
    ctx.model.reply = ['The sunset ', 'came out lovely, ', 'though the waves are missing.'];
    const list = await events(await call(ctx.app, ctx.alice, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square', messageId, comment: true }));
    expect(list.map((e) => e.type)).toEqual(['start', 'progress', 'done', 'comment', 'comment', 'comment', 'seen']);
    const comment = 'The sunset came out lovely, though the waves are missing.';
    expect(list.at(-1)).toEqual({ type: 'seen', seen: ctx.model.description, comment });
    const sent = ctx.model.calls.at(-1)!;
    expect(sent[0]).toEqual({ role: 'system', content: 'You are hearth.' });
    expect(sent[1]!.images).toEqual([PNG]);
    // Written from what it saw, never from what was asked (the request alone made it see what wasn't there).
    expect(sent[1]!.content).toContain(`it shows: ${ctx.model.description}`);
    expect(sent[1]!.content).not.toContain(DESCRIPTION);
    expect(getDrawing(ctx.db, userId(ctx.db, 'alice'), messageId)).toMatchObject({ seen: ctx.model.description, comment });
    ctx.model.reply = ['Ha, fair.'];
    await say(ctx.app, ctx.alice, id, 'True!');
    expect(ctx.model.calls.at(-1)!.find((m) => m.role === 'tool')!.content).toContain(`\nYou told them: ${comment}`);
  });

  it('cuts a long comment short, and a failed look leaves the picture as it was', async () => {
    const ctx = await setup();
    const { messageId } = await offered(ctx);
    ctx.model.reply = Array.from({ length: 40 }, () => 'This is twenty chars');
    ctx.model.description = new Error('The model returned an empty image description.');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const list = await events(await call(ctx.app, ctx.alice, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square', messageId, comment: true }));
    errors.mockRestore();
    const said = list.filter((e) => e.type === 'comment').map((e) => e.text).join('');
    expect(said.length).toBeLessThanOrEqual(600);
    expect(said.length).toBeGreaterThan(500);
    expect(list.find((e) => e.type === 'done')).toMatchObject({ image: PNG });
    expect(list.at(-1)).toEqual({ type: 'seen', comment: said });
    // With nothing seen, it still comments, on the picture alone and still not on the request.
    expect(ctx.model.calls.at(-1)![1]!.content).not.toContain('it shows');
    expect(ctx.model.calls.at(-1)![1]!.content).not.toContain(DESCRIPTION);
    const kept = getDrawing(ctx.db, userId(ctx.db, 'alice'), messageId)!;
    expect(kept).not.toHaveProperty('seen');
    expect(kept.comment).toBe(said);
  });

  it("never puts an older picture's look on a newer picture, or on someone else's", async () => {
    const ctx = await setup();
    const { messageId } = await offered(ctx);
    await events(await call(ctx.app, ctx.alice, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square', messageId, seed: 5 }));
    const alice = userId(ctx.db, 'alice');
    expect(getDrawing(ctx.db, alice, messageId)).toMatchObject({ seed: 5, seen: ctx.model.description });
    saveLook(ctx.db, alice, messageId, 6, { seen: 'the older picture', comment: 'old' });
    expect(getDrawing(ctx.db, alice, messageId)).toMatchObject({ seen: ctx.model.description });
    expect(getDrawing(ctx.db, alice, messageId)).not.toHaveProperty('comment');
    saveLook(ctx.db, userId(ctx.db, 'bob'), messageId, 5, { seen: "someone else's" });
    expect(getDrawing(ctx.db, alice, messageId)).toMatchObject({ seen: ctx.model.description });
    saveLook(ctx.db, alice, messageId, 5, { seen: 'this one', comment: 'nice' });
    expect(getDrawing(ctx.db, alice, messageId)).toMatchObject({ seen: 'this one', comment: 'nice' });
  });

  it('gives a private chat what it saw and said, keeps nothing, and reads them back from the page', async () => {
    const ctx = await setup();
    ctx.model.reply = ['Lovely colours.'];
    const list = await events(await call(ctx.app, ctx.alice, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square', comment: true }));
    expect(list.at(-1)).toEqual({ type: 'seen', seen: ctx.model.description, comment: 'Lovely colours.' });
    expect(ctx.db.prepare('SELECT count(*) AS n FROM messages').get()).toEqual({ n: 0 });
    expect(readDrawing({ prompt: DESCRIPTION, shape: 'square', state: 'drawn', seen: 'A lighthouse.', comment: 'Lovely.' })).toEqual({
      prompt: DESCRIPTION,
      shape: 'square',
      state: 'drawn',
      seen: 'A lighthouse.',
      comment: 'Lovely.',
    });
    // Only on a drawn picture, and not past their limits.
    expect(readDrawing({ prompt: DESCRIPTION, shape: 'square', state: 'offered', seen: 'A lighthouse.' })).toEqual({ prompt: DESCRIPTION, shape: 'square', state: 'offered' });
    expect(readDrawing({ prompt: DESCRIPTION, shape: 'square', state: 'drawn', seen: 'x'.repeat(1201), comment: 'y'.repeat(601) })).toEqual({ prompt: DESCRIPTION, shape: 'square', state: 'drawn' });
  });

  it('still tells the model a drawn picture is on screen when what it saw rides on the outcome', () => {
    const reply: ChatMessage = { role: 'assistant', content: 'Here it is.' };
    const history = [...withDrawing(reply, { prompt: DESCRIPTION, shape: 'square', state: 'drawn', seen: 'A lighthouse.', comment: 'Nice.' }), { role: 'user', content: 'Darker?' } as ChatMessage];
    expect(editNote('Sam', history)).toContain('is on their screen');
  });
});

// ── FLUX.3 Image Klein, and the model that changes pictures (Changes) ──

describe('FLUX.3 Image Klein and Changes', () => {
  const FLUX3 = { diffusion_model: 'diffusion_models/flux-3-image-klein-Q8_0.gguf', llm: 'text_encoders/qwen.gguf', vae: 'vae/flux2.safetensors' };
  /** The owner's catalog with FLUX.3 added, as its GitOps values have it. */
  const WITH_FLUX3 = JSON.stringify([...(JSON.parse(CATALOG) as object[]), { id: 'flux3', label: 'FLUX.3 Image Klein', recipe: 'flux3-klein', models: FLUX3 }]);
  const withFlux3 = (server: ReturnType<typeof fakeImageServer>) => {
    withAll(server);
    server.recipes.push('flux3-klein');
    server.files.push(...Object.values(FLUX3));
    return server;
  };
  const OPEN_FAST: Partial<DrawingConfig> = { catalog: WITH_FLUX3, fast: { users: 'everyone' } };

  it("is in hearth's own catalog after Kroma, open and able to change pictures, and no tier's default", () => {
    const own = { ...CONFIG, recipe: 'flux2-klein-4b', models: KLEIN_MODELS, kroma: { recipe: 'krea2-turbo', models: KROMA_MODELS }, flux3: config.drawing.flux3 };
    const catalog = drawingCatalog(own);
    expect(catalog.map((m) => [m.id, m.label, m.review, m.edits])).toEqual([
      ['flux2-klein-4b', 'FLUX.2 klein 4B', false, true],
      ['krea2-turbo', 'Kroma (Krea 2 turbo)', true, false],
      ['flux3-klein', 'FLUX.3 Image Klein', false, true],
    ]);
    expect(catalog[2]!.models).toEqual({
      diffusion_model: 'diffusion_models/flux-3-image-klein-Q8_0.gguf',
      llm: 'text_encoders/Qwen3VL-4B-Instruct-Q8_0.gguf',
      vae: 'vae/flux2-vae.safetensors',
    });
    expect(defaultTiers(own, catalog)).toEqual({
      fast: { model: 'flux2-klein-4b', users: 'admins' },
      hires: { model: 'krea2-turbo', users: 'admins' },
      edit: { model: 'flux2-klein-4b', users: 'admins' },
    });
    // Configured as the model itself, it's listed once.
    expect(drawingCatalog({ ...own, ...config.drawing.flux3 }).map((m) => m.id)).toEqual(['flux3-klein', 'krea2-turbo']);
    // In a catalog of one's own, its recipe says it changes pictures.
    expect(drawingCatalog({ ...CONFIG, catalog: WITH_FLUX3 }).at(-1)).toMatchObject({ id: 'flux3', edits: true, review: false });
  });

  it('takes a Changes model only if it can change pictures, or none; HEARTH_DRAWING_EDIT the same', () => {
    const service = serviceOn(withFlux3(fakeImageServer()), OPEN_FAST);
    expect(service.setTiers({ edit: { model: 'kroma' } }, 'alice')).toBe("Changes needs one of the catalog's models that can change pictures, or none.");
    expect(service.setTiers({ edit: { model: 'nope' } }, 'alice')).toMatch(/^Changes needs/);
    expect(service.setTiers({ edit: { users: 'some' } }, 'alice')).toMatch(/admins or everyone/);
    expect(service.setTiers({ edit: { model: 'flux3', users: 'admins' } }, 'alice')).toBeUndefined();
    expect(service.tiers()).toMatchObject({ fast: { model: 'klein' }, edit: { model: 'flux3', users: 'admins' } });
    expect(service.setTiers({ edit: { model: null } }, 'alice')).toBeUndefined();
    expect(service.tiers().edit.model).toBeNull();
    // Off isn't a choice for Fast, still.
    expect(service.setTiers({ fast: { model: null } }, 'alice')).toMatch(/^Fast needs/);
    const catalog = drawingCatalog({ ...CONFIG, catalog: WITH_FLUX3 });
    expect(defaultTiers({ ...CONFIG, catalog: WITH_FLUX3, edit: { model: 'flux3', users: 'everyone' } }, catalog).edit).toEqual({ model: 'flux3', users: 'everyone' });
    expect(defaultTiers({ ...CONFIG, catalog: WITH_FLUX3, edit: { model: 'off' } }, catalog).edit).toEqual({ model: null, users: 'admins' });
    expect(() => defaultTiers({ ...CONFIG, catalog: WITH_FLUX3, edit: { model: 'kroma' } }, catalog)).toThrow("HEARTH_DRAWING_EDIT names kroma, which can't change pictures.");
    expect(() => defaultTiers({ ...CONFIG, catalog: WITH_FLUX3, edit: { model: 'nope' } }, catalog)).toThrow(/HEARTH_DRAWING_EDIT names nope/);
  });

  it("drops a stored Changes model that can't change pictures any more, keeping its users", () => {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('drawing_tiers', ?, datetime('now'))").run(
      JSON.stringify({ edit: { model: 'schnell', users: 'everyone' } }),
    );
    const service = drawingService({ ...CONFIG, catalog: WITH_FLUX3 }, { fetcher: withFlux3(fakeImageServer()).fetcher, db })!;
    expect(service.tiers().edit).toEqual({ model: 'klein', users: 'everyone' });
  });

  it('says who may change pictures and with what: everyone, admins only, or nobody', () => {
    const service = serviceOn(withFlux3(fakeImageServer()), OPEN_FAST);
    expect(service.editFor(user('user'))).toBe('FLUX.2 klein 4B');
    service.setTiers({ edit: { model: 'flux3' } }, 'alice');
    expect(service.editFor(user('user'))).toBe('FLUX.3 Image Klein');
    expect(service.mayUse(user('user'), 'edit')).toBe(true);
    service.setTiers({ edit: { users: 'admins' } }, 'alice');
    expect(service.editFor(user('user'))).toBeUndefined();
    expect(service.mayUse(user('user'), 'edit')).toBe(false);
    expect(service.editFor(user('admin'))).toBe('FLUX.3 Image Klein');
    // Changes on its own doesn't let anyone draw: a member with no tier can't, whatever Changes allows.
    service.setTiers({ fast: { model: 'kroma' }, hires: { model: null }, edit: { users: 'everyone' } }, 'alice');
    expect(service.allowed(user('user'))).toBe(false);
    service.setTiers({ edit: { model: null } }, 'alice');
    expect(service.editFor(user('admin'))).toBeUndefined();
  });

  it('keeps a model that needs review to admins as Changes too', () => {
    const reviewed = JSON.stringify([
      { id: 'klein', recipe: 'flux2-klein-4b', models: KLEIN },
      { id: 'checked', recipe: 'flux3-klein', models: FLUX3, review: true },
    ]);
    const service = serviceOn(withFlux3(fakeImageServer()), { catalog: reviewed, fast: { users: 'everyone' } });
    expect(service.setTiers({ edit: { model: 'checked', users: 'everyone' } }, 'alice')).toBeUndefined();
    expect(service.editFor(user('user'))).toBeUndefined();
    expect(service.editFor(user('admin'))).toBe('FLUX.3 Image Klein');
  });

  it("through the routes: an admin picks FLUX.3 for Changes or Hi-Res and opens it to everyone, and a member's pictures go to it", async () => {
    const server = withFlux3(fakeImageServer());
    const ctx = setupApp({ drawing: drawingService({ ...CONFIG, ...OPEN_FAST }, { fetcher: server.fetcher, pollMs: 2 })! });
    const alice = await signIn(ctx, 'alice');
    setRole(ctx.db, 'alice', 'admin');
    const bob = await signIn(ctx, 'bob');
    const draw = (body: object) => call(ctx.app, bob, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square', ...body });
    const me = async () => (await call(ctx.app, bob, 'GET', '/me')).json();
    const tiers = (change: object) => call(ctx.app, alice, 'PUT', '/drawing/tiers', change);
    expect((await (await call(ctx.app, alice, 'GET', '/drawing/tiers')).json()).catalog.at(-1)).toEqual({ id: 'flux3', label: 'FLUX.3 Image Klein', review: false, edits: true });
    expect((await me()).drawEdit).toBe('FLUX.2 klein 4B');

    expect((await tiers({ edit: { model: 'flux3' } })).status).toBe(200);
    expect((await me()).drawEdit).toBe('FLUX.3 Image Klein');
    expect((await events(await draw({ source: JPEG, change: CHANGE }))).find((e) => e.type === 'done')).toMatchObject({ type: 'done', edited: true });
    expect(server.submits().at(-1)!.body).toMatchObject({ prompt: CHANGE, ref_images: [JPEG], model: { recipe: 'flux3-klein', models: FLUX3 } });
    expect((await tiers({ edit: { model: 'kroma' } })).status).toBe(400);

    expect((await tiers({ hires: { model: 'flux3', users: 'everyone' } })).status).toBe(200);
    expect((await me()).drawTiers).toEqual([
      { id: 'fast', model: 'FLUX.2 klein 4B', edits: true },
      { id: 'hires', model: 'FLUX.3 Image Klein', edits: true },
    ]);
    await events(await draw({ tier: 'hires' }));
    expect(server.submits().at(-1)!.body).toMatchObject({ model: { recipe: 'flux3-klein' } });
    expect(server.submits().at(-1)!.body).not.toHaveProperty('ref_images');

    // Back to admins only: his Hi-Res is refused, and so is his Change it.
    await tiers({ hires: { users: 'admins' }, edit: { users: 'admins' } });
    const before = server.submits().length;
    expect((await draw({ tier: 'hires' })).status).toBe(403);
    expect((await draw({ source: JPEG, change: CHANGE })).status).toBe(403);
    expect(server.submits()).toHaveLength(before);
    expect((await me()).drawEdit).toBeUndefined();
  });
});

describe('the image server setups', () => {
  /** Each model set's files, as the Windows setup's catalog lists them (`kroma = @( @{ File = '…' } … )`). */
  const winSets = (text: string) =>
    Object.fromEntries(
      [...text.matchAll(/^ {2}(\w+) = @\(\n([\s\S]*?)\n {2}\)/gm)].map(([, set, body]) => [
        set,
        [...body!.matchAll(/File = '([^']+)'/g)].map(([, file]) => file!.replace(/\\/g, '/')),
      ]),
    );
  /** The same from the Linux setup's `'set|file|size|sha|url'` lines. */
  const linuxSets = (text: string) => {
    const sets: Record<string, string[]> = {};
    for (const [, set, file] of text.matchAll(/^ {2}'(\w+)\|([^|]+)\|/gm)) (sets[set!] ??= []).push(file!);
    return sets;
  };

  it("download every file of hearth's own Kroma and FLUX.3 in their sets, on both systems", () => {
    const win = winSets(fs.readFileSync('sd.cpp/win/setup-sd-cpp.ps1', 'utf8'));
    const linux = linuxSets(fs.readFileSync('sd.cpp/linux/setup-sd-cpp.sh', 'utf8'));
    expect(Object.keys(win)).toEqual(['kroma', 'klein', 'flux3']);
    expect(Object.keys(linux)).toEqual(['kroma', 'klein', 'flux3']);
    for (const [set, m] of [['kroma', config.drawing.kroma], ['flux3', config.drawing.flux3]] as const) {
      const files = Object.values(parseDrawingModels(m.models)).sort();
      expect(win[set]!.slice().sort(), `Windows ${set}`).toEqual(files);
      expect(linux[set]!.slice().sort(), `Linux ${set}`).toEqual(files);
    }
    // And klein's, as the owner's catalog names it.
    expect(win.klein!.slice().sort()).toEqual(['diffusion_models/flux-2-klein-4b-Q8_0.gguf', 'text_encoders/Qwen3-4B-Q8_0.gguf', 'vae/flux2-vae.safetensors']);
    expect(linux.klein).toEqual(win.klein);
  });
});

// ── LoRAs: a catalog model's own, ticked per picture on the card ──

/** A made-up character LoRA and a style one at 0.6, on Kroma; klein has none. */
const LORA_CATALOG = JSON.stringify([
  { id: 'klein', label: 'FLUX.2 klein 4B', recipe: 'flux2-klein-4b', models: KLEIN },
  {
    id: 'kroma',
    recipe: 'krea2-turbo',
    models: KROMA,
    review: true,
    loras: [
      { name: 'mossy', label: 'Mossy', path: 'mossy_v1_s1500.safetensors', trigger: '  mossy creature ' },
      { name: 'ink', path: 'styles/ink.safetensors', strength: 0.6 },
    ],
  },
]);
const LORA_TIERED: Partial<DrawingConfig> = { catalog: LORA_CATALOG, fast: { users: 'everyone' } };
/** A server with every catalog model and both LoRA files. */
const withLoras = (server: ReturnType<typeof fakeImageServer>) => {
  withAll(server).loras.push('mossy_v1_s1500.safetensors', 'styles/ink.safetensors');
  return server;
};
const loraCalls = (server: ReturnType<typeof fakeImageServer>) => server.requests.filter((r) => r.url.endsWith('/sdapi/v1/loras')).length;

describe('LoRAs', () => {
  it('are read from a catalog entry: a label from the name, strength 1 and no trigger unless given', () => {
    const kroma = drawingCatalog({ ...CONFIG, catalog: LORA_CATALOG })[1]!;
    expect(kroma.loras).toEqual([
      { name: 'mossy', label: 'Mossy', path: 'mossy_v1_s1500.safetensors', strength: 1, trigger: 'mossy creature' },
      { name: 'ink', label: 'ink', path: 'styles/ink.safetensors', strength: 0.6 },
    ]);
    expect(drawingCatalog({ ...CONFIG, catalog: LORA_CATALOG })[0]).not.toHaveProperty('loras');
    // hearth's own catalog (no HEARTH_DRAWING_CATALOG) has none.
    expect(drawingCatalog(CONFIG).every((m) => !m.loras)).toBe(true);
  });

  it('stop the start when malformed, as the rest of the catalog does', () => {
    const one = (loras: unknown) => () => drawingCatalog({ ...CONFIG, catalog: JSON.stringify([{ id: 'k', recipe: 'krea2-turbo', models: KROMA, loras }]) });
    expect(one({ name: 'a', path: 'a.safetensors' })).toThrow(/loras must be a list/);
    expect(one(['a'])).toThrow(/LoRA 1 isn't an object/);
    expect(one([{ name: 'a b', path: 'a.safetensors' }])).toThrow(/name must be a word/);
    expect(one([{ name: 'a' }])).toThrow(/\(a\) names no file/);
    expect(one([{ name: 'a', path: '  ' }])).toThrow(/names no file/);
    expect(one([{ name: 'a', path: 'a.safetensors', strength: 2.5 }])).toThrow(/strength must be a number from 0 to 2/);
    expect(one([{ name: 'a', path: 'a.safetensors', strength: -0.1 }])).toThrow(/strength/);
    expect(one([{ name: 'a', path: 'a.safetensors', strength: '1' }])).toThrow(/strength/);
    expect(one([{ name: 'a', path: 'a.safetensors', trigger: 7 }])).toThrow(/trigger must be some words/);
    expect(one([{ name: 'a', path: 'a.safetensors' }, { name: 'a', path: 'b.safetensors' }])).toThrow(/names the LoRA a twice/);
    expect(one([{ name: 'a', path: 'a.safetensors', strength: 0 }, { name: 'b', path: 'b.safetensors', strength: 2 }])).not.toThrow();
  });

  it("put the trigger words at the description's start once, and take off only those", () => {
    expect(withTrigger('A woman reading in a garden.', 'mossy creature')).toBe('mossy creature, A woman reading in a garden.');
    expect(withTrigger('A Mossy Creature reading in a garden.', 'mossy creature')).toBe('A Mossy Creature reading in a garden.');
    expect(withTrigger('   ', 'mossy creature')).toBe('mossy creature');
    expect(withTrigger('A garden.', undefined)).toBe('A garden.');
    expect(withTrigger('A garden.', '  ')).toBe('A garden.');
    expect(withoutTrigger('mossy creature, A woman reading in a garden.', 'mossy creature')).toBe('A woman reading in a garden.');
    expect(withoutTrigger('Mossy Creature, a garden.', 'mossy creature')).toBe('a garden.');
    expect(withoutTrigger('mossy creature', 'mossy creature')).toBe('');
    // Words they wrote themselves, elsewhere, stay.
    expect(withoutTrigger('A garden with a mossy creature, at dusk.', 'mossy creature')).toBe('A garden with a mossy creature, at dusk.');
    expect(withoutTrigger(withTrigger('A garden.', 'mossy creature'), 'mossy creature')).toBe('A garden.');
  });

  it("reach the card with each tier: name, label and trigger, never the file or its strength", () => {
    const service = serviceOn(withLoras(fakeImageServer()), LORA_TIERED);
    expect(service.tiersFor(user('admin'))).toEqual([
      { id: 'fast', model: 'FLUX.2 klein 4B', edits: true },
      {
        id: 'hires',
        model: 'Kroma (Krea 2 turbo)',
        loras: [
          { name: 'mossy', label: 'Mossy', trigger: 'mossy creature' },
          { name: 'ink', label: 'ink' },
        ],
      },
    ]);
    expect(service.tiersFor(user('user'))).toEqual([{ id: 'fast', model: 'FLUX.2 klein 4B', edits: true }]);
  });

  it('are sent with the picture at their strength, with the trigger words added, only when ticked', async () => {
    const server = withLoras(fakeImageServer());
    const service = serviceOn(server, LORA_TIERED);
    await service.draw({ ...SQUARE, tier: 'hires', prompt: 'A woman reading.', loras: ['mossy', 'ink'] });
    await service.draw({ ...SQUARE, tier: 'hires', prompt: 'mossy creature in the rain.', loras: ['mossy'] });
    await service.draw({ ...SQUARE, tier: 'hires', prompt: 'A cat.' });
    expect(server.submits().map((r) => [r.body!.prompt, r.body!.lora])).toEqual([
      [
        'mossy creature, A woman reading.',
        [
          { path: 'mossy_v1_s1500.safetensors', multiplier: 1 },
          { path: 'styles/ink.safetensors', multiplier: 0.6 },
        ],
      ],
      ['mossy creature in the rain.', [{ path: 'mossy_v1_s1500.safetensors', multiplier: 1 }]],
      ['A cat.', undefined],
    ]);
    await expect(service.draw({ ...SQUARE, tier: 'hires', loras: ['nope'] })).rejects.toThrow(/Kroma \(Krea 2 turbo\) has no LoRA called nope/);
    await expect(service.draw({ ...SQUARE, loras: ['mossy'] })).rejects.toThrow(/FLUX.2 klein 4B has no LoRA called mossy/);
    await expect(service.draw({ ...SQUARE, source: PNG, loras: ['mossy'] })).rejects.toThrow(/only for new pictures/);
    expect(server.submits()).toHaveLength(3);
  });

  it("are never sent to a server that doesn't list them: the backup draws if it has them, else nothing is sent", async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = twoServers();
    withAll(s.main).loras.push('styles/ink.safetensors'); // no mossy on the main server
    withLoras(s.backup);
    const service = withBackup(s, LORA_TIERED);
    // Without the LoRA (or with one it has) the main server draws.
    await service.draw({ ...SQUARE, tier: 'hires' });
    await service.draw({ ...SQUARE, tier: 'hires', loras: ['ink'] });
    expect([s.main.submits().length, s.backup.submits().length]).toEqual([2, 0]);
    const backedUp = vi.fn();
    await service.draw({ ...SQUARE, tier: 'hires', loras: ['mossy'] }, { onBackup: backedUp });
    expect([s.main.submits().length, s.backup.submits().length]).toEqual([2, 1]);
    expect(backedUp).toHaveBeenCalledOnce();
    expect(errors.mock.calls.map((c) => c.join(' '))).toEqual(["drawing: the image server can't draw: it has no LoRA mossy_v1_s1500.safetensors"]);
    // Neither has it: refused before anything goes out, saying which.
    s.backup.loras.length = 0;
    const alone = withBackup(s, LORA_TIERED);
    await expect(alone.draw({ ...SQUARE, tier: 'hires', loras: ['mossy'] })).rejects.toThrow("The image server doesn't have the LoRA Mossy.");
    expect([s.main.submits().length, s.backup.submits().length]).toEqual([2, 1]);
    // The main server alone, off: off, as ever.
    s.main.down = true;
    await expect(serviceOn(s.main, LORA_TIERED).draw({ ...SQUARE, tier: 'hires', loras: ['mossy'] })).rejects.toThrow(/isn't answering/);
    errors.mockRestore();
  });

  it('are asked about only for a model that has them, with the check, at most every 30 seconds', async () => {
    let clock = 0;
    const server = withLoras(fakeImageServer());
    const service = serviceOn(server, LORA_TIERED, () => clock);
    await service.draw(SQUARE); // klein: no LoRAs, no check of them
    expect(loraCalls(server)).toBe(0);
    await service.draw({ ...SQUARE, tier: 'hires', loras: ['mossy'] });
    await service.draw({ ...SQUARE, tier: 'hires', loras: ['ink'] });
    expect(loraCalls(server)).toBe(1);
    clock += 31_000;
    await service.draw({ ...SQUARE, tier: 'hires', loras: ['mossy'] });
    expect(loraCalls(server)).toBe(2);
    // A server that won't list them draws Kroma still, without LoRAs.
    const lost = withAll(fakeImageServer());
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const quiet = serviceOn(lost, { ...LORA_TIERED, fast: { model: 'kroma' } });
    expect(await quiet.available(user('admin'))).toBe(true);
    await expect(quiet.draw({ ...SQUARE, loras: ['ink'] })).rejects.toThrow(/doesn't have the LoRA ink/);
    errors.mockRestore();
  });

  it('are checked by the route, recorded on the reply and drawn again; the model reads that they were used', async () => {
    const ctx = await setup({ ...LORA_TIERED });
    withLoras(ctx.server);
    const { app, alice, bob, db } = ctx;
    const draw = async (cookie: string, body: object) => call(app, cookie, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square', ...body });

    const me = (await (await call(app, alice, 'GET', '/me')).json()) as { drawTiers: { id: string; loras?: unknown }[] };
    expect(me.drawTiers.find((t) => t.id === 'hires')!.loras).toEqual([
      { name: 'mossy', label: 'Mossy', trigger: 'mossy creature' },
      { name: 'ink', label: 'ink' },
    ]);
    for (const [loras, error] of [
      [['nope'], 'Hi-Res has no LoRA called nope.'],
      [['mossy', 'mossy'], 'Choose up to 4 different LoRAs.'],
      [['a', 'b', 'c', 'd', 'e'], 'Choose up to 4 different LoRAs.'],
      ['mossy', 'Choose up to 4 different LoRAs.'],
      [['../x'], 'Choose up to 4 different LoRAs.'],
    ] as const) {
      const res = await draw(alice, { tier: 'hires', loras });
      expect(res.status, JSON.stringify(loras)).toBe(400);
      expect(await res.json()).toEqual({ error });
    }
    expect((await draw(alice, { loras: ['mossy'] })).status).toBe(400); // Fast (klein) has none
    expect((await draw(alice, { source: PNG, change: CHANGE, loras: ['mossy'] })).status).toBe(400);
    // bob can't reach Hi-Res at all: refused for the tier, before the LoRAs.
    expect((await draw(bob, { tier: 'hires', loras: ['mossy'] })).status).toBe(403);
    expect(ctx.server.submits()).toHaveLength(0);

    const { messageId } = await offered(ctx);
    const done = (await events(await draw(alice, { tier: 'hires', messageId, seed: 7, loras: ['mossy'] }))).find((e) => e.type === 'done');
    expect(done).toMatchObject({ type: 'done', tier: 'hires', seed: 7, loras: ['mossy'] });
    expect(getDrawing(db, userId(db, 'alice'), messageId)).toMatchObject({ state: 'drawn', seed: 7, tier: 'hires', loras: ['mossy'] });
    expect(ctx.server.submits().at(-1)!.body).toMatchObject({ prompt: `mossy creature, ${DESCRIPTION}`, lora: [{ path: 'mossy_v1_s1500.safetensors', multiplier: 1 }] });
    // A picture without them records none.
    const plain = await offered(ctx);
    await events(await draw(alice, { tier: 'hires', messageId: plain.messageId }));
    expect(getDrawing(db, userId(db, 'alice'), plain.messageId)).not.toHaveProperty('loras');

    const later = withDrawing({ role: 'assistant', content: 'Here it is.' }, getDrawing(db, userId(db, 'alice'), messageId)!);
    expect(later[1]!.content).toMatch(/^The card was shown under your reply, and they drew the picture and saw it\.\nIt was drawn with the LoRA mossy\./);
    expect(withDrawing({ role: 'assistant', content: '' }, { prompt: 'x', shape: 'square', state: 'drawn', loras: ['mossy', 'ink'] })[1]!.content).toMatch(/\nIt was drawn with the LoRAs mossy, ink\.$/);
  });

  it("aren't taken as missing after a picture without them, when no check has asked yet", async () => {
    // No backup: a picture without LoRAs goes straight out, unchecked; what it tells about the server says nothing of its LoRAs.
    const server = withLoras(fakeImageServer());
    const service = serviceOn(server, LORA_TIERED);
    await service.draw({ ...SQUARE, tier: 'hires' });
    await service.draw({ ...SQUARE, tier: 'hires', loras: ['mossy'] });
    expect(server.submits().map((r) => r.body!.lora)).toEqual([undefined, [{ path: 'mossy_v1_s1500.safetensors', multiplier: 1 }]]);
  });

  it('are refused with a change, even on a model that changes pictures and has them', async () => {
    const catalog = JSON.stringify([{ id: 'klein', recipe: 'flux2-klein-4b', models: KLEIN, loras: [{ name: 'ink', path: 'styles/ink.safetensors' }] }]);
    const ctx = await setup({ catalog });
    withLoras(ctx.server);
    const res = await call(ctx.app, ctx.alice, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square', source: PNG, change: CHANGE, loras: ['ink'] });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'LoRAs are only for new pictures.' });
    // The same LoRA on a new picture from that model is fine.
    expect((await events(await call(ctx.app, ctx.alice, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square', loras: ['ink'] }))).find((e) => e.type === 'done')).toMatchObject({ loras: ['ink'] });
    expect(ctx.server.submits()).toHaveLength(1);
  });

  it("are read back from a private chat's drawing when well formed, and only on a drawn one", () => {
    const base = { prompt: 'x', shape: 'square', state: 'drawn' };
    expect(readDrawing({ ...base, loras: ['mossy', 'ink'] })).toMatchObject({ loras: ['mossy', 'ink'] });
    expect(readDrawing({ ...base, loras: ['mossy', 'mossy'] })).not.toHaveProperty('loras');
    expect(readDrawing({ ...base, loras: ['a b'] })).not.toHaveProperty('loras');
    expect(readDrawing({ ...base, loras: 'mossy' })).not.toHaveProperty('loras');
    expect(readDrawing({ ...base, loras: [] })).not.toHaveProperty('loras');
    expect(readDrawing({ ...base, state: 'offered', loras: ['mossy'] })).not.toHaveProperty('loras');
  });
});

// ── more pictures from one card: Draw another ──

describe('more pictures from one card (Draw another)', () => {
  const draw = async (ctx: Awaited<ReturnType<typeof setup>>, body: object, cookie = ctx.alice): Promise<Response> =>
    call(ctx.app, cookie, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square', ...body });
  const done = async (res: Response) => (await events(res)).find((e) => e.type === 'done')!;

  it('records each new one on the reply, in order, apart from the first, and redraws one in its place', async () => {
    const ctx = await setup();
    const { messageId } = await offered(ctx);
    const alice = userId(ctx.db, 'alice');
    expect(await done(await draw(ctx, { messageId, seed: 1 }))).not.toHaveProperty('extra');
    expect(await done(await draw(ctx, { messageId, seed: 2, extra: 'new', prompt: 'A blue lighthouse.', shape: 'portrait' }))).toMatchObject({ seed: 2, extra: 0 });
    expect(await done(await draw(ctx, { messageId, seed: 3, extra: 'new' }))).toMatchObject({ seed: 3, extra: 1 });
    expect(getDrawing(ctx.db, alice, messageId)).toMatchObject({
      prompt: DESCRIPTION,
      seed: 1,
      extra: [
        { prompt: 'A blue lighthouse.', shape: 'portrait', state: 'drawn', seed: 2, tier: 'fast' },
        { prompt: DESCRIPTION, shape: 'square', state: 'drawn', seed: 3, tier: 'fast' },
      ],
    });
    // Redraw the first more picture: only it changes.
    expect(await done(await draw(ctx, { messageId, seed: 9, extra: 0, prompt: 'A blue lighthouse.' }))).toMatchObject({ seed: 9, extra: 0 });
    expect(getDrawing(ctx.db, alice, messageId)!.extra!.map((e) => e.seed)).toEqual([9, 3]);
    // Redraw the card's first picture: the more pictures stay.
    await done(await draw(ctx, { messageId, seed: 5 }));
    expect(getDrawing(ctx.db, alice, messageId)).toMatchObject({ seed: 5, extra: [{ seed: 9 }, { seed: 3 }] });
    // Every picture went to the image server.
    expect(ctx.server.submits().map((r) => r.body!.seed)).toEqual([1, 2, 3, 9, 5]);
  });

  it("refuses one past the ceiling, one that isn't there, a change, a slot that isn't one, and another user's reply", async () => {
    const ctx = await setup(TIERED); // klein changes pictures, for the change refused below
    withAll(ctx.server);
    const { messageId } = await offered(ctx);
    await draw(ctx, { messageId }).then(events);
    const refused = async (body: object, status: number, error?: string) => {
      const res = await draw(ctx, { messageId, ...body });
      expect(res.status, JSON.stringify(body)).toBe(status);
      if (error) expect(((await res.json()) as { error: string }).error).toBe(error);
    };
    await refused({ extra: 0 }, 404); // none drawn yet
    // Far past the six v0.20.0 stopped at: filled to one short of the ceiling, then the last one drawn for real.
    const alice = userId(ctx.db, 'alice');
    const filler = { prompt: DESCRIPTION, shape: 'square', state: 'drawn', seed: 7 } as const;
    setDrawing(ctx.db, alice, messageId, { ...getDrawing(ctx.db, alice, messageId)!, extra: Array.from({ length: MAX_EXTRA_PICTURES - 1 }, () => filler) });
    expect(await done(await draw(ctx, { messageId, extra: 'new' }))).toMatchObject({ extra: MAX_EXTRA_PICTURES - 1 });
    await refused({ extra: 'new' }, 400, `A card keeps up to ${MAX_EXTRA_PICTURES} more pictures. Redraw one of them instead.`);
    await refused({ extra: MAX_EXTRA_PICTURES }, 400, 'Say which picture: a new one, or one already drawn.');
    await refused({ extra: -1 }, 400);
    await refused({ extra: 'another' }, 400);
    await refused({ extra: 1.5 }, 400);
    await refused({ extra: 'new', source: PNG, change: CHANGE }, 400, 'Another picture is drawn new, not changed.');
    setRole(ctx.db, 'bob', 'admin');
    expect((await draw(ctx, { messageId, extra: 0 }, ctx.bob)).status).toBe(404);
    expect(getDrawing(ctx.db, alice, messageId)!.extra).toHaveLength(MAX_EXTRA_PICTURES);
    expect(ctx.server.submits()).toHaveLength(2);
  });

  it('keeps far more than the six v0.20.0 stopped at, and never more than the ceiling when two race for the last place', async () => {
    expect(MAX_EXTRA_PICTURES).toBe(100);
    const ctx = await setup();
    const { messageId } = await offered(ctx);
    const alice = userId(ctx.db, 'alice');
    await draw(ctx, { messageId }).then(events);
    const filler = { prompt: DESCRIPTION, shape: 'square', state: 'drawn', seed: 7 } as const;
    setDrawing(ctx.db, alice, messageId, { ...getDrawing(ctx.db, alice, messageId)!, extra: Array.from({ length: MAX_EXTRA_PICTURES - 1 }, () => filler) });
    // Both pass the route's check (one place left); only the first to finish gets it, the other is drawn but not kept.
    const both = await Promise.all([draw(ctx, { messageId, extra: 'new', seed: 1 }), draw(ctx, { messageId, extra: 'new', seed: 2 })]);
    const answers = await Promise.all(both.map(done));
    expect(answers.filter((a) => 'extra' in a)).toHaveLength(1);
    expect(getDrawing(ctx.db, alice, messageId)!.extra).toHaveLength(MAX_EXTRA_PICTURES);
  });

  it("places a new one after the chat's newest message: recorded, kept by a Redraw, read on their next message, not in the reply", async () => {
    const ctx = await setup();
    const { id, messageId } = await offered(ctx);
    const alice = userId(ctx.db, 'alice');
    await draw(ctx, { messageId, seed: 1 }).then(events);
    ctx.model.reply = ['Glad you like it.'];
    await say(ctx.app, ctx.alice, id, 'Love it.');
    const newest = (await messagesOf(ctx.app, ctx.alice, id)).at(-1)!.id;
    ctx.model.description = 'A blue lighthouse at night.';
    expect(await done(await draw(ctx, { messageId, seed: 2, extra: 'new', after: newest, prompt: 'A blue lighthouse.' }))).toMatchObject({ extra: 0 });
    expect(getDrawing(ctx.db, alice, messageId)!.extra![0]).toMatchObject({ seed: 2, after: newest });
    // A Redraw keeps its place, whatever the page sends.
    await draw(ctx, { messageId, seed: 3, extra: 0, prompt: 'A blue lighthouse.' }).then(events);
    expect(getDrawing(ctx.db, alice, messageId)!.extra![0]).toMatchObject({ seed: 3, after: newest });
    ctx.model.reply = ['Moody.'];
    await say(ctx.app, ctx.alice, id, 'What do you think?');
    const prompt = ctx.model.calls.at(-1)!;
    const asked = prompt.findLast((m) => m.role === 'user')!.content;
    expect(asked).toContain('[Before this message, alice pressed Draw another on your picture card for «');
    expect(asked).toContain('and drew picture 2 from it, with the description changed to: «A blue lighthouse.».\nYou looked at the picture. It shows: A blue lighthouse at night.]');
    // Not inside the reply it came from, and not on a message from before it was drawn.
    expect(prompt.find((m) => m.role === 'tool')!.content).not.toContain('Picture 2');
    expect(prompt.find((m) => m.content.includes('Love it.'))!.content).not.toContain('Draw another');
    // The next turn reads it the same, on the same message.
    ctx.model.reply = ['Sure.'];
    await say(ctx.app, ctx.alice, id, 'And another thing.');
    const again = ctx.model.calls.at(-1)!;
    expect(again.find((m) => m.content.includes('What do you think?'))!.content).toContain('drew picture 2 from it');
    expect(again.findLast((m) => m.role === 'user')!.content).not.toContain('Draw another');
    // Its reply folded into the summary: still read, on the same message.
    ctx.db.prepare("UPDATE conversations SET summary = 'Earlier.', summary_through_message_id = ? WHERE id = ?").run(newest, id);
    ctx.model.reply = ['Yes.'];
    await say(ctx.app, ctx.alice, id, 'One more.');
    const folded = ctx.model.calls.at(-1)!;
    expect(folded.some((m) => m.role === 'user' && m.content.includes('Love it.'))).toBe(false);
    expect(folded.find((m) => m.content.includes('What do you think?'))!.content).toContain('drew picture 2 from it');
  });

  it("refuses a place that isn't a message of the same chat at or after the reply", async () => {
    const ctx = await setup();
    const { messageId } = await offered(ctx);
    const other = await offered(ctx);
    await draw(ctx, { messageId }).then(events);
    const refused = async (after: unknown) => {
      const res = await draw(ctx, { messageId, extra: 'new', after });
      expect(res.status, String(after)).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('That picture has no place in this chat.');
    };
    await refused(other.messageId); // another chat's
    await refused(messageId - 1); // before the reply (its question)
    await refused(0);
    await refused('5');
    await refused(1.5);
    expect(getDrawing(ctx.db, userId(ctx.db, 'alice'), messageId)).not.toHaveProperty('extra');
    // The reply itself is a place (the card opened while it was the newest message).
    expect(await done(await draw(ctx, { messageId, extra: 'new', after: messageId }))).toMatchObject({ extra: 0 });
  });

  it('places notes by id or by time, the latest three of a card in full, none before their next message is sent', () => {
    const card = (extra: object[]) => ({ prompt: 'A lighthouse.', shape: 'square', state: 'drawn', seed: 1, extra }) as never;
    const pic = (seed: number, place: object) => ({ prompt: 'A lighthouse.', shape: 'square', state: 'drawn', seed, seen: `Number ${seed}.`, ...place });
    // A stored chat: by id.
    const chat = [
      { role: 'user', id: 1 },
      { role: 'assistant', id: 2, drawing: card([pic(2, { after: 2 }), pic(3, { after: 4 }), pic(4, { after: 4 })]) },
      { role: 'user', id: 3 },
      // Opened while their own message (3) was the newest.
      { role: 'assistant', id: 4, drawing: card([pic(5, { after: 3 })]) },
      { role: 'user', id: 5 },
      { role: 'assistant', id: 6, drawing: card([pic(9, { after: 6 })]) },
    ];
    const notes = laterPictures('Sam', chat, chat);
    // The one opened while their own message was the newest goes on their next one, never on that message.
    expect([...notes.keys()]).toEqual([2, 4]);
    expect(notes.get(2)).not.toContain('Number 5');
    expect(notes.get(2)).toBe('[Before this message, Sam pressed Draw another on your picture card for «A lighthouse.» and drew picture 2 from it, from the same description.\nYou looked at the picture. It shows: Number 2.]');
    expect(notes.get(4)!.split('\n[')).toHaveLength(3); // three on one message, card by card, in order
    expect(notes.get(4)).toContain('drew picture 3 from it');
    // Folded out of the prompt: the card still counts, its notes land on what's left.
    expect([...laterPictures('Sam', chat, chat.slice(3)).keys()]).toEqual([1]);
    expect(laterPictures('Sam', chat, chat.slice(3)).get(1)).toContain('drew picture 3');
    // A private chat: by time.
    const timed = [
      { role: 'assistant', at: '2026-12-30 20:00:00', drawing: card([pic(2, { afterAt: '2026-12-30 20:05:00' })]) },
      { role: 'user', at: '2026-12-30 20:05:00' },
      { role: 'assistant', at: '2026-12-30 20:05:09' },
      { role: 'user', at: '2026-12-30 20:07:00' },
    ];
    expect([...laterPictures('Sam', timed, timed).keys()]).toEqual([3]);
    // Five from one card: the first two only in a line.
    const five = [{ role: 'assistant', id: 2, drawing: card([2, 3, 4, 5, 6].map((s) => pic(s, { after: 2 }))) }, { role: 'user', id: 3 }];
    const lines = laterPictures('Sam', five, five).get(1)!.split('\n[');
    expect(lines.map((l) => l.includes('You looked'))).toEqual([false, false, true, true, true]);
    // v0.20.0's, with no place: read inside the reply as before, not as notes.
    const old = [{ role: 'assistant', id: 2, drawing: card([pic(2, {})]) }, { role: 'user', id: 3 }];
    expect(laterPictures('Sam', old, old).size).toBe(0);
    expect(withDrawing({ role: 'assistant', content: '' }, card([pic(2, {})]))[1]!.content).toContain('Picture 2');
    expect(withDrawing({ role: 'assistant', content: '' }, card([pic(2, { after: 2 })]))[1]!.content).not.toContain('Picture 2');
  });

  it("never carries an offer to change a picture onto the more pictures drawn from its card", async () => {
    const ctx = await setup();
    const id = await newChat(ctx.app, ctx.alice);
    ctx.model.draws = [{ prompt: DESCRIPTION, edit: 'picture', change: CHANGE }];
    ctx.model.reply = ['Here it is, darker.'];
    await say(ctx.app, ctx.alice, id, 'Make the sky stormy.');
    const messageId = (await messagesOf(ctx.app, ctx.alice, id)).at(-1)!.id;
    await draw(ctx, { messageId }).then(events);
    await draw(ctx, { messageId, extra: 'new' }).then(events);
    const recorded = getDrawing(ctx.db, userId(ctx.db, 'alice'), messageId)!;
    expect(recorded).toMatchObject({ edit: 'picture', change: CHANGE });
    expect(recorded.extra![0]).not.toHaveProperty('edit');
    expect(recorded.extra![0]).not.toHaveProperty('change');
  });

  it('in a private chat records nothing, gives a new one no index, and keeps one it was given', async () => {
    const ctx = await setup();
    const before = JSON.stringify(ctx.db.prepare('SELECT * FROM messages').all());
    expect(await done(await draw(ctx, { extra: 'new' }))).not.toHaveProperty('extra');
    expect(await done(await draw(ctx, { extra: 2 }))).toMatchObject({ extra: 2 });
    expect(JSON.stringify(ctx.db.prepare('SELECT * FROM messages').all())).toBe(before);
  });

  it('keeps what the model saw on the picture it saw, by its seed', async () => {
    const ctx = await setup();
    const { messageId } = await offered(ctx);
    const alice = userId(ctx.db, 'alice');
    ctx.model.description = 'The first lighthouse.';
    await draw(ctx, { messageId, seed: 1 }).then(events);
    ctx.model.description = 'A second, bluer lighthouse.';
    await draw(ctx, { messageId, seed: 2, extra: 'new' }).then(events);
    expect(getDrawing(ctx.db, alice, messageId)).toMatchObject({ seen: 'The first lighthouse.', extra: [{ seed: 2, seen: 'A second, bluer lighthouse.' }] });
    // A look at a picture that's since been redrawn (another seed) changes nothing.
    saveLook(ctx.db, alice, messageId, 99, { seen: 'stale' }, 0);
    saveLook(ctx.db, alice, messageId, 2, { seen: 'stale' }, 1);
    expect(getDrawing(ctx.db, alice, messageId)!.extra![0]!.seen).toBe('A second, bluer lighthouse.');
    expect(getDrawing(ctx.db, alice, messageId)!.extra).toHaveLength(1);
  });

  it('tells the model about each, numbered from 2, and reads a card without them as it always did', () => {
    const first = { prompt: 'A lighthouse.', shape: 'square', state: 'drawn', seed: 1, seen: 'A lighthouse at dusk.' } as const;
    const long = 'A green lighthouse '.repeat(40).trim();
    const read = (extra: object[]) => withDrawing({ role: 'assistant', content: '' }, { ...first, extra } as never)[1]!.content;
    expect(read([])).toBe(withDrawing({ role: 'assistant', content: '' }, first)[1]!.content);
    expect(read([])).toBe('The card was shown under your reply, and they drew the picture and saw it.\nYou looked at the picture. It shows: A lighthouse at dusk.');
    expect(read([{ ...first, seed: 2, seen: 'Another at night.', comment: 'Moody!' }, { prompt: 'A red lighthouse.', shape: 'square', state: 'drawn', seed: 3, loras: ['ink'] }])).toBe(
      'The card was shown under your reply, and they drew the picture and saw it.\nYou looked at the picture. It shows: A lighthouse at dusk.' +
        '\n\nPicture 2: they drew another one from your card, from the same description.\nYou looked at the picture. It shows: Another at night.\nYou told them: Moody!' +
        '\n\nPicture 3: they drew another one from your card, with the description changed to: «A red lighthouse.».\nIt was drawn with the LoRA ink.',
    );
    expect(read([{ prompt: long, shape: 'square', state: 'drawn', seed: 4 }])).toContain(`«${long.slice(0, 400).trimEnd()}…»`);
  });

  it('reads only the latest three more pictures in full, and counts the ones before them', () => {
    const first = { prompt: 'A lighthouse.', shape: 'square', state: 'drawn', seed: 1 } as const;
    const more = (n: number) => Array.from({ length: n }, (_, i) => ({ ...first, seed: i + 2, seen: `Lighthouse number ${i + 2}.` }));
    const read = (n: number) => withDrawing({ role: 'assistant', content: '' }, { ...first, extra: more(n) })[1]!.content;
    const head = 'The card was shown under your reply, and they drew the picture and saw it.';
    const full = (n: number) => `\n\nPicture ${n}: they drew another one from your card, from the same description.\nYou looked at the picture. It shows: Lighthouse number ${n}.`;
    // Up to three, every one in full, as before.
    expect(read(3)).toBe(head + full(2) + full(3) + full(4));
    expect(read(4)).toBe(head + '\n\nPicture 2: they drew another one from your card.' + full(3) + full(4) + full(5));
    expect(read(10)).toBe(head + '\n\nPictures 2 to 8: they drew 7 more from your card.' + full(9) + full(10) + full(11));
    // A hundred cost no more than three: only the count grows.
    expect(read(MAX_EXTRA_PICTURES).length - read(10).length).toBeLessThan(10);
    expect(read(MAX_EXTRA_PICTURES)).not.toContain('Lighthouse number 98.');
  });

  it("reads them back from a private chat's page: drawn ones only, never nested or a change, at most the ceiling", () => {
    const one = (n: number, more: object = {}) => ({ prompt: `Picture ${n}.`, shape: 'square', state: 'drawn', seed: n, ...more });
    const read = readDrawing({ ...one(1), extra: [one(2), one(3, { state: 'offered' }), one(4, { edit: 'photo', change: 'y' }), one(5, { extra: [one(6)] }), 'junk'] })!;
    expect(read.extra!.map((e) => e.prompt)).toEqual(['Picture 2.', 'Picture 5.']);
    expect(read.extra![1]).not.toHaveProperty('extra');
    expect(readDrawing({ ...one(1), extra: Array.from({ length: MAX_EXTRA_PICTURES + 3 }, (_, i) => one(i + 2)) })!.extra).toHaveLength(MAX_EXTRA_PICTURES);
    expect(readDrawing({ ...one(1), state: 'offered', extra: [one(2)] })).not.toHaveProperty('extra');
    expect(readDrawing({ ...one(1), extra: 'nope' })).not.toHaveProperty('extra');
    // Each keeps its place in the chat, when it's a real one.
    const placed = readDrawing({ ...one(1), extra: [one(2, { after: 7, afterAt: '2026-12-30 21:15:03' }), one(3, { after: -2, afterAt: 'soon' })] })!;
    expect(placed.extra![0]).toMatchObject({ after: 7, afterAt: '2026-12-30 21:15:03' });
    expect(placed.extra![1]).not.toHaveProperty('after');
    expect(placed.extra![1]).not.toHaveProperty('afterAt');
  });
});

// ── a picture of the assistant: a LoRA that draws it ──

describe('a picture of the assistant (a LoRA marked assistant)', () => {
  /** LORA_CATALOG with mossy marked as drawing the assistant. */
  const SELF_CATALOG = LORA_CATALOG.replace('"trigger":"  mossy creature "', '"trigger":"  mossy creature ","assistant":true');

  it('is read from the catalog, refused when malformed, and never sent to the page', () => {
    expect(SELF_CATALOG).not.toBe(LORA_CATALOG);
    const kroma = drawingCatalog({ ...CONFIG, catalog: SELF_CATALOG })[1]!;
    expect(kroma.loras!.map((l) => [l.name, l.assistant])).toEqual([['mossy', true], ['ink', undefined]]);
    const bad = JSON.stringify([{ id: 'k', recipe: 'krea2-turbo', models: KROMA, loras: [{ name: 'a', path: 'a.safetensors', assistant: 'yes' }] }]);
    expect(() => drawingCatalog({ ...CONFIG, catalog: bad })).toThrow(/assistant must be true or false/);
    const service = serviceOn(withLoras(fakeImageServer()), { ...LORA_TIERED, catalog: SELF_CATALOG });
    expect(JSON.stringify(service.tiersFor(user('admin')))).not.toContain('assistant');
    expect(service.selfPortrait('hires', ['mossy'])).toEqual({ trigger: 'mossy creature' });
    expect(service.selfPortrait('hires', ['ink'])).toBeUndefined();
    expect(service.selfPortrait('fast', ['mossy'])).toBeUndefined();
  });

  it('tells the model the person drawn is itself, looking and commenting, only when that LoRA drew it', async () => {
    const ctx = await setup({ ...LORA_TIERED, catalog: SELF_CATALOG });
    withLoras(ctx.server);
    const { messageId } = await offered(ctx);
    const look = async (body: object) => {
      ctx.model.reply = ['Nice.'];
      await events(await call(ctx.app, ctx.alice, 'POST', '/drawing', { prompt: DESCRIPTION, shape: 'square', tier: 'hires', messageId, comment: true, ...body }));
      return { seen: ctx.model.describeCalls.at(-1)![0]!.content, comment: ctx.model.calls.at(-1)![1]!.content };
    };
    const self = await look({ loras: ['mossy', 'ink'] });
    expect(self.seen).toContain('The person described as «mossy creature» is you: this is a picture of you, so describe them as yourself ("me", "I").');
    expect(self.comment).toContain("[This is the picture you just drew for alice. It's a picture of you, hearth, as alice imagines you: the person described as «mossy creature» is you, not alice.");
    for (const loras of [[], ['ink']]) {
      const other = await look({ loras });
      expect(other.seen, JSON.stringify(loras)).not.toContain('is you');
      expect(other.comment, JSON.stringify(loras)).not.toContain('picture of you');
    }
    // A more picture drawn with it is a picture of the assistant too.
    const extra = await look({ loras: ['mossy'], extra: 'new' });
    expect(extra.comment).toContain('is you, not alice.');
  });
});
