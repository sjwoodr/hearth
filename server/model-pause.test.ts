import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { isPreempted, PreemptedError } from './busy.ts';
import { config } from './config.ts';
import { openDb } from './db.ts';
import { conversationsReadyForExtraction, createSweep } from './extract.ts';
import { connectModels } from './models.ts';
import {
  callsModel,
  createModelPause,
  MAX_PAUSE_MINUTES,
  pausable,
  pausableChat,
  PausedError,
  parsePauseLength,
  unloadOnPause,
} from './model-pause.ts';
import type { ChatFn, EmbedFn, JsonFn } from './ollama.ts';
import { createSummarySweep } from './summarize.ts';
import { call, setupApp, signIn, type TestApp } from './testing.ts';
import { createUser, setRole } from './users.ts';

const START = Date.parse('2026-11-28T12:00:00Z');

/** A pause on a fresh database with a clock the test moves (`clock.t`). */
function pauseWithClock(db = openDb(':memory:')) {
  const clock = { t: START };
  return { db, clock, pause: createModelPause(db, { now: () => clock.t }) };
}

describe('the pause itself', () => {
  it('lasts the minutes asked for, then ends by itself', () => {
    const { clock, pause } = pauseWithClock();
    expect(pause.active()).toBe(false);
    const started = pause.start(60, 'alice');
    expect(started).toEqual({ until: '2026-11-28T13:00:00.000Z', since: '2026-11-28T12:00:00.000Z', by: 'alice' });
    expect(pause.current()).toEqual(started);
    clock.t = START + 59 * 60_000;
    expect(pause.active()).toBe(true);
    clock.t = START + 60 * 60_000;
    expect(pause.active()).toBe(false);
    expect(pause.current()).toBeUndefined();
  });

  it('ends early when asked, and a new pause replaces the one in force', () => {
    const { clock, pause } = pauseWithClock();
    pause.start(60, 'alice');
    clock.t += 10 * 60_000;
    expect(pause.start(30, 'bob').until).toBe('2026-11-28T12:40:00.000Z');
    pause.end();
    expect(pause.active()).toBe(false);
  });

  it('never runs longer than the maximum, and never less than a minute', () => {
    const { pause } = pauseWithClock();
    expect(Date.parse(pause.start(10_000, 'alice').until) - START).toBe(MAX_PAUSE_MINUTES * 60_000);
    expect(Date.parse(pause.start(0, 'alice').until) - START).toBe(60_000);
  });

  it('reaches another process on the same database within a couple of seconds', () => {
    const { db, clock, pause } = pauseWithClock();
    const worker = createModelPause(db, { now: () => clock.t });
    expect(worker.active()).toBe(false);
    pause.start(60, 'alice');
    clock.t += 2000;
    expect(worker.active()).toBe(true);
    pause.end();
    clock.t += 2000;
    expect(worker.active()).toBe(false);
  });

  it('counts a stored pause it cannot read as no pause', () => {
    const { db, pause } = pauseWithClock();
    db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('model_pause', 'not json', datetime('now'))").run();
    expect(pause.active()).toBe(false);
    const other = pauseWithClock();
    other.db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES ('model_pause', '{"until":"soon","since":"","by":"x"}', datetime('now'))`).run();
    expect(other.pause.active()).toBe(false);
  });
});

describe('pause lengths in the admin console', () => {
  it('reads minutes, hours, or both', () => {
    expect(parsePauseLength('90')).toBe(90);
    expect(parsePauseLength('90m')).toBe(90);
    expect(parsePauseLength('2h')).toBe(120);
    expect(parsePauseLength(' 1h30m ')).toBe(90);
    expect(parsePauseLength('1H')).toBe(60);
    for (const bad of ['', 'h', 'm', '2 hours', '1.5h', '-5', 'soon', '30m1h']) expect(parsePauseLength(bad), bad).toBeUndefined();
  });
});

describe('model calls while paused', () => {
  it('refuses each call before it reaches the model, as a preemption background jobs already retry', async () => {
    const { pause } = pauseWithClock();
    let calls = 0;
    const json = pausable(pause, (async () => ((calls++), { ok: true })) as JsonFn);
    expect(await json([], null)).toEqual({ ok: true });
    pause.start(60, 'alice');
    const refused = await json([], null).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(PausedError);
    expect(refused).toBeInstanceOf(PreemptedError);
    expect(isPreempted(refused)).toBe(true);
    expect((refused as PausedError).until).toBe('2026-11-28T13:00:00.000Z');
    expect(calls).toBe(1);
    pause.end();
    expect(await json([], null)).toEqual({ ok: true });
    expect(calls).toBe(2);
  });

  it('refuses a streaming chat before its first chunk', async () => {
    const { pause } = pauseWithClock();
    let started = 0;
    const chat = pausableChat(pause, async function* () {
      started++;
      yield 'Hello';
    });
    const read = async (fn: ChatFn) => {
      const out: string[] = [];
      for await (const chunk of fn([], new AbortController().signal)) out.push(chunk);
      return out;
    };
    expect(await read(chat)).toEqual(['Hello']);
    pause.start(60, 'alice');
    await expect(read(chat)).rejects.toBeInstanceOf(PausedError);
    expect(started).toBe(1);
  });
});

describe('which routes call a model', () => {
  it('names every POST that reaches a model, and nothing else', () => {
    for (const path of [
      '/api/conversations/7/messages',
      '/api/conversations/7/retry',
      '/api/conversations/7/search',
      '/api/conversations/7/title-suggestion',
      '/api/private/abc-123/messages',
      '/api/private/abc-123/search',
      '/api/locked/3/messages',
      '/api/locked/3/retry',
      '/api/locked/3/search',
      '/api/locked/3/title-suggestion',
      '/api/word',
      '/api/speech',
    ]) {
      expect(callsModel('POST', path), path).toBe(true);
    }
    for (const [method, path] of [
      ['GET', '/api/conversations/7'],
      ['POST', '/api/conversations'],
      ['POST', '/api/conversations/7/stop'],
      ['POST', '/api/private/abc-123/stop'],
      ['DELETE', '/api/private/abc-123'],
      ['POST', '/api/locked/3/stop'],
      ['POST', '/api/locked/3/open'],
      ['POST', '/api/locked/3/title'],
      ['POST', '/api/locked'],
      ['POST', '/api/locked/unlock'],
      ['PATCH', '/api/conversations/7'],
      ['POST', '/api/memories'],
      ['PUT', '/api/model/pause'],
      ['GET', '/api/voices'],
      ['POST', '/api/conversations/7/messages/extra'],
      ['GET', '/api/conversations/7/messages'],
      ['GET', '/api/word'],
    ] as const) {
      expect(callsModel(method, path), `${method} ${path}`).toBe(false);
    }
  });
});

async function setup() {
  const db = openDb(':memory:');
  const clock = { t: START };
  const pause = createModelPause(db, { now: () => clock.t });
  let spoken = 0;
  const looked: string[] = [];
  const ctx = setupApp({
    db,
    modelPause: pause,
    webSearch: true,
    lookupWord: async (text) => (looked.push(text), { translation: 'cat', note: '' }),
    speech: {
      speak: async () => {
        spoken++;
        return new ReadableStream({ start: (c) => c.close() });
      },
      voices: async () => ['female-french', 'female-american-english'],
      defaultVoices: { english: 'female-american-english', french: 'female-french' },
    },
  });
  const admin = await signIn(ctx, 'alice');
  setRole(db, 'alice', 'admin');
  const user = await signIn(ctx, 'bob');
  return { ...ctx, clock, pause, admin, user, looked, spoken: () => spoken };
}

const newChat = async (app: TestApp, cookie: string) =>
  ((await (await call(app, cookie, 'POST', '/conversations')).json()) as { id: number }).id;
const messageCount = (ctx: { db: ReturnType<typeof openDb> }) =>
  (ctx.db.prepare('SELECT count(*) AS n FROM messages').get() as { n: number }).n;

describe('the pause routes', () => {
  it('are for admins only', async () => {
    const { app, user, pause } = await setup();
    expect((await call(app, user, 'PUT', '/model/pause', { minutes: 60 })).status).toBe(403);
    expect(pause.active()).toBe(false);
    pause.start(60, 'alice');
    expect((await call(app, user, 'DELETE', '/model/pause')).status).toBe(403);
    expect(pause.active()).toBe(true);
  });

  it('let an admin pause for a whole number of minutes up to the maximum, and end it early', async () => {
    const { app, admin, pause } = await setup();
    for (const minutes of [0, -5, 1.5, MAX_PAUSE_MINUTES + 1, '60', null]) {
      expect((await call(app, admin, 'PUT', '/model/pause', { minutes })).status, String(minutes)).toBe(400);
    }
    expect(pause.active()).toBe(false);
    const res = await call(app, admin, 'PUT', '/model/pause', { minutes: 120 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ pause: { until: '2026-11-28T14:00:00.000Z', since: '2026-11-28T12:00:00.000Z', by: 'alice' } });
    const del = await call(app, admin, 'DELETE', '/model/pause');
    expect(await del.json()).toEqual({ pause: null });
    expect(pause.active()).toBe(false);
  });

  it('tell every user on every answer whether there is a pause and until when', async () => {
    const { app, user, pause } = await setup();
    expect((await call(app, user, 'GET', '/me')).headers.get('X-Hearth-Paused')).toBe('0');
    pause.start(60, 'alice');
    expect((await call(app, user, 'GET', '/conversations')).headers.get('X-Hearth-Paused')).toBe('2026-11-28T13:00:00.000Z');
  });
});

describe('a pause refuses every route that calls a model', () => {
  it('refuses a message before it is saved, then takes it again once the pause ends', async () => {
    const ctx = await setup();
    const { app, user, pause, model } = ctx;
    const id = await newChat(app, user);
    pause.start(60, 'alice');
    const res = await call(app, user, 'POST', `/conversations/${id}/messages`, { content: 'hello' });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ pausedUntil: '2026-11-28T13:00:00.000Z' });
    expect(res.headers.get('X-Hearth-Paused')).toBe('2026-11-28T13:00:00.000Z');
    expect(messageCount(ctx)).toBe(0);
    expect(model.calls).toHaveLength(0);

    pause.end();
    const after = await call(app, user, 'POST', `/conversations/${id}/messages`, { content: 'hello' });
    expect(after.status).toBe(200);
    await after.text();
    expect(messageCount(ctx)).toBe(2);
    expect(model.calls).toHaveLength(1);
  });

  it('refuses retries, search answers, title suggestions, private chats, word lookups and reading aloud', async () => {
    const ctx = await setup();
    const { app, user, pause, model, looked } = ctx;
    const id = await newChat(app, user);
    await (await call(app, user, 'POST', `/conversations/${id}/messages`, { content: 'hello' })).text();
    const calls = model.calls.length;
    pause.start(60, 'alice');
    const refused = [
      await call(app, user, 'POST', `/conversations/${id}/retry`, {}),
      await call(app, user, 'POST', `/conversations/${id}/search`, { approve: true }),
      await call(app, user, 'POST', `/conversations/${id}/title-suggestion`, {}),
      await call(app, user, 'POST', '/private/abc/messages', { messages: [{ role: 'user', content: 'hi' }] }),
      await call(app, user, 'POST', '/private/abc/search', { approve: true }),
      await call(app, user, 'POST', '/word', { text: 'chat', sentence: 'Le chat dort.' }),
      await call(app, user, 'POST', '/speech', { text: 'Bonjour.', language: 'french' }),
    ];
    expect(refused.map((r) => r.status)).toEqual(Array(refused.length).fill(503));
    expect(model.calls).toHaveLength(calls);
    expect(model.suggestCalls).toHaveLength(0);
    expect(looked).toHaveLength(0);
    expect(ctx.spoken()).toBe(0);
    expect(messageCount(ctx)).toBe(2);
  });

  it('still lets everyone read chats and stop a reply', async () => {
    const { app, user, pause } = await setup();
    const id = await newChat(app, user);
    pause.start(60, 'alice');
    expect((await call(app, user, 'GET', `/conversations/${id}`)).status).toBe(200);
    expect((await call(app, user, 'POST', `/conversations/${id}/stop`)).status).not.toBe(503);
    expect((await call(app, user, 'POST', '/conversations')).status).toBe(201);
  });

  it('ends by itself when its time is up', async () => {
    const ctx = await setup();
    const { app, user, pause, clock } = ctx;
    const id = await newChat(app, user);
    pause.start(30, 'alice');
    expect((await call(app, user, 'POST', `/conversations/${id}/messages`, { content: 'hi' })).status).toBe(503);
    clock.t += 30 * 60_000;
    const res = await call(app, user, 'POST', `/conversations/${id}/messages`, { content: 'hi' });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Hearth-Paused')).toBe('0');
  });

  it('shows the pause in the admin model list', async () => {
    const db = openDb(':memory:');
    const pause = createModelPause(db, { now: () => START });
    const { createModelChoice } = await import('./active-model.ts');
    const ctx = setupApp({
      db,
      modelPause: pause,
      modelChoice: createModelChoice(db, 'gemma'),
      models: [{ name: 'gemma', size: 1, capabilities: ['completion'] }],
    });
    const admin = await signIn(ctx, 'alice');
    setRole(db, 'alice', 'admin');
    expect(await (await call(ctx.app, admin, 'GET', '/models')).json()).toMatchObject({ pause: null });
    pause.start(60, 'alice');
    expect(await (await call(ctx.app, admin, 'GET', '/models')).json()).toMatchObject({ pause: { by: 'alice' } });
  });
});

describe('unloading at the start of a pause', () => {
  it('unloads once per pause, wherever it was started, and again for the next one', async () => {
    const { clock, pause } = pauseWithClock();
    const unloads: number[] = [];
    const check = unloadOnPause(pause, async () => (unloads.push(clock.t), ['gemma']));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await check();
      expect(unloads).toHaveLength(0);
      pause.start(60, 'alice');
      await check();
      await check();
      expect(unloads).toHaveLength(1);
      pause.end();
      clock.t += 5 * 60_000;
      await check();
      pause.start(60, 'alice');
      await check();
      expect(unloads).toHaveLength(2);
    } finally {
      log.mockRestore();
    }
  });

  it('logs a failed unload instead of throwing', async () => {
    const { pause } = pauseWithClock();
    pause.start(60, 'alice');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(unloadOnPause(pause, async () => Promise.reject(new Error('Ollama down')))()).resolves.toBeUndefined();
      expect(err).toHaveBeenCalled();
    } finally {
      err.mockRestore();
    }
  });
});

describe('background jobs during a pause', () => {
  async function quietChat(db: ReturnType<typeof openDb>) {
    const alice = await createUser(db, 'alice', 'a good password');
    const chat = Number(db.prepare('INSERT INTO conversations (user_id) VALUES (?)').run(alice.id).lastInsertRowid);
    db.prepare("INSERT INTO messages (conversation_id, role, content, created_at) VALUES (?, 'user', 'I keep bees.', datetime('now', '-10 minutes'))").run(chat);
    return chat;
  }
  const embed: EmbedFn = async (texts) => texts.map(() => [1, 0]);

  it('memory extraction waits without a failure backoff, and catches up once the pause ends', async () => {
    const { db, pause } = pauseWithClock();
    const chat = await quietChat(db);
    let calls = 0;
    const json: JsonFn = pausable(pause, async () => ((calls++), { add: [], update: [], name: '' }));
    const sweep = createSweep(db, json, embed, 5);
    pause.start(60, 'alice');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await sweep();
      expect(calls).toBe(0);
      expect(conversationsReadyForExtraction(db, 5)).toEqual([chat]);
      pause.end();
      await sweep();
      expect(calls).toBeGreaterThan(0);
      expect(conversationsReadyForExtraction(db, 5)).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });

  it('the summary sweep skips its passes while paused, and folds the long chat once it ends', async () => {
    const { db, pause } = pauseWithClock();
    const chat = await quietChat(db);
    const insert = db.prepare('INSERT INTO messages (conversation_id, role, content) VALUES (?, ?, ?)');
    for (let i = 0; i < 20; i++) insert.run(chat, i % 2 ? 'assistant' : 'user', `m${i} ${'x'.repeat(1400)}`);
    let calls = 0;
    const sweep = createSummarySweep(db, async () => ((calls++), 'A summary.'), 8192, 'hearth', { paused: pause.active });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      pause.start(60, 'alice');
      await sweep();
      expect(calls).toBe(0);
      pause.end();
      await sweep();
      expect(calls).toBeGreaterThan(0);
    } finally {
      log.mockRestore();
    }
  });
});

describe('the model functions every hearth process uses (connectModels)', () => {
  it('refuse every call while paused without reaching Ollama, and unload every model hearth uses', async () => {
    const requests: { path: string; body: { model?: string; keep_alive?: number } }[] = [];
    const ollama = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        requests.push({ path: req.url ?? '', body: JSON.parse(body || '{}') });
        res.setHeader('Content-Type', 'application/json');
        res.end(req.url === '/api/embed' ? JSON.stringify({ embeddings: [[1, 0]] }) : JSON.stringify({ done: true, done_reason: 'unload' }));
      });
    });
    await new Promise<void>((r) => ollama.listen(0, '127.0.0.1', () => r()));
    const url = `http://127.0.0.1:${(ollama.address() as AddressInfo).port}`;
    try {
      // Through a "gateway" (the fake), as in the cluster: no in-process scheduler.
      const models = connectModels({ ...config, gatewayUrl: url, gatewayToken: 'token', speechModel: 'speaker:latest' }, openDb(':memory:'));
      expect(await models.embed(['reachable?'])).toEqual([[1, 0]]);
      requests.length = 0;

      models.pause.start(60, 'alice');
      const chat = models.asReply(async function* () {
        yield 'never';
      });
      const refusals = [
        models.json([{ role: 'user', content: 'hi' }], null),
        models.wordJson([{ role: 'user', content: 'chat' }], null),
        models.embed(['bees']),
        models.speak!('Bonjour.', 'female-french'),
        (async () => {
          for await (const _ of chat([], new AbortController().signal)) void _;
        })(),
      ];
      for (const refusal of refusals) await expect(refusal).rejects.toBeInstanceOf(PausedError);
      expect(requests).toEqual([]);

      const names = await models.unload();
      expect(names).toEqual(expect.arrayContaining([config.model, config.embedModel, config.wordModel, 'speaker:latest']));
      expect(new Set(names).size).toBe(names.length);
      expect(requests.map((r) => r.path)).toEqual(names.map(() => '/api/generate'));
      expect(requests.map((r) => r.body)).toEqual(names.map((model) => ({ model, keep_alive: 0, stream: false })));
    } finally {
      ollama.close();
    }
  });
});
