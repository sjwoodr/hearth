import { describe, expect, it } from 'vitest';
import { call, setupApp, signIn, unstamp } from './testing.ts';

type Event = { type: string; [k: string]: unknown };
type Stored = { messages: { id: number; role: string; content: string }[] };

async function chatWith(turns: [string, string][], opts: Parameters<typeof setupApp>[0] = {}) {
  const ctx = setupApp(opts);
  const alice = await signIn(ctx, 'alice');
  const id = ((await (await call(ctx.app, alice, 'POST', '/conversations')).json()) as { id: number }).id;
  for (const [said, reply] of turns) {
    ctx.model.reply = [reply];
    await (await call(ctx.app, alice, 'POST', `/conversations/${id}/messages`, { content: said })).text();
  }
  const messages = async (cookie = alice) => ((await (await call(ctx.app, cookie, 'GET', `/conversations/${id}`)).json()) as Stored).messages;
  const remove = (messageId: number, withReply: boolean, cookie = alice) =>
    call(ctx.app, cookie, 'DELETE', `/conversations/${id}/messages/${messageId}${withReply ? '?withReply=1' : ''}`);
  return { ...ctx, alice, id, messages, remove };
}

const TURNS: [string, string][] = [
  ['Tell me about lighthouses.', 'Lighthouses guide ships.'],
  ['What about the pyramids?', 'The pyramids are in Giza.'],
  ['And the moon?', 'The moon is far away.'],
];

describe('deleting a message', () => {
  it('takes one of their messages and the reply after it out of the chat, its search and what the model reads next', async () => {
    const ctx = await chatWith(TURNS);
    const before = await ctx.messages();
    const pyramids = before.find((m) => m.content === 'What about the pyramids?')!;
    const res = await ctx.remove(pyramids.id, true);
    expect(res.status).toBe(200);
    const reply = before[before.indexOf(pyramids) + 1]!;
    expect(await res.json()).toEqual({ deleted: [pyramids.id, reply.id] });
    expect((await ctx.messages()).map((m) => m.content)).toEqual([
      'Tell me about lighthouses.',
      'Lighthouses guide ships.',
      'And the moon?',
      'The moon is far away.',
    ]);
    // Search's index lets go of both; the rest is still found.
    const search = async (q: string) => (await (await call(ctx.app, ctx.alice, 'GET', `/search?q=${q}`)).json()) as unknown[];
    expect(await search('pyramids')).toEqual([]);
    expect(await search('Giza')).toEqual([]);
    expect((await search('lighthouses')).length).toBeGreaterThan(0);
    // The next reply's prompt doesn't have them.
    ctx.model.reply = ['Sure.'];
    await (await call(ctx.app, ctx.alice, 'POST', `/conversations/${ctx.id}/messages`, { content: 'Thanks.' })).text();
    const prompt = ctx.model.calls.at(-1)!.map((m) => unstamp(m.content)).join('\n');
    expect(prompt).not.toContain('pyramids');
    expect(prompt).not.toContain('Giza');
    expect(prompt).toContain('Lighthouses guide ships.');
  });

  it('leaves the reply when the box is unticked, and takes no more than the one reply right after', async () => {
    const ctx = await chatWith(TURNS);
    const before = await ctx.messages();
    const moon = before.find((m) => m.content === 'And the moon?')!;
    expect(await (await ctx.remove(moon.id, false)).json()).toEqual({ deleted: [moon.id] });
    expect((await ctx.messages()).map((m) => m.content)).toContain('The moon is far away.');
    // Its reply now follows another reply, not a message of theirs: deleting the one before takes only its own reply.
    const pyramids = before.find((m) => m.content === 'What about the pyramids?')!;
    expect(((await (await ctx.remove(pyramids.id, true)).json()) as { deleted: number[] }).deleted).toHaveLength(2);
    expect((await ctx.messages()).map((m) => m.content)).toEqual(['Tell me about lighthouses.', 'Lighthouses guide ships.', 'The moon is far away.']);
  });

  it("never takes their next message as the reply, when a message of theirs went unanswered", async () => {
    const ctx = await chatWith([['First question?', 'First answer.']]);
    ctx.model.reply = [new Error('the model fell over')];
    await (await call(ctx.app, ctx.alice, 'POST', `/conversations/${ctx.id}/messages`, { content: 'Unanswered?' })).text();
    ctx.model.reply = ['Third answer.'];
    await (await call(ctx.app, ctx.alice, 'POST', `/conversations/${ctx.id}/messages`, { content: 'Third question?' })).text();
    const before = await ctx.messages();
    const unanswered = before.find((m) => m.content === 'Unanswered?')!;
    expect(before[before.indexOf(unanswered) + 1]!.role).toBe('user');
    expect(await (await ctx.remove(unanswered.id, true)).json()).toEqual({ deleted: [unanswered.id] });
    expect((await ctx.messages()).map((m) => m.content)).toEqual(['First question?', 'First answer.', 'Third question?', 'Third answer.']);
  });

  it("takes a search card waiting on the message with it", async () => {
    const ctx = await chatWith([], { webSearch: true });
    ctx.model.asks = ['lighthouse history'];
    const events = (await (await call(ctx.app, ctx.alice, 'POST', `/conversations/${ctx.id}/messages`, { content: 'Who built the first lighthouse?' })).text())
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Event);
    expect(events.some((e) => e.type === 'search')).toBe(true);
    expect(ctx.db.prepare('SELECT count(*) AS n FROM pending_searches').get()).toEqual({ n: 1 });
    const asked = (await ctx.messages()).find((m) => m.role === 'user')!;
    await ctx.remove(asked.id, true);
    expect(ctx.db.prepare('SELECT count(*) AS n FROM pending_searches').get()).toEqual({ n: 0 });
  });

  it("refuses someone else's chat, a reply, a message from another chat, and a chat with a reply being written", async () => {
    const ctx = await chatWith(TURNS);
    const before = await ctx.messages();
    const bob = await signIn(ctx, 'bob');
    expect((await ctx.remove(before[0]!.id, true, bob)).status).toBe(404);
    expect((await ctx.remove(before[1]!.id, false)).status).toBe(404); // a reply: only their own messages have the ×
    const other = ((await (await call(ctx.app, ctx.alice, 'POST', '/conversations')).json()) as { id: number }).id;
    expect((await call(ctx.app, ctx.alice, 'DELETE', `/conversations/${other}/messages/${before[0]!.id}`)).status).toBe(404);
    expect((await call(ctx.app, ctx.alice, 'DELETE', `/conversations/${ctx.id}/messages/nope`)).status).toBe(404);
    // A reply being written: wait for it.
    let release!: () => void;
    ctx.model.gate = new Promise<void>((r) => (release = r));
    ctx.model.reply = ['Slowly.'];
    const writing = call(ctx.app, ctx.alice, 'POST', `/conversations/${ctx.id}/messages`, { content: 'One more?' });
    await new Promise((r) => setTimeout(r, 20));
    expect((await ctx.remove(before[0]!.id, true)).status).toBe(409);
    release();
    await (await writing).text();
    expect((await ctx.messages()).length).toBe(before.length + 2);
    expect((await ctx.remove(before[0]!.id, true)).status).toBe(200);
  });
});
