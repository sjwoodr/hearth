import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { NON_COMMERCIAL_VOICES, pocketTts, pocketVoices } from './pocket-tts.ts';

type Sent = { url: string; text: string; voice: string };

/** A fake Pocket TTS: records each request and answers with a stream the test ends when it likes. */
function fakeServer(status = 200) {
  const sent: Sent[] = [];
  const open: ReadableStreamDefaultController<Uint8Array>[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    const form = init.body as FormData;
    sent.push({ url, text: String(form.get('text')), voice: String(form.get('voice_url')) });
    if (status !== 200) return new Response('nope', { status });
    const body = new ReadableStream<Uint8Array>({ start: (c) => void open.push(c) });
    return new Response(body, { status, headers: { 'Content-Type': 'audio/wav' } });
  }) as typeof fetch;
  return { sent, open, fetcher };
}

const drain = async (stream: ReadableStream<Uint8Array>) => {
  const reader = stream.getReader();
  const got: number[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return got;
    got.push(...value);
  }
};
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('Pocket TTS', () => {
  it('offers no voice from a non-commercial recording, and the image never fetches one', () => {
    for (const language of ['english', 'french'] as const) {
      for (const voice of NON_COMMERCIAL_VOICES) expect(pocketVoices(language)).not.toContain(`pocket:${voice}`);
    }
    const prefetch = fs.readFileSync(path.join(import.meta.dirname, '../deploy/pocket-tts/prefetch.py'), 'utf8');
    const fetched = [...prefetch.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
    for (const voice of NON_COMMERCIAL_VOICES) expect(fetched).not.toContain(voice);
    // What the image fetches is what hearth offers.
    expect(new Set(fetched.filter((v) => !['english', 'french'].includes(v!)))).toEqual(
      new Set(pocketVoices('french').map((v) => v.slice('pocket:'.length))),
    );
  });

  it('is off without a server', () => {
    expect(pocketTts({})).toBeUndefined();
    expect(pocketTts({ english: '' })).toBeUndefined();
    expect(pocketTts({ french: 'http://fr:8000' })!.languages).toEqual(['french']);
  });

  it("asks the language's server for the catalog voice and streams its WAV through", async () => {
    const server = fakeServer();
    const tts = pocketTts({ english: 'http://en:8000', french: 'http://fr:8000/' }, server.fetcher)!;
    const audio = tts.speak('french', 'Bonjour !', 'pocket:estelle');
    await tick();
    server.open[0]!.enqueue(new Uint8Array([82, 73, 70, 70]));
    server.open[0]!.close();
    expect(await drain(await audio)).toEqual([82, 73, 70, 70]);
    expect(server.sent).toEqual([{ url: 'http://fr:8000/tts', text: 'Bonjour !', voice: 'estelle' }]);
  });

  it("refuses a voice it doesn't have, or a language without a server, without asking", async () => {
    const server = fakeServer();
    const tts = pocketTts({ english: 'http://en:8000' }, server.fetcher)!;
    await expect(tts.speak('english', 'Hi', 'pocket:estelle')).rejects.toThrow(/No Pocket TTS voice/);
    await expect(tts.speak('english', 'Hi', 'female-american-english')).rejects.toThrow(/No Pocket TTS voice/);
    await expect(tts.speak('english', 'Hi', 'pocket:../../etc')).rejects.toThrow(/No Pocket TTS voice/);
    await expect(tts.speak('french', 'Salut', 'pocket:eve')).rejects.toThrow(/No Pocket TTS voice/);
    expect(server.sent).toEqual([]);
    expect(pocketVoices('english').every((v) => v.startsWith('pocket:'))).toBe(true);
  });

  it('asks each server one piece at a time, until its last byte, and the two languages independently', async () => {
    const server = fakeServer();
    const tts = pocketTts({ english: 'http://en:8000', french: 'http://fr:8000' }, server.fetcher)!;
    const first = tts.speak('english', 'one', 'pocket:eve');
    const second = tts.speak('english', 'two', 'pocket:eve');
    const french = tts.speak('french', 'trois', 'pocket:estelle');
    await tick();
    expect(server.sent.map((s) => s.text)).toEqual(['one', 'trois']);
    const reading = drain(await first);
    await tick();
    expect(server.sent).toHaveLength(2); // the first is still streaming
    server.open[0]!.close();
    await reading;
    await tick();
    expect(server.sent.map((s) => s.text)).toEqual(['one', 'trois', 'two']);
    server.open[2]!.close();
    await drain(await second);
    server.open[1]!.close();
    await drain(await french);
  });

  it('lets the next one go when a listener leaves mid-stream, or the server fails', async () => {
    const server = fakeServer();
    const tts = pocketTts({ english: 'http://en:8000' }, server.fetcher)!;
    const left = await tts.speak('english', 'one', 'pocket:eve');
    const next = tts.speak('english', 'two', 'pocket:eve');
    await left.cancel();
    await tick();
    expect(server.sent.map((s) => s.text)).toEqual(['one', 'two']);
    server.open[1]!.close();
    await drain(await next);

    const failing = fakeServer(500);
    const broken = pocketTts({ english: 'http://en:8000' }, failing.fetcher)!;
    await expect(broken.speak('english', 'one', 'pocket:eve')).rejects.toThrow(/500/);
    await expect(broken.speak('english', 'two', 'pocket:eve')).rejects.toThrow(/500/); // not stuck behind the first
    expect(failing.sent).toHaveLength(2);
  });
});
