// Drawing pictures (README "Drawing pictures"): the model offers, the user draws. When someone asks for a
// picture, the model calls draw_picture with a description written for an image model. Nothing is drawn
// then: the reply carries a card with the description, and only the user's Draw sends it to the image
// server (HEARTH_DRAWING_URL: stable-diffusion.cpp's sd-server, on another machine with a GPU), which takes
// about half a minute. The picture streams back to the page and is never stored: a reload leaves the card
// saying it was drawn, with its seed, so Draw again makes the same picture. Who may draw is a setting
// (HEARTH_DRAWING_USERS: admins, or everyone).
//
// Like web search, the user decides each time (the card), because a drawing costs another machine half a
// minute and the description is the model's guess at what they want; unlike search, the model doesn't wait
// for the answer: the card's outcome reaches it in later turns, as the tool's result (`withDrawing`).
import type { Context, Hono } from 'hono';
import { stream } from 'hono/streaming';
import type { DB } from './db.ts';
import type { ChatMessage, ToolCall } from './ollama.ts';
import type { SessionUser } from './sessions.ts';

type Env = { Variables: { user: SessionUser } };

import { isShape, MAX_DRAWING_PROMPT_CHARS, SHAPES, type Drawing, type DrawingState, type Shape } from '../shared/drawing.ts';

export type { Drawing } from '../shared/drawing.ts';
export type DrawingUsers = 'admins' | 'everyone';
export type DrawingRequest = { prompt: string; shape: Shape };

export const DRAW_PICTURE_TOOL = {
  type: 'function',
  function: {
    name: 'draw_picture',
    description:
      'Offer to draw a picture. The user sees your description on a card and presses Draw if they want it ' +
      '(it takes about half a minute); nothing is drawn until they do.',
    parameters: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description:
            'The picture, described for an image model in one detailed English paragraph: the subject, what it is doing, ' +
            'the setting, the composition and framing, the lighting, the colours and the style (photo, painting, sketch...).',
        },
        shape: { type: 'string', enum: Object.keys(SHAPES), description: 'square, landscape (wide) or portrait (tall).' },
      },
      required: ['prompt'],
    },
  },
};

/** Appended to the system prompt whenever the tool is offered, so it stays the same between turns. */
export const DRAWING_INSTRUCTIONS = `## Drawing pictures

You can draw pictures with the draw_picture tool. When someone asks you to draw, paint, sketch, illustrate or make a picture or image of something, call draw_picture with a detailed description of it, instead of describing a picture in words or saying you can't draw. The call doesn't draw anything yet: they see your description on a card under your reply and decide whether to draw it. So after the call, add a short line about it, and never write as if the picture were already finished. Only call it when they ask for a picture: talking about pictures or art, or "picture this", isn't asking for one.`;

/** The tool's answer when the card is shown. */
export const DRAWING_SHOWN =
  'The card with your description is under your reply now. They press Draw if they want the picture (about half a minute). ' +
  "Add a short line about it, and don't describe the picture as finished.";
/** The tool's answer when nothing could draw it. */
export const DRAWING_OFF =
  "Nothing was shown: the computer that draws pictures is switched off right now. Tell them you can't draw at the moment, and that they can ask again later.";

/** What a draw_picture call asks for (the shape defaults to square); undefined for any other call or an empty one. */
export function drawingFromCall(call: ToolCall): DrawingRequest | undefined {
  if (call.function.name !== 'draw_picture') return undefined;
  const args = call.function.arguments ?? {};
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim().slice(0, MAX_DRAWING_PROMPT_CHARS) : '';
  if (!prompt) return undefined;
  return { prompt, shape: isShape(args.shape) ? args.shape : 'square' };
}

/**
 * The drawing this reply has already offered: the last draw_picture call after the last user message whose
 * answer showed the card. A reply resumed after a search card keeps it this way.
 */
export function drawingInTurn(prompt: ChatMessage[]): DrawingRequest | undefined {
  const turn = prompt.slice(prompt.findLastIndex((m) => m.role === 'user') + 1);
  let found: DrawingRequest | undefined;
  for (const [i, m] of turn.entries()) {
    if (m.role !== 'assistant' || !m.tool_calls) continue;
    const answers = turn.slice(i + 1).filter((a) => a.role === 'tool' && a.tool_name === 'draw_picture');
    m.tool_calls.forEach((call) => {
      const asked = drawingFromCall(call);
      if (asked && answers.some((a) => a.content === DRAWING_SHOWN)) found = asked;
    });
  }
  return found;
}

const OUTCOME: Record<DrawingState, string> = {
  offered: "The card was shown under your reply; they haven't drawn it.",
  drawn: 'The card was shown under your reply, and they drew the picture and saw it.',
  declined: 'The card was shown under your reply; they chose not to draw it.',
};

/**
 * A stored reply that offered a drawing, as the model reads it in later turns: its call, the card's outcome
 * as the tool's answer, then what it wrote. The outcome changes once (when they draw or decline), after which
 * the prompt reads the same every turn.
 */
export function withDrawing(reply: ChatMessage, drawing: Drawing | null): ChatMessage[] {
  if (!drawing) return [reply];
  const call: ToolCall = { function: { name: 'draw_picture', arguments: { prompt: drawing.prompt, shape: drawing.shape } } };
  return [
    { role: 'assistant', content: '', tool_calls: [call] },
    { role: 'tool', tool_name: 'draw_picture', content: OUTCOME[drawing.state] },
    reply,
  ];
}

// ── storage: only the description, its shape, the outcome and the seed; never the picture ──

/** The drawing a message of this user's offered, if any. */
export function getDrawing(db: DB, userId: number, messageId: number): Drawing | undefined {
  const row = db
    .prepare(
      `SELECT m.drawing FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE m.id = ? AND c.user_id = ? AND m.drawing IS NOT NULL`,
    )
    .get(messageId, userId) as { drawing: string } | undefined;
  return (row && parseDrawing(row.drawing)) ?? undefined;
}

export const parseDrawing = (json: string | null): Drawing | null => (json ? (JSON.parse(json) as Drawing) : null);

const STATES: readonly DrawingState[] = ['offered', 'drawn', 'declined'];
/** A drawing as a browser sends it back with a private chat's history; null if it isn't a well-formed one. */
export function readDrawing(value: unknown): Drawing | null {
  const d = value as Partial<Drawing> | null;
  if (!d || typeof d !== 'object' || typeof d.prompt !== 'string' || !isShape(d.shape) || !STATES.includes(d.state as DrawingState)) return null;
  const prompt = d.prompt.trim();
  if (!prompt || prompt.length > MAX_DRAWING_PROMPT_CHARS) return null;
  return { prompt, shape: d.shape, state: d.state as DrawingState };
}

/** Records what became of a message's drawing; false if it isn't one of this user's. */
export function setDrawing(db: DB, userId: number, messageId: number, drawing: Drawing): boolean {
  return (
    db
      .prepare(
        `UPDATE messages SET drawing = ? WHERE id = ? AND drawing IS NOT NULL
         AND conversation_id IN (SELECT id FROM conversations WHERE user_id = ?)`,
      )
      .run(JSON.stringify(drawing), messageId, userId).changes > 0
  );
}

// ── the image server ──
//
// sd-server's native job API (stable-diffusion.cpp, examples/server/api.md; checked against master-1154-3d0df00):
// POST /sdcpp/v1/img_gen names the recipe and its files on every picture, so a picture is Kroma's even after
// someone else's request left another model current (an applied selection stays current for every later
// request that names none). It answers 202 with a job, and GET /sdcpp/v1/jobs/{id} reports the job's stage
// (loading a model, sampling step n of 8, encoding) until it completes, fails or is cancelled. The A1111 route
// hearth used first (/sdapi/v1/txt2img) used whatever model was current and never reported its step.
// Measured on the owner's laptop (RTX 4060 8 GB, 32 GB RAM): Kroma's first picture 63 s, then ~29 s; a switch
// to another recipe and back took 59 s and 45 s, and left both models in RAM (1.5 GB free) until the server's
// idle unload.

/** What a picture is waiting on, for the card. */
export type DrawProgress =
  | { stage: 'queued'; position?: number }
  | { stage: 'loading' }
  | { stage: 'preparing' }
  | { stage: 'drawing'; step: number; steps: number }
  | { stage: 'finishing' };

export type DrawFn = (
  job: { prompt: string; width: number; height: number; seed: number },
  events?: { onProgress?: (p: DrawProgress) => void; signal?: AbortSignal },
) => Promise<string>;

export type DrawingService = {
  /** Whether this user may draw (HEARTH_DRAWING_USERS). */
  allowed: (user: SessionUser) => boolean;
  /** Whether the image server answers and has the recipe and every file, checked at most every 30 seconds. */
  available: () => Promise<boolean>;
  /** Draws one picture; the PNG, base64. An abort cancels the job on the server. */
  draw: DrawFn;
};

const CHECK_EVERY_MS = 30_000;
const CHECK_TIMEOUT_MS = 3000;
const REQUEST_TIMEOUT_MS = 15_000;
const POLL_MS = 500;
/** Polls that may fail in a row (a blip on the network) before the picture is given up on. */
const POLL_FAILURES = 6;
/** A first picture loads the model (~60 s on the measured laptop), a switch as long again, and a queue more. */
const DRAW_TIMEOUT_MS = 6 * 60_000;

export type DrawingConfig = {
  url: string;
  users: DrawingUsers;
  /** The recipe and its files, named on every picture: a recipe id from /sdcpp/v1/recipes, and slot=file id pairs from /sdcpp/v1/model-files. */
  recipe: string;
  models: string;
  /** Overrides of the recipe's own steps and guidance; undefined uses the recipe's. */
  steps?: number;
  cfgScale?: number;
  /** Sent as Authorization: Bearer, when sd-server was started with --api-key-file. */
  apiKey?: string;
};

/** "diffusion_model=diffusion_models/x.gguf,llm=text_encoders/y.gguf" as {slot: file id}; throws on anything else. */
export function parseDrawingModels(text: string): Record<string, string> {
  const models: Record<string, string> = {};
  for (const pair of text.split(',').map((p) => p.trim()).filter(Boolean)) {
    const at = pair.indexOf('=');
    const slot = pair.slice(0, at).trim();
    const id = pair.slice(at + 1).trim();
    if (at < 1 || !id || !/^[a-z0-9_]+$/.test(slot)) throw new Error(`HEARTH_DRAWING_MODELS: "${pair}" isn't slot=file (e.g. vae=vae/ae.safetensors).`);
    models[slot] = id;
  }
  if (!Object.keys(models).length) throw new Error('HEARTH_DRAWING_MODELS names no files.');
  return models;
}

/** A job's state as the card shows it, or undefined when there's nothing new to say (unknown stages included). */
export function readJobProgress(job: { status?: string; queue_position?: number; progress?: { stage?: string; completed?: number | null; total?: number | null; unit?: string | null } }): DrawProgress | undefined {
  const p = job.progress ?? {};
  if (job.status === 'queued' || p.stage === 'queued') return { stage: 'queued', ...(job.queue_position ? { position: job.queue_position } : {}) };
  switch (p.stage) {
    // Every job passes through it on the way in (the execution lock), for a moment when nothing else runs; a
    // job behind another is `queued`, with its place. Said as getting ready, not as waiting behind someone.
    case 'waiting':
    case 'preparing':
    case 'conditioning':
      return { stage: 'preparing' };
    case 'loading':
      return { stage: 'loading' };
    case 'sampling':
      return p.unit === 'steps' && Number.isInteger(p.completed) && Number.isInteger(p.total) && p.total! > 0
        ? { stage: 'drawing', step: p.completed!, steps: p.total! }
        : { stage: 'preparing' };
    case 'vae_decode':
    case 'encoding':
      return { stage: 'finishing' };
    default:
      return undefined;
  }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
  });

/** The image server at `config.url`, or undefined when there's none. Throws on a malformed HEARTH_DRAWING_MODELS. */
export function drawingService(
  config: DrawingConfig,
  { fetcher = fetch, now = Date.now, pollMs = POLL_MS }: { fetcher?: typeof fetch; now?: () => number; pollMs?: number } = {},
): DrawingService | undefined {
  if (!config.url) return undefined;
  const base = config.url.replace(/\/+$/, '');
  const models = parseDrawingModels(config.models);
  const headers: Record<string, string> = config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {};
  const call = (path: string, init: RequestInit = {}, timeout = REQUEST_TIMEOUT_MS) =>
    fetcher(`${base}${path}`, { ...init, headers: { ...headers, ...(init.body ? { 'Content-Type': 'application/json' } : {}) }, signal: AbortSignal.timeout(timeout) });

  let known: { up: boolean; at: number } | undefined;
  let checking: Promise<boolean> | undefined;
  // Said once each time it changes, so a wrong key or a missing file shows up in the log without repeating.
  let lastProblem: string | undefined;
  const report = (problem: string | undefined) => {
    if (problem !== lastProblem && problem) console.error(`drawing: the image server can't draw: ${problem}`);
    lastProblem = problem;
  };
  const check = async (): Promise<boolean> => {
    try {
      const [recipes, files] = await Promise.all([call('/sdcpp/v1/recipes', {}, CHECK_TIMEOUT_MS), call('/sdcpp/v1/model-files', {}, CHECK_TIMEOUT_MS)]);
      if (recipes.status === 401 || files.status === 401) return report("it refused hearth's key (HEARTH_DRAWING_API_KEY)"), false;
      if (!recipes.ok || !files.ok) return report(`it answered ${recipes.ok ? files.status : recipes.status}`), false;
      const listed = ((await recipes.json()) as { recipes?: { id?: string }[] }).recipes ?? [];
      const present = new Set((((await files.json()) as { files?: { id?: string }[] }).files ?? []).map((f) => f.id));
      if (!listed.some((r) => r.id === config.recipe)) return report(`it has no recipe ${config.recipe}`), false;
      const missing = Object.values(models).filter((id) => !present.has(id));
      if (missing.length) return report(`it has no file ${missing.join(', ')}`), false;
      report(undefined);
      return true;
    } catch {
      // Switched off or unreachable: the usual state for a laptop, not worth a log line.
      return false;
    }
  };
  const cancel = (id: string) => void call(`/sdcpp/v1/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' }).catch(() => undefined);
  const gone = () => {
    known = { up: false, at: now() };
    return new Error("The computer that draws pictures isn't answering. It may be switched off.");
  };

  return {
    allowed: (user) => config.users === 'everyone' || user.role === 'admin',
    async available() {
      if (known && now() - known.at < CHECK_EVERY_MS) return known.up;
      checking ??= check().then((up) => {
        known = { up, at: now() };
        checking = undefined;
        return up;
      });
      return checking;
    },
    async draw(job, events = {}) {
      const sample = {
        ...(config.steps ? { sample_steps: config.steps } : {}),
        ...(config.cfgScale ? { guidance: { txt_cfg: config.cfgScale } } : {}),
      };
      let submitted: Response;
      try {
        submitted = await call('/sdcpp/v1/img_gen', {
          method: 'POST',
          body: JSON.stringify({
            prompt: job.prompt,
            negative_prompt: '',
            width: job.width,
            height: job.height,
            seed: job.seed,
            batch_count: 1,
            output_format: 'png',
            ...(Object.keys(sample).length ? { sample_params: sample } : {}),
            model: { recipe: config.recipe, models },
          }),
        });
      } catch {
        throw gone();
      }
      if (submitted.status !== 202 && !submitted.ok) {
        const why = (await submitted.json().catch(() => ({}))) as { code?: string; error?: string };
        if (submitted.status === 401) throw new Error("The image server refused hearth's key.");
        if (submitted.status === 429) throw new Error('The image server has too many pictures waiting. Try again in a minute.');
        if (why.code === 'invalid_model_config') throw new Error(`The image server doesn't have the model hearth asks for (${why.error ?? config.recipe}).`);
        throw new Error(`The image server refused the picture (${submitted.status}${why.error ? `: ${why.error}` : ''}).`);
      }
      const { id } = (await submitted.json()) as { id?: string };
      if (!id) throw new Error('The image server gave no job for the picture.');
      known = { up: true, at: now() };
      const deadline = now() + DRAW_TIMEOUT_MS;
      let said = '';
      let failures = 0;
      for (;;) {
        await sleep(pollMs, events.signal);
        if (events.signal?.aborted) {
          cancel(id);
          throw new Error('Stopped.');
        }
        if (now() > deadline) {
          cancel(id);
          throw new Error('The picture took too long, so it was cancelled.');
        }
        let polled: { status?: string; result?: { images?: { b64_json?: string }[] }; error?: { message?: string } };
        try {
          const res = await call(`/sdcpp/v1/jobs/${encodeURIComponent(id)}`);
          if (res.status === 404 || res.status === 410) throw new Error('The image server lost the picture (it may have restarted). Try again.');
          if (!res.ok) throw new Error(`The image server answered ${res.status}.`);
          polled = (await res.json()) as typeof polled;
          failures = 0;
        } catch (err) {
          if (err instanceof Error && err.message.startsWith('The image server lost')) throw err;
          if (++failures < POLL_FAILURES) continue;
          throw gone();
        }
        if (polled.status === 'completed') {
          const image = polled.result?.images?.[0]?.b64_json;
          if (!image) throw new Error('The image server sent no picture.');
          return image;
        }
        if (polled.status === 'failed') throw new Error(`The image server couldn't draw it: ${polled.error?.message ?? 'no reason given'}.`);
        if (polled.status === 'cancelled') throw new Error('The picture was cancelled on the image server.');
        const progress = readJobProgress(polled);
        if (progress && JSON.stringify(progress) !== said) {
          said = JSON.stringify(progress);
          events.onProgress?.(progress);
        }
      }
    },
  };
}

// ── routes ──

const parseMessageId = (value: unknown) => (Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : undefined);
const MAX_SEED = 2 ** 31 - 1;
const newSeed = () => Math.floor(Math.random() * MAX_SEED);
const KEEPALIVE_MS = 10_000;

export function registerDrawingRoutes(api: Hono<Env>, db: DB, service: DrawingService | undefined): void {
  if (!service) return;
  const refuse = (c: Context<Env>) =>
    service.allowed(c.get('user')) ? undefined : c.json({ error: 'Drawing pictures is only for admins here.' }, 403);

  // Draws one picture, as NDJSON: start (the seed and size), progress (queued, loading, preparing, drawing step n
  // of m, finishing), then done (the PNG, base64) or error. With a messageId the card's outcome and seed are
  // saved on that reply; never the picture. A closed connection (the card's Stop) cancels the job.
  api.post('/drawing', async (c) => {
    const refused = refuse(c);
    if (refused) return refused;
    const user = c.get('user');
    const body = (await c.req.json().catch(() => null)) as { prompt?: unknown; shape?: unknown; messageId?: unknown; seed?: unknown } | null;
    const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt || prompt.length > MAX_DRAWING_PROMPT_CHARS)
      return c.json({ error: `Describe the picture in 1 to ${MAX_DRAWING_PROMPT_CHARS} characters.` }, 400);
    if (!isShape(body?.shape)) return c.json({ error: 'Choose square, landscape or portrait.' }, 400);
    const shape = body.shape;
    const messageId = body.messageId === undefined ? undefined : parseMessageId(body.messageId);
    if (body.messageId !== undefined && !messageId) return c.json({ error: 'Not found' }, 404);
    if (messageId && !getDrawing(db, user.id, messageId)) return c.json({ error: 'Not found' }, 404);
    const seed = Number.isInteger(body.seed) && (body.seed as number) >= 0 && (body.seed as number) <= MAX_SEED ? (body.seed as number) : newSeed();
    const [width, height] = SHAPES[shape];
    c.header('Content-Type', 'application/x-ndjson; charset=utf-8');
    c.header('Cache-Control', 'no-cache');
    return stream(c, async (s) => {
      const stop = new AbortController();
      s.onAbort(() => stop.abort());
      let writes: Promise<unknown> = Promise.resolve();
      const send = (event: object) => (writes = writes.then(() => s.write(`${JSON.stringify(event)}\n`)).catch(() => undefined));
      await send({ type: 'start', seed, width, height });
      // Something every few seconds, so no proxy on the way takes a long load for a dead connection.
      const alive = setInterval(() => void send({ type: 'working' }), KEEPALIVE_MS);
      try {
        const image = await service.draw(
          { prompt, width, height, seed },
          { onProgress: (p) => void send({ type: 'progress', ...p }), signal: stop.signal },
        );
        if (messageId) setDrawing(db, user.id, messageId, { prompt, shape, state: 'drawn', seed });
        await send({ type: 'done', image, seed, width, height });
      } catch (err) {
        await send({ type: 'error', error: err instanceof Error ? err.message : "Couldn't draw that." });
      } finally {
        clearInterval(alive);
      }
    });
  });

  // "No thanks" on a card: the model reads that they chose not to draw it.
  api.post('/drawing/decline', async (c) => {
    const refused = refuse(c);
    if (refused) return refused;
    const user = c.get('user');
    const body = (await c.req.json().catch(() => null)) as { messageId?: unknown } | null;
    const messageId = parseMessageId(body?.messageId);
    const drawing = messageId ? getDrawing(db, user.id, messageId) : undefined;
    if (!messageId || !drawing) return c.json({ error: 'Not found' }, 404);
    // A picture already drawn stays drawn.
    if (drawing.state === 'offered') setDrawing(db, user.id, messageId, { ...drawing, state: 'declined' });
    return c.json({ ok: true });
  });
}
