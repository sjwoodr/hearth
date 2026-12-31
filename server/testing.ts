// Shared setup for the server tests: an in-memory database and a scripted stand-in for Ollama.
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import type { Hono } from 'hono';
import type { ModelChoice } from './active-model.ts';
import type { ModelPause } from './model-pause.ts';
import { createApp } from './app.ts';
import { createModelScheduler } from './busy.ts';
import { openDb, type DB } from './db.ts';
import type { ChatFn, ChatMessage, ChatOptions, EmbedFn, ModelInfo } from './ollama.ts';
import type { LockedFact } from './memories.ts';
import { createUser } from './users.ts';
import type { SearchResult } from './web-search.ts';
import type { SpeechDeps } from './speech.ts';
import type { DrawingService } from './drawing.ts';
import type { LookupWord } from './word-lookup.ts';
import type { LookedBack } from './lookback.ts';
import { createLockedSummarizer, lockedStore } from './locked-chats.ts';
import type { Effort } from '../shared/think-effort.ts';

export const ORIGIN = 'https://hearth.example.com';

export type FakeModel = {
  /** Every prompt the app sent, in order. */
  calls: ChatMessage[][];
  /** Chunks the next reply streams; a thrown Error mid-list simulates a failure. */
  reply: (string | Error)[];
  /** What memoryContext returns (the stable and recalled parts), and every lookup made. */
  memory: string;
  recalled: string;
  recallQueries: { userId: number; message: string }[];
  /** The locked memories each lookup in a locked chat was given (locked-memories.ts). */
  lockedRecall: LockedFact[][];
  /** What memoryContext reports as recalled for the "Remembered" line. */
  remembered: { id: number; content: string; locked?: true }[];
  /** What memoryContext reports as riding along "for now" (the line on a chat's first reply). */
  forNow: { id: number; content: string }[];
  /** What look-back returns for a chat with a summary (lookback.ts), and every lookup made. */
  lookedBack: LookedBack;
  lookBackQueries: { userId: number; conversationId: number; message: string }[];
  /** The next model-written title; an Error makes titling fail. */
  title: string | Error | undefined;
  /** What Suggest (the rename box) answers, and the user's messages each request read; an Error makes it fail. */
  suggestion: string | Error | undefined;
  suggestCalls: string[][];
  /** The abort signal each Suggest request passed on (the request's own, so a closed box frees the slot). */
  suggestSignals: (AbortSignal | undefined)[];
  /** The earlier suggestions each Suggest request asked the model to avoid. */
  suggestAvoid: (string[] | undefined)[];
  /** Chats afterReply was called for. */
  afterReply: number[];
  /** While set, every reply waits for it before streaming: how a test holds a reply open. */
  gate?: Promise<unknown>;
  /** Prompts sent to the thinking variant; it reports THINKING_TOKENS of reasoning, then replies. */
  thinkingCalls: ChatMessage[][];
  /** The reasoning cap each thinking call was given (undefined: none, the model's default). */
  thinkingBudgets: (number | undefined)[];
  /** Image describe requests, and what the next one answers; an Error makes it fail. */
  describeCalls: ChatMessage[][];
  description: string | Error;
  /** Queries the model asks to search for, one per reply (taken in order); none means it just answers. */
  asks: string[];
  /** Whether each model call was offered the web_search tool. */
  toolsOffered: boolean[];
  /** Notes the model saves (save_notes), one per reply, taken in order, before it writes anything. */
  saves: string[];
  /** Whether each model call was offered save_notes. */
  notesOffered: boolean[];
  /** Pictures the model offers to draw (draw_picture), one per reply, taken in order, before it writes anything. */
  draws: Record<string, unknown>[];
  /** Whether each model call was offered draw_picture. */
  drawingOffered: boolean[];
  /** The model-loaded checks the app made, by `think`. */
  loadedChecks: boolean[];
  /** A pause between reply chunks, for a reply that streams over time (default none). */
  chunkDelayMs?: number;
  /** Queries the search engine actually ran, and what it returns; an Error makes it fail. */
  searched: string[];
  results: SearchResult[] | Error;
  /** Summary requests for locked chats (each prompt), and what the next one answers; an Error makes it fail. */
  foldCalls: ChatMessage[][];
  fold: string | Error;
  /** While set, every locked chat's fold waits for it: how a test holds one open. */
  foldGate?: Promise<unknown>;
};

/** Pinned so the date in the search instructions is predictable. */
export const NOW = new Date('2026-10-02T12:00:00Z');

/** Prompt text without the send time on the start of a user's message (`sentAt`; its own tests check it). */
export const unstamp = (content: string) => content.replace(/^\[(?:[A-Z][a-z]{2} )?\d{1,2}:\d{2} [AP]M\] /m, '');
/** A prompt message without its send time. */
export const unstamped = <T extends { content: string }>(message: T): T => ({ ...message, content: unstamp(message.content) });

export const THINKING_TOKENS = 25;

/** The locked chats' server secret in tests: 32+ characters, as HEARTH_LOCKED_CHATS_SECRET must be. */
export const TEST_LOCKED_SECRET = 'test-secret-for-locked-chats-0123456789';

/**
 * `db` reuses another app's database: a second app on it behaves like hearth after a restart (or
 * a second server process), with the database intact and server memory empty. `now` moves the clock.
 */
/** Waits `ms`, or not at all (no timer, so tests without a delay keep their timing). */
const pauseFor = (ms?: number) => (ms ? new Promise((r) => setTimeout(r, ms)) : undefined);

type LoadedCheck = { answer: boolean | undefined; delayMs?: number };

/** The app's model-loaded check, answering as scripted and recording each ask; none when not scripted. */
function scriptedLoadedCheck(model: FakeModel, check: LoadedCheck | undefined) {
  if (!check) return {};
  return {
    modelLoaded: async (think: boolean) => {
      model.loadedChecks.push(think);
      if (check.delayMs) await new Promise((r) => setTimeout(r, check.delayMs));
      return check.answer;
    },
  };
}

/** Serves `app` on a free loopback port for a test; push `servers` entries' close() in afterEach. */
export async function listen(app: Hono, servers: { close: () => void }[]): Promise<string> {
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  servers.push(server);
  await new Promise<void>((r) => (server.listening ? r() : server.once('listening', () => r())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

export function setupApp(
  opts: {
    contextBudget?: number;
    /** Tokens of a folded chat's earlier user messages sent beside its summary (earlier-words.ts); default the app's. */
    earlierWordsTokens?: number;
    systemPrompt?: string;
    /** The server's default assistant name (HEARTH_ASSISTANT_NAME). */
    assistantName?: string;
    /** Each Think effort's reasoning cap (omitted: no caps, so nothing is held back for thinking). */
    thinkingBudgets?: Record<Effort, number>;
    webSearch?: boolean;
    db?: DB;
    now?: () => Date;
    /** Ollama slots for the scheduler that wraps the fake model (default 1, as in production). */
    slots?: number;
    /** Pinned Ollama slots for that scheduler (busy.ts), as with HEARTH_OLLAMA_PIN_SLOTS. */
    pin?: { reply: number; background: number };
    /** What the model-loaded check answers (undefined: can't tell); omitted, the app has no check. */
    modelLoaded?: LoadedCheck;
    lookupWord?: LookupWord;
    speech?: SpeechDeps;
    /** A model switch to test (active-model.ts) and the fake Ollama models it can choose from. */
    modelChoice?: ModelChoice;
    models?: ModelInfo[];
    /** An admin's pause to test (model-pause.ts). */
    modelPause?: ModelPause;
    /** An image server for draw_picture (drawing.ts). */
    drawing?: DrawingService;
    /** The locked chats' server secret (locked-crypto.ts); null turns them off. Default: a fixed test secret. */
    lockedSecret?: string | null;
    /** The word that lists locked chats (shared/locked-word.ts). */
    lockedWord?: string;
    /** Reads a locked chat for locked memories after a reply (locked-memories.ts); none by default. */
    lockedMemories?: ((userId: number, chatId: number, key: Buffer) => void) & { pending?: (userId: number, chatId: number) => boolean };
    /** Embeddings for a locked memory changed on the page. */
    embed?: EmbedFn;
  } = {},
) {
  const db = opts.db ?? openDb(':memory:');
  const model: FakeModel = {
    calls: [],
    reply: ['Hello', ' there.'],
    memory: '',
    recalled: '',
    recallQueries: [],
    lockedRecall: [],
    remembered: [],
    forNow: [],
    lookedBack: { text: '', recalled: [] },
    lookBackQueries: [],
    title: undefined,
    suggestion: 'Raised Garden Beds',
    suggestCalls: [],
    suggestSignals: [],
    suggestAvoid: [],
    afterReply: [],
    thinkingCalls: [],
    thinkingBudgets: [],
    describeCalls: [],
    description: 'A page of French homework.',
    asks: [],
    toolsOffered: [],
    saves: [],
    notesOffered: [],
    draws: [],
    drawingOffered: [],
    loadedChecks: [],
    searched: [],
    results: [{ title: 'Fishbach tour', url: 'https://example.com/tour', snippet: 'Le Havre, 16 October.' }],
    foldCalls: [],
    fold: 'Latest: they talked.\n\nNew topics:\n- a test subject',
  };
  const locked = lockedStore(db, opts.lockedSecret === null ? undefined : (opts.lockedSecret ?? TEST_LOCKED_SECRET));
  const lockedSummaries = createLockedSummarizer(
    db,
    locked,
    async (messages) => {
      model.foldCalls.push(messages);
      await model.foldGate;
      if (model.fold instanceof Error) throw model.fold;
      return model.fold;
    },
    opts.contextBudget ?? 8192,
    opts.assistantName,
  );
  // A scripted search request stands in for the reply, as Ollama sends a tool call with no text.
  const offers = (o: ChatOptions | undefined, name: string) =>
    !!o?.tools?.some((t) => (t as { function?: { name?: string } }).function?.name === name);
  const askedToSearch = (o?: ChatOptions) => {
    const offered = offers(o, 'web_search');
    model.toolsOffered.push(offered);
    const query = offered ? model.asks.shift() : undefined;
    if (query) o?.onToolCall?.({ function: { name: 'web_search', arguments: { query } } });
    return !!query;
  };
  // A call that only saves notes ends there, as the real model's does; the app then calls again.
  const savedNotes = (o?: ChatOptions) => {
    const offered = offers(o, 'save_notes');
    model.notesOffered.push(offered);
    const notes = offered ? model.saves.shift() : undefined;
    if (notes !== undefined) o?.onToolCall?.({ function: { name: 'save_notes', arguments: { notes } } });
    return notes !== undefined;
  };
  // An offer to draw ends that call too, as a save does; the app answers the tool and calls again.
  const offeredDrawing = (o?: ChatOptions) => {
    const offered = offers(o, 'draw_picture');
    model.drawingOffered.push(offered);
    const args = offered ? model.draws.shift() : undefined;
    if (args) o?.onToolCall?.({ function: { name: 'draw_picture', arguments: args } });
    return !!args;
  };
  // The real scheduler wraps the fake model, so route tests exercise real queueing and preemption.
  const scheduler = createModelScheduler({ slots: opts.slots ?? 1, pin: opts.pin });
  const chat: ChatFn = async function* (messages, signal, o) {
    model.calls.push(messages);
    await model.gate;
    if (savedNotes(o)) return;
    if (offeredDrawing(o)) return;
    if (askedToSearch(o)) return;
    for (const chunk of model.reply) {
      await pauseFor(model.chunkDelayMs);
      if (signal.aborted) throw new Error('aborted');
      if (chunk instanceof Error) throw chunk;
      yield chunk;
    }
  };
  const app = createApp({
    db,
    origin: ORIGIN,
    clientIp: (c) => c.req.header('x-test-ip') ?? '10.0.0.1',
    chat: scheduler.chat(chat),
    systemPrompt: (name) => (opts.systemPrompt ?? 'You are hearth.').replaceAll('{{name}}', name),
    assistantName: opts.assistantName,
    contextBudget: opts.contextBudget ?? 8192,
    earlierWordsTokens: opts.earlierWordsTokens,
    thinkingBudgets: opts.thinkingBudgets,
    memoryContext: async (user, message, lockedFacts) => {
      model.recallQueries.push({ userId: user.id, message });
      if (lockedFacts) model.lockedRecall.push(lockedFacts);
      return { stable: model.memory, recalled: model.recalled, remembered: model.remembered, forNow: model.forNow };
    },
    lookBack: async (user, conversationId, message) => {
      model.lookBackQueries.push({ userId: user.id, conversationId, message });
      return model.lookedBack;
    },
    thinkingChat: scheduler.chat(async function* (messages, _signal, o) {
      model.thinkingCalls.push(messages);
      model.thinkingBudgets.push(o?.thinkingBudget);
      for (let t = 1; t <= THINKING_TOKENS; t++) o?.onThinking?.(t);
      o?.onThinkingEnd?.(THINKING_TOKENS, false);
      if (savedNotes(o)) return;
      if (askedToSearch(o)) return;
      yield 'Considered answer.';
    }),
    titleFor: async () => {
      if (model.title instanceof Error) throw model.title;
      return model.title;
    },
    suggestTitle: async (said, signal, avoid) => {
      model.suggestCalls.push(said);
      model.suggestSignals.push(signal);
      model.suggestAvoid.push(avoid);
      if (model.suggestion instanceof Error) throw model.suggestion;
      return model.suggestion;
    },
    describeImages: async (messages) => {
      model.describeCalls.push(messages);
      if (model.description instanceof Error) throw model.description;
      return model.description;
    },
    afterReply: (id) => model.afterReply.push(id),
    lookupWord: opts.lookupWord,
    speech: opts.speech,
    modelChoice: opts.modelChoice,
    modelPause: opts.modelPause,
    drawing: opts.drawing,
    locked,
    lockedSummaries,
    lockedMemories: opts.lockedMemories,
    lockedWord: opts.lockedWord,
    embed: opts.embed,
    ...(opts.models
      ? {
          modelCatalog: {
            list: async () => opts.models!,
            capabilities: async (name: string) => opts.models!.find((m) => m.name === name)?.capabilities,
          },
        }
      : {}),
    ...scriptedLoadedCheck(model, opts.modelLoaded),
    ...(opts.webSearch
      ? {
          webSearch: async (query: string) => {
            model.searched.push(query);
            if (model.results instanceof Error) throw model.results;
            return model.results;
          },
        }
      : {}),
    now: opts.now ?? (() => NOW),
  });
  return { db, app, model, scheduler, locked, lockedSummaries };
}

export type TestApp = ReturnType<typeof setupApp>['app'];

export async function login(app: TestApp, username: string, password: string, ip = '10.0.0.1') {
  return app.request('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'x-test-ip': ip },
    body: JSON.stringify({ username, password }),
  });
}

export function sessionCookie(res: Response): string {
  const header = res.headers.get('set-cookie') ?? '';
  const match = /hearth_session=([^;]+)/.exec(header);
  if (!match) throw new Error(`no session cookie in: ${header}`);
  return `hearth_session=${match[1]}`;
}

/** Creates a user and signs them in; returns the session cookie. */
export async function signIn(ctx: ReturnType<typeof setupApp>, username: string): Promise<string> {
  await createUser(ctx.db, username, 'a good password');
  return sessionCookie(await login(ctx.app, username, 'a good password'));
}

/** An API request with the session cookie and a same-origin header, as JSON when there's a body. */
export function call(app: TestApp, cookie: string, method: string, path: string, body?: unknown) {
  return app.request(`/api${path}`, {
    method,
    headers: { Cookie: cookie, Origin: ORIGIN, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
