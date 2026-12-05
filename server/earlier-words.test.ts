import { describe, expect, it } from 'vitest';
import { estimateTokens } from './context.ts';
import type { DB } from './db.ts';
import { EARLIER_WORDS_TOKENS, earlierWords, LONG_MESSAGE_CHARS, type EarlierMessage } from './earlier-words.ts';
import { login, ORIGIN, sessionCookie, setupApp, type TestApp } from './testing.ts';
import { createUser } from './users.ts';

const said = (content: string, stamp = '[8:43 PM] ', images = 0): EarlierMessage => ({ stamp, content, images });

describe('earlierWords', () => {
  it('lists their messages oldest first, each after its stamp, under a heading that names them', () => {
    const text = earlierWords('Sam', [said('Done working for the day', '[Fri 8:43 PM] '), said('Last year my mother came along', '[9:00 PM] ')], 1000);
    expect(text.split('\n')[0]).toBe("## Sam's own words from earlier");
    expect(text).toContain("What Sam wrote in the part of this conversation summarized above, word for word, oldest first.");
    expect(text).toContain("Your replies to these aren't shown; the summary covers them.");
    expect(text).toContain('[Fri 8:43 PM] Done working for the day\n\n[9:00 PM] Last year my mother came along');
    expect(text).not.toContain('left out');
  });

  it('is empty with no messages, only blank ones, or a cap of 0', () => {
    expect(earlierWords('Sam', [], 1000)).toBe('');
    expect(earlierWords('Sam', [said('   ')], 1000)).toBe('');
    expect(earlierWords('Sam', [said('hello')], 0)).toBe('');
    // A blank one isn't counted as left out.
    expect(earlierWords('Sam', [said('  '), said('hello')], 1000)).not.toContain('left out');
  });

  it('keeps the newest that fit the cap and says how many older ones are left out', () => {
    const messages = Array.from({ length: 10 }, (_, i) => said(`message number ${i} ${'x'.repeat(60)}`, ''));
    const one = estimateTokens(messages[0]!.content);
    const text = earlierWords('Sam', messages, one * 3);
    expect(text).toContain('message number 9');
    expect(text).toContain('message number 7');
    expect(text).not.toContain('message number 6');
    expect(text).toContain('(7 older messages left out.)');
    expect(earlierWords('Sam', messages.slice(0, 2), one)).toContain('(1 older message left out.)');
  });

  it('stops at the first that does not fit: no older short message past a long one', () => {
    const text = earlierWords('Sam', [said('old and short', ''), said(`long ${'q'.repeat(2000)}`, ''), said('newest', '')], 60);
    expect(text).toContain('newest');
    expect(text).not.toContain('old and short');
    expect(text).toContain('(2 older messages left out.)');
  });

  it('shows only the start of a long message, cut at a word, with its length', () => {
    const paste = `${'word '.repeat(300)}THE-END`;
    expect(paste.length).toBeGreaterThan(LONG_MESSAGE_CHARS);
    const text = earlierWords('Sam', [said(paste)], 1000);
    expect(text).not.toContain('THE-END');
    expect(text).toMatch(/\[8:43 PM\] (word ){50,}\[…a long message, 1507 characters; the rest is left out\]/);
    expect(text).not.toMatch(/wor \[…/);
    // At the limit it's still whole.
    const whole = 'y'.repeat(LONG_MESSAGE_CHARS);
    expect(earlierWords('Sam', [said(whole)], 1000)).toContain(whole);
  });

  it('marks messages that came with images, and keeps one that was only an image', () => {
    const text = earlierWords('Sam', [said('look at this', '', 1), said('', '', 2)], 1000);
    expect(text).toContain('[with an image] look at this');
    expect(text).toContain('[with 2 images]');
  });

  it('defaults to a cap of 4096 tokens', () => {
    expect(EARLIER_WORDS_TOKENS).toBe(4096);
  });
});

// Through the chat routes: a chat folded by hand (a summary and its marker), then a message.
async function signedIn(opts: Parameters<typeof setupApp>[0] = {}) {
  const ctx = setupApp(opts);
  await createUser(ctx.db, 'alice', 'a good password');
  return { ...ctx, alice: sessionCookie(await login(ctx.app, 'alice', 'a good password')) };
}

const call = (app: TestApp, cookie: string, method: string, path: string, body?: unknown) =>
  app.request(`/api${path}`, {
    method,
    headers: { Cookie: cookie, Origin: ORIGIN, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const newChat = async (app: TestApp, cookie: string) => ((await (await call(app, cookie, 'POST', '/conversations')).json()) as { id: number }).id;
const say = async (app: TestApp, cookie: string, id: number, content: string) => (await call(app, cookie, 'POST', `/conversations/${id}/messages`, { content })).text();

/** Seeds alternating messages (user first) and folds the first `folded` of them into a summary. */
function seedFolded(db: DB, id: number, messages: string[], folded: number, opts: { noExtraction?: number[] } = {}) {
  const insert = db.prepare('INSERT INTO messages (conversation_id, role, content, no_extraction, created_at) VALUES (?, ?, ?, ?, ?)');
  const ids = messages.map((content, i) =>
    Number(insert.run(id, i % 2 ? 'assistant' : 'user', content, opts.noExtraction?.includes(i) ? 1 : 0, `2026-12-04 20:${String(10 + i).padStart(2, '0')}:00`).lastInsertRowid),
  );
  if (folded) db.prepare('UPDATE conversations SET summary = ?, summary_through_message_id = ? WHERE id = ?').run('Latest: they talked about a cruise.', ids[folded - 1], id);
  return ids;
}

const CHAT = [
  'Last year I went on a cruise with my old mother.',
  'REPLY-ONE: that sounds like a lovely trip.',
  "She's not coming this time.",
  'REPLY-TWO: oh, why not?',
  'She got lost on the boat!',
  'REPLY-THREE: that must have been stressful.',
  'Anyway, the game is on.',
  'REPLY-FOUR: who is playing?',
];

describe('a folded chat sends their earlier words beside the summary', () => {
  it('puts their folded messages, and none of the replies, in the system prompt after the summary', async () => {
    const ctx = await signedIn();
    const id = await newChat(ctx.app, ctx.alice);
    seedFolded(ctx.db, id, CHAT, 4);
    await say(ctx.app, ctx.alice, id, 'Yes you can!');
    const [system, ...history] = ctx.model.calls.at(-1)!;
    const content = system!.content;
    expect(content).toContain("## alice's own words from earlier");
    expect(content.indexOf('## Earlier in this conversation')).toBeLessThan(content.indexOf("## alice's own words from earlier"));
    expect(content).toMatch(/\] Last year I went on a cruise with my old mother\.\n\n\[[^\]]+\] She's not coming this time\./);
    expect(content).not.toContain('REPLY-ONE');
    expect(content).not.toContain('REPLY-TWO');
    // What's after the marker is history as before, not in the block.
    expect(content).not.toContain('She got lost');
    expect(JSON.stringify(history)).toContain('She got lost');
    expect(JSON.stringify(history)).not.toContain('my old mother');
  });

  it('includes their message the fold ended on', async () => {
    const ctx = await signedIn();
    const id = await newChat(ctx.app, ctx.alice);
    seedFolded(ctx.db, id, CHAT, 3);
    await say(ctx.app, ctx.alice, id, 'Yes you can!');
    const [system, ...history] = ctx.model.calls.at(-1)!;
    expect(system!.content).toContain("She's not coming this time.");
    expect(JSON.stringify(history)).not.toContain("She's not coming");
  });

  it('leaves out a message the summary leaves out ([no extraction])', async () => {
    const ctx = await signedIn();
    const id = await newChat(ctx.app, ctx.alice);
    seedFolded(ctx.db, id, CHAT, 4, { noExtraction: [2] });
    await say(ctx.app, ctx.alice, id, 'Yes you can!');
    const system = ctx.model.calls.at(-1)![0]!.content;
    expect(system).toContain('my old mother');
    expect(system).not.toContain("She's not coming");
  });

  it('adds nothing to a chat that never folded, or with the cap at 0', async () => {
    const ctx = await signedIn();
    const id = await newChat(ctx.app, ctx.alice);
    seedFolded(ctx.db, id, CHAT, 0);
    await say(ctx.app, ctx.alice, id, 'Yes you can!');
    expect(ctx.model.calls.at(-1)![0]!.content).not.toContain('own words from earlier');

    const off = await signedIn({ earlierWordsTokens: 0 });
    const folded = await newChat(off.app, off.alice);
    seedFolded(off.db, folded, CHAT, 4);
    await say(off.app, off.alice, folded, 'Yes you can!');
    const system = off.model.calls.at(-1)![0]!.content;
    expect(system).toContain('## Earlier in this conversation');
    expect(system).not.toContain('own words from earlier');
    expect(system).not.toContain('my old mother');
  });

  it('pays for them on top of the budget: the history kept is the same as without them', async () => {
    // Enough unfolded history that the budget trims it; the block must not make it trim more.
    const long = [...CHAT.slice(0, 4), ...Array.from({ length: 40 }, (_, i) => `${i % 2 ? 'REPLY' : 'said'} ${i} ${'z'.repeat(300)}`)];
    const kept = async (earlierWordsTokens: number) => {
      const ctx = await signedIn({ contextBudget: 3000, earlierWordsTokens });
      const id = await newChat(ctx.app, ctx.alice);
      seedFolded(ctx.db, id, long, 4);
      await say(ctx.app, ctx.alice, id, 'Yes you can!');
      const [system, ...history] = ctx.model.calls.at(-1)!;
      return { system: system!.content, history: history.map((m) => m.content) };
    };
    const without = await kept(0);
    const withWords = await kept(4096);
    expect(withWords.system).toContain('my old mother');
    expect(without.history.length).toBeLessThan(40);
    expect(withWords.history).toEqual(without.history);
  });
});
