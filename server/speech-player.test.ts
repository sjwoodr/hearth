// The page's reading-aloud player against a fake Web Audio, for what iOS does to it: Safari interrupts the
// audio output when it goes to the background, and resuming it afterwards can leave it stuck with its clock
// stopped, so audio scheduled on it never plays and the button would stay on Stop forever.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

type FakeSource = { buffer: unknown; connect(): void; start(at: number): void; stop(): void; onended: (() => void) | null };

class FakeAudio {
  static made: FakeAudio[] = [];
  state = 'running';
  /** A clock that never moves, like a stuck iOS output; otherwise it runs with the (fake) time. */
  stuck = false;
  closed = false;
  resumed = 0;
  sources: FakeSource[] = [];
  destination = {};
  private readonly t0 = performance.now();
  constructor() {
    FakeAudio.made.push(this);
  }
  get currentTime(): number {
    return this.stuck ? 0 : (performance.now() - this.t0) / 1000;
  }
  resume() {
    this.resumed++;
    return Promise.resolve();
  }
  close() {
    this.state = 'closed';
    this.closed = true;
    return Promise.resolve();
  }
  createBuffer(_channels: number, length: number, rate: number) {
    return { duration: length / rate, copyToChannel() {} };
  }
  createBufferSource(): FakeSource {
    const source: FakeSource = { buffer: null, connect() {}, start() {}, stop() {}, onended: null };
    this.sources.push(source);
    return source;
  }
}

/** A 16-bit mono WAV of `samples` quiet samples at 24 kHz. */
function wav(samples: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(44 + samples * 2);
  const view = new DataView(out.buffer);
  const text = (at: number, s: string) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + samples * 2, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 24_000, true);
  view.setUint32(28, 48_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, samples * 2, true);
  for (let i = 0; i < samples; i++) view.setInt16(44 + i * 2, (i % 50) * 100, true);
  return out;
}

const page = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
let speech: typeof import('../client/src/speech.ts');

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] });
  FakeAudio.made = [];
  page.visibilityState = 'visible';
  vi.stubGlobal('__HEARTH_VERSION__', 'test');
  vi.stubGlobal('document', page);
  vi.stubGlobal('AudioContext', FakeAudio);
  vi.stubGlobal('fetch', async (path: string) => {
    if (path === '/api/voices') {
      const both = { english: 'v', french: 'v' };
      return Response.json({ voices: ['v'], byLanguage: { english: ['v'], french: ['v'] }, chosen: both, defaults: both });
    }
    if (path === '/api/speech') return new Response(wav(24_000)); // a second of audio
    throw new Error(`unexpected ${path}`);
  });
  vi.resetModules();
  speech = await import('../client/src/speech.ts');
  await speech.loadVoices();
});

afterEach(() => {
  speech.stopSpeaking();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('reading aloud on a stuck audio output', () => {
  test('an output that is not running is replaced at the next tap, not resumed', async () => {
    speech.toggleSpeaking('a', 'Hello there.');
    await vi.advanceTimersByTimeAsync(100);
    speech.stopSpeaking();
    const first = FakeAudio.made[0]!;
    first.state = 'interrupted'; // what Safari reports after the page was in the background
    const before = first.sources.length;

    speech.toggleSpeaking('b', 'Hello again.');
    expect(FakeAudio.made).toHaveLength(2);
    expect(first.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeAudio.made[1]!.sources.length).toBeGreaterThan(1); // the silent unlock, then the audio
    expect(first.sources).toHaveLength(before); // nothing more went to the old one
  });

  test('a running output is kept from tap to tap', async () => {
    speech.toggleSpeaking('a', 'Hello there.');
    await vi.advanceTimersByTimeAsync(100);
    speech.toggleSpeaking('b', 'Hello again.');
    expect(FakeAudio.made).toHaveLength(1);
    expect(FakeAudio.made[0]!.closed).toBe(false);
  });

  test('audio stuck on a clock that does not move gives up after STALLED_MS, and the next tap starts afresh', async () => {
    speech.toggleSpeaking('a', 'Hello there.');
    const out = FakeAudio.made[0]!;
    out.stuck = true; // says running, but its clock never moves
    await vi.advanceTimersByTimeAsync(speech.STALLED_MS - 500);
    expect(speech.speechState().playing).toBe('a');
    expect(speech.speechState().failed).toBeNull();

    await vi.advanceTimersByTimeAsync(1000);
    expect(speech.speechState().playing).toBeNull();
    expect(speech.speechState().failed).toEqual({ key: 'a', message: "The audio didn't start. Tap the speaker again." });
    expect(out.closed).toBe(true);

    speech.toggleSpeaking('a', 'Hello there.');
    expect(FakeAudio.made).toHaveLength(2); // even though the old one said it was running
    expect(speech.speechState().failed).toBeNull();
  });

  test('a clock that moves never trips it', async () => {
    speech.toggleSpeaking('a', 'Hello there.');
    await vi.advanceTimersByTimeAsync(speech.STALLED_MS * 3);
    expect(speech.speechState().failed).toBeNull();
    expect(FakeAudio.made[0]!.closed).toBe(false);
  });

  test('a hidden page never trips it (iOS may hold the clock while the screen is locked)', async () => {
    speech.toggleSpeaking('a', 'Hello there.');
    FakeAudio.made[0]!.stuck = true;
    page.visibilityState = 'hidden';
    await vi.advanceTimersByTimeAsync(speech.STALLED_MS * 3);
    expect(speech.speechState().playing).toBe('a');
    expect(speech.speechState().failed).toBeNull();
  });

  test('nothing scheduled yet (still arriving) never trips it', async () => {
    let release!: () => void;
    const arrived = new Promise<void>((resolve) => (release = resolve));
    vi.stubGlobal('fetch', async () => {
      await arrived;
      return new Response(wav(24_000));
    });
    speech.toggleSpeaking('a', 'Hello there.');
    FakeAudio.made[0]!.stuck = true;
    await vi.advanceTimersByTimeAsync(speech.STALLED_MS * 2);
    expect(speech.speechState().failed).toBeNull();
    release();
  });
});
