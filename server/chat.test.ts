import { describe, expect, it } from 'vitest';
import { estimateTokens, fitHistory } from './context.ts';
import { titleFrom } from './conversations.ts';
import type { ChatMessage } from './ollama.ts';
import { NOTES_INSTRUCTIONS } from './chat-notes.ts';
import { sentAt, timeNote } from './pause.ts';
import { login, NOW, ORIGIN, sessionCookie, setupApp, unstamp, unstamped, type TestApp } from './testing.ts';
import { createUser } from './users.ts';

async function signIn(ctx: ReturnType<typeof setupApp>, username: string) {
  await createUser(ctx.db, username, 'a good password');
  return sessionCookie(await login(ctx.app, username, 'a good password'));
}

function call(app: TestApp, cookie: string, method: string, path: string, body?: unknown) {
  return app.request(`/api${path}`, {
    method,
    headers: { Cookie: cookie, Origin: ORIGIN, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function newChat(app: TestApp, cookie: string): Promise<number> {
  return ((await (await call(app, cookie, 'POST', '/conversations')).json()) as { id: number }).id;
}

async function say(app: TestApp, cookie: string, id: number, content: string) {
  const res = await call(app, cookie, 'POST', `/conversations/${id}/messages`, { content });
  const events = res.ok
    ? (await res.text())
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { type: string; text?: string; error?: string })
    : [];
  return { res, events };
}

const stored = async (app: TestApp, cookie: string, id: number) =>
  (await (await call(app, cookie, 'GET', `/conversations/${id}`)).json()) as {
    conversation: { title: string | null };
    messages: { role: string; content: string }[];
  };

describe('chatting', () => {
  it('streams the reply, then saves both messages and titles the chat', async () => {
    const ctx = setupApp();
    const cookie = await signIn(ctx, 'alice');
    const id = await newChat(ctx.app, cookie);

    const { res, events } = await say(ctx.app, cookie, id, 'Tell me about   contesting.');
    expect(res.headers.get('content-type')).toContain('application/x-ndjson');
    expect(events.map((e) => e.type)).toEqual(['start', 'delta', 'delta', 'done']);
    expect(events.filter((e) => e.type === 'delta').map((e) => e.text).join('')).toBe('Hello there.');

    const chat = await stored(ctx.app, cookie, id);
    expect(chat.conversation.title).toBe('Tell me about contesting.');
    expect(chat.messages).toEqual([
      expect.objectContaining({ role: 'user', content: 'Tell me about   contesting.' }),
      expect.objectContaining({ role: 'assistant', content: 'Hello there.' }),
    ]);
    expect(ctx.model.calls[0]!.map(unstamped)).toEqual([
      // A model that can call tools (unknown here, so allowed) also reads how to use its notes.
      { role: 'system', content: `You are hearth.\n\n${NOTES_INSTRUCTIONS}` },
      // A chat's first message carries the time of day; the stored copy doesn't.
      { role: 'user', content: `${timeNote('alice', NOW)}\n\n[alice's message]\nTell me about   contesting.` },
    ]);
  });

  it('sends earlier turns as history and keeps the first title', async () => {
    const ctx = setupApp();
    const cookie = await signIn(ctx, 'alice');
    const id = await newChat(ctx.app, cookie);
    await say(ctx.app, cookie, id, 'First');
    ctx.model.reply = ['Second answer'];
    await say(ctx.app, cookie, id, 'Second');
    expect(ctx.model.calls[1]!.map((m) => `${m.role}:${unstamp(m.content)}`)).toEqual([
      `system:You are hearth.\n\n${NOTES_INSTRUCTIONS}`,
      'user:First',
      'assistant:Hello there.',
      'user:Second',
    ]);
    expect((await stored(ctx.app, cookie, id)).conversation.title).toBe('First');
  });

  it('keeps the partial reply and reports an error when the model fails mid-stream', async () => {
    const ctx = setupApp();
    const cookie = await signIn(ctx, 'alice');
    const id = await newChat(ctx.app, cookie);
    ctx.model.reply = ['Half a', new Error('Ollama: model crashed')];
    const { events } = await say(ctx.app, cookie, id, 'Hi');
    expect(events.at(-1)).toEqual({ type: 'error', error: 'Ollama: model crashed' });
    expect((await stored(ctx.app, cookie, id)).messages.map((m) => m.content)).toEqual(['Hi', 'Half a']);
  });

  it('treats an empty reply as an error and saves no assistant message', async () => {
    const ctx = setupApp();
    const cookie = await signIn(ctx, 'alice');
    const id = await newChat(ctx.app, cookie);
    ctx.model.reply = ['  '];
    const { events } = await say(ctx.app, cookie, id, 'Hi');
    expect(events.at(-1)?.type).toBe('error');
    expect((await stored(ctx.app, cookie, id)).messages).toHaveLength(1);
  });

  it('rejects empty and oversized messages without saving them or calling the model', async () => {
    const ctx = setupApp();
    const cookie = await signIn(ctx, 'alice');
    const id = await newChat(ctx.app, cookie);
    expect((await say(ctx.app, cookie, id, '   ')).res.status).toBe(400);
    expect((await say(ctx.app, cookie, id, 'x'.repeat(16_001))).res.status).toBe(400);
    expect((await stored(ctx.app, cookie, id)).messages).toHaveLength(0);
    expect(ctx.model.calls).toHaveLength(0);
  });

  it('renames and deletes chats', async () => {
    const ctx = setupApp();
    const cookie = await signIn(ctx, 'alice');
    const id = await newChat(ctx.app, cookie);
    await say(ctx.app, cookie, id, 'Hi');
    expect((await call(ctx.app, cookie, 'PATCH', `/conversations/${id}`, { title: '' })).status).toBe(400);
    expect((await call(ctx.app, cookie, 'PATCH', `/conversations/${id}`, { title: 'Radio' })).status).toBe(200);
    expect((await stored(ctx.app, cookie, id)).conversation.title).toBe('Radio');
    expect((await call(ctx.app, cookie, 'DELETE', `/conversations/${id}`)).status).toBe(200);
    expect((await call(ctx.app, cookie, 'GET', `/conversations/${id}`)).status).toBe(404);
    expect((ctx.db.prepare('SELECT count(*) AS n FROM messages').get() as { n: number }).n).toBe(0);
  });
});

describe("the send time on the user's messages", () => {
  const STAMP = String.raw`\[(?:[A-Z][a-z]{2} )?\d{1,2}:\d{2} [AP]M\]`;
  const userMessages = (prompt: { role: string; content: string }[]) => prompt.filter((m) => m.role === 'user').map((m) => m.content);
  const setTimes = (ctx: ReturnType<typeof setupApp>, id: number, times: string[]) => {
    const ids = ctx.db.prepare('SELECT id FROM messages WHERE conversation_id = ? ORDER BY id').all(id) as { id: number }[];
    times.forEach((t, i) => ctx.db.prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(t, ids[i]!.id));
  };

  it('starts each of their messages with when it was sent, from the stored time; never the replies, never stored', async () => {
    const ctx = setupApp();
    const cookie = await signIn(ctx, 'alice');
    const id = await newChat(ctx.app, cookie);
    await say(ctx.app, cookie, id, 'first');
    await say(ctx.app, cookie, id, 'second');
    setTimes(ctx, id, ['2026-02-14 17:40:00', '2026-02-14 17:40:20', '2026-02-14 17:45:00', '2026-02-14 17:45:10']);
    await say(ctx.app, cookie, id, 'third');

    const prompt = ctx.model.calls.at(-1)!;
    const [first, second, third] = userMessages(prompt);
    expect(first).toBe(`${sentAt('2026-02-14 17:40:00', undefined)} first`);
    expect(first).toMatch(/^\[[A-Z][a-z]{2} /); // the chat's first message names the day
    expect(second).toBe(`${sentAt('2026-02-14 17:45:00', '2026-02-14 17:40:20')} second`);
    expect(second).toMatch(new RegExp(`^\\[\\d{1,2}:\\d{2} [AP]M\\] second$`)); // the same day: the time alone
    // Days later: after the notes, the newest names its day.
    expect(third).toMatch(new RegExp(`\\[alice's message\\]\\n\\[[A-Z][a-z]{2} \\d{1,2}:\\d{2} [AP]M\\] third$`));
    expect(prompt.filter((m) => m.role === 'assistant').map((m) => m.content)).toEqual(['Hello there.', 'Hello there.']);
    const stored = ctx.db.prepare('SELECT content FROM messages WHERE conversation_id = ? ORDER BY id').all(id) as { content: string }[];
    expect(stored.map((m) => m.content)).toEqual(['first', 'Hello there.', 'second', 'Hello there.', 'third', 'Hello there.']);
  });

  it('never changes a stamp once written, so everything before the newest message reads the same next turn', async () => {
    const ctx = setupApp();
    const cookie = await signIn(ctx, 'alice');
    const id = await newChat(ctx.app, cookie);
    for (const text of ['one', 'two', 'three']) await say(ctx.app, cookie, id, text);
    const [, second, third] = ctx.model.calls;
    expect(third!.slice(0, second!.length)).toEqual(second); // the cached start still matches
    expect(userMessages(third!).every((m) => new RegExp(`^${STAMP} `).test(m))).toBe(true);
  });

  it('works the day out from the whole chat, so folding the message before into the summary changes no stamp', async () => {
    const ctx = setupApp();
    const cookie = await signIn(ctx, 'alice');
    const id = await newChat(ctx.app, cookie);
    await say(ctx.app, cookie, id, 'first');
    await say(ctx.app, cookie, id, 'second');
    setTimes(ctx, id, ['2026-02-14 17:40:00', '2026-02-14 17:40:20', '2026-02-14 17:45:00', '2026-02-14 17:45:10']);
    const firstReply = (ctx.db.prepare('SELECT id FROM messages WHERE conversation_id = ? ORDER BY id LIMIT 1 OFFSET 1').get(id) as { id: number }).id;
    ctx.db.prepare("UPDATE conversations SET summary = 'Earlier.', summary_through_message_id = ? WHERE id = ?").run(firstReply, id);
    await say(ctx.app, cookie, id, 'third');
    expect(userMessages(ctx.model.calls.at(-1)!)[0]).toBe(`${sentAt('2026-02-14 17:45:00', '2026-02-14 17:40:20')} second`);
  });
});

describe('isolation between users', () => {
  it("never lets one user see, change or post to another user's chat", async () => {
    const ctx = setupApp();
    const alice = await signIn(ctx, 'alice');
    const bob = await signIn(ctx, 'bob');
    const id = await newChat(ctx.app, alice);
    await say(ctx.app, alice, id, 'private thoughts');

    expect(await (await call(ctx.app, bob, 'GET', '/conversations')).json()).toEqual([]);
    expect((await call(ctx.app, bob, 'GET', `/conversations/${id}`)).status).toBe(404);
    expect((await call(ctx.app, bob, 'PATCH', `/conversations/${id}`, { title: 'mine now' })).status).toBe(404);
    expect((await call(ctx.app, bob, 'DELETE', `/conversations/${id}`)).status).toBe(404);
    expect((await say(ctx.app, bob, id, 'hijack')).res.status).toBe(404);

    const chat = await stored(ctx.app, alice, id);
    expect(chat.conversation.title).toBe('private thoughts');
    expect(chat.messages).toHaveLength(2);
    expect(ctx.model.calls).toHaveLength(1);
  });

  it('requires a session for every chat route', async () => {
    const { app } = setupApp();
    for (const [method, path] of [
      ['GET', '/conversations'],
      ['POST', '/conversations'],
      ['GET', '/conversations/1'],
      ['POST', '/conversations/1/messages'],
    ] as const) {
      expect((await call(app, '', method, path)).status).toBe(401);
    }
  });
});

describe('fitting history into the context window', () => {
  const msg = (role: ChatMessage['role'], content: string): ChatMessage => ({ role, content });

  it('keeps the system prompt and drops the oldest turns first', () => {
    const history = [msg('user', 'a'.repeat(350)), msg('assistant', 'b'.repeat(350)), msg('user', 'c'.repeat(350))];
    const budget = estimateTokens('sys') + 2 * estimateTokens('c'.repeat(350));
    const fitted = fitHistory('sys', history, budget);
    expect(fitted.map((m) => m.content[0])).toEqual(['s', 'b', 'c']);
  });

  it('always keeps the latest message, even if it alone is over budget', () => {
    const fitted = fitHistory('sys', [msg('user', 'old'), msg('user', 'x'.repeat(10_000))], 10);
    expect(fitted).toHaveLength(2);
    expect(fitted[1]!.content).toHaveLength(10_000);
  });
});

describe('titles', () => {
  it('collapses whitespace and shortens long first messages', () => {
    expect(titleFrom('  hello\n\nthere ')).toBe('hello there');
    const long = titleFrom('word '.repeat(30));
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('the "loading the model" notice', () => {
  // The fake model's first word waits briefly, as a real model's does, so the check (answered at
  // once) lands first, deterministically.
  const slowStart = (ctx: ReturnType<typeof setupApp>) => (ctx.model.gate = new Promise((r) => setTimeout(r, 30)));
  const types = (events: { type: string }[]) => events.map((e) => e.type);

  it('says the model is loading, before the first word, when Ollama has unloaded it', async () => {
    const ctx = setupApp({ modelLoaded: { answer: false } });
    const cookie = await signIn(ctx, 'alice');
    slowStart(ctx);
    const { events } = await say(ctx.app, cookie, await newChat(ctx.app, cookie), 'Bonjour');
    expect(types(events).slice(0, 3)).toEqual(['start', 'loading', 'delta']);
    expect(types(events).at(-1)).toBe('done');
  });

  it('says nothing when the model is loaded, or when it can\'t tell', async () => {
    for (const answer of [true, undefined]) {
      const ctx = setupApp({ modelLoaded: { answer } });
      const cookie = await signIn(ctx, 'alice');
      slowStart(ctx);
      const { events } = await say(ctx.app, cookie, await newChat(ctx.app, cookie), 'Bonjour');
      expect(types(events)).not.toContain('loading');
      expect(ctx.model.loadedChecks).toEqual([false]);
    }
  });

  it('never says it once words are arriving (a slow check landing mid-reply)', async () => {
    // Words every 40 ms; the check answers at 50 ms, after the first word and before the last.
    const ctx = setupApp({ modelLoaded: { answer: false, delayMs: 50 } });
    const cookie = await signIn(ctx, 'alice');
    ctx.model.reply = ['Bon', 'jour', ' !', ' Ça', ' va ?'];
    ctx.model.chunkDelayMs = 40;
    const { events } = await say(ctx.app, cookie, await newChat(ctx.app, cookie), 'Bonjour');
    expect(types(events).filter((t) => t === 'delta')).toHaveLength(5);
    expect(types(events)).not.toContain('loading');
  });

  it('asks about the thinking model when the reply thinks', async () => {
    const ctx = setupApp({ modelLoaded: { answer: true } });
    const cookie = await signIn(ctx, 'alice');
    const id = await newChat(ctx.app, cookie);
    await (await call(ctx.app, cookie, 'POST', `/conversations/${id}/messages`, { content: 'Bonjour', think: true })).text();
    expect(ctx.model.loadedChecks).toEqual([true]);
  });
});

describe('a reply outlives its connection', () => {
  type Event = { type: string; text?: string; messageId?: number };
  /** Reads a reply stream until `until` matches an event; returns the reader (still open) and what came. */
  async function readUntil(res: Response, until: (e: Event) => boolean) {
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const events: Event[] = [];
    let buffered = '';
    while (!events.some(until)) {
      const { done, value } = await reader.read();
      if (done) break;
      buffered += decoder.decode(value, { stream: true });
      const lines = buffered.split('\n');
      buffered = lines.pop()!;
      events.push(...lines.filter(Boolean).map((l) => JSON.parse(l) as Event));
    }
    return { reader, events };
  }
  const state = async (app: TestApp, cookie: string, id: number) =>
    (await (await call(app, cookie, 'GET', `/conversations/${id}`)).json()) as {
      replying: boolean;
      messages: { id: number; role: string; content: string }[];
    };
  async function untilDone(app: TestApp, cookie: string, id: number) {
    for (let i = 0; i < 200; i++) {
      const now = await state(app, cookie, id);
      if (!now.replying) return now;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('still replying');
  }

  async function midReply() {
    const ctx = setupApp();
    const cookie = await signIn(ctx, 'alice');
    const id = await newChat(ctx.app, cookie);
    ctx.model.reply = ['Bon', 'jour', ', ça', ' va', ' ?'];
    ctx.model.chunkDelayMs = 20;
    const res = await call(ctx.app, cookie, 'POST', `/conversations/${id}/messages`, { content: 'Salut' });
    const { reader, events } = await readUntil(res, (e) => e.type === 'delta');
    return { ctx, cookie, id, reader, events };
  }

  it('finishes and saves the whole reply when the browser goes away (a locked phone)', async () => {
    const { ctx, cookie, id, reader } = await midReply();
    expect((await state(ctx.app, cookie, id)).replying).toBe(true);
    await reader.cancel(); // what the server sees when the connection closes
    const after = await untilDone(ctx.app, cookie, id);
    expect(after.messages.map((m) => m.content)).toEqual(['Salut', 'Bonjour, ça va ?']);
  });

  it('stops on request, keeps what was written, and says so on the stream', async () => {
    const { ctx, cookie, id, reader } = await midReply();
    const res = await call(ctx.app, cookie, 'POST', `/conversations/${id}/stop`);
    expect(await res.json()).toEqual({ stopped: true });
    const rest: Event[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest.push(...new TextDecoder().decode(value).split('\n').filter(Boolean).map((l) => JSON.parse(l) as Event));
    }
    const stopped = rest.find((e) => e.type === 'stopped');
    const after = await state(ctx.app, cookie, id);
    expect(after.replying).toBe(false);
    const saved = after.messages.at(-1)!;
    expect(saved.role).toBe('assistant');
    expect(stopped?.messageId).toBe(saved.id);
    expect('Bonjour, ça va ?'.startsWith(saved.content)).toBe(true);
    expect(saved.content).not.toBe('Bonjour, ça va ?');
  });

  it('refuses a second reply in the same chat while one is being written', async () => {
    const { ctx, cookie, id, reader } = await midReply();
    const second = await call(ctx.app, cookie, 'POST', `/conversations/${id}/messages`, { content: 'Allô ?' });
    expect(second.status).toBe(409);
    expect((await call(ctx.app, cookie, 'POST', `/conversations/${id}/retry`, {})).status).toBe(409);
    await reader.cancel();
    const after = await untilDone(ctx.app, cookie, id);
    expect(after.messages.map((m) => m.content)).toEqual(['Salut', 'Bonjour, ça va ?']);
  });

  it("can't be seen or stopped by another user", async () => {
    const { ctx, cookie, id, reader } = await midReply();
    const bob = await signIn(ctx, 'bob');
    expect(await (await call(ctx.app, bob, 'POST', `/conversations/${id}/stop`)).json()).toEqual({ stopped: false });
    expect((await call(ctx.app, bob, 'GET', `/conversations/${id}`)).status).toBe(404);
    await reader.cancel();
    expect((await untilDone(ctx.app, cookie, id)).messages.at(-1)!.content).toBe('Bonjour, ça va ?');
  });
});
