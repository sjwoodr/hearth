// Reading aloud: a reply, or a word from the lookup popup, in the voices the user picked (Settings):
// French sentences in their French voice, the rest in their English one, each at its language's speed. The server streams
// a WAV as the engine makes it (first sound in ~0.3 s, then 2-6x faster than it plays), so it's played with
// Web Audio block by block as it arrives, not handed to an <audio> element that would wait for the whole
// file; a speed other than 1x is stretched on the way (shared/stretch.ts), keeping the voice's pitch.
// Pieces already heard are kept in memory, so a replay is instant.
import { useEffect, useSyncExternalStore } from 'react';
import { pcm16Decoder, readWavHeader, speechParts, type SpeechLanguage, type SpeechPart } from '../../shared/speech.ts';
import { stretcher, toSpeechRate, type Stretcher } from '../../shared/stretch.ts';
import { api, ApiError } from './api.ts';

export type SpeechState = {
  /** null until the server has answered; false if nothing can read aloud there. */
  available: boolean | null;
  /** Each language's voices: the speech model's, then Pocket TTS's (`pocket:` ids). */
  voices: Record<SpeechLanguage, string[]>;
  /** The user's voice for each language, and the server's. */
  chosen: Record<SpeechLanguage, string>;
  defaults: Record<SpeechLanguage, string>;
  /** What's being read: a key its button chose. */
  playing: string | null;
  /** True until its first sound. */
  waiting: boolean;
  /** The last thing that couldn't be read aloud, and why. */
  failed: { key: string; message: string } | null;
  /** This user's speed for each language (1 is as the voice speaks). */
  rates: Record<SpeechLanguage, number>;
};

const NONE = { english: '', french: '' };
let state: SpeechState = {
  available: null,
  voices: { english: [], french: [] },
  chosen: NONE,
  defaults: NONE,
  playing: null,
  waiting: false,
  failed: null,
  rates: { english: 1, french: 1 },
};
const listeners = new Set<() => void>();
const set = (patch: Partial<SpeechState>) => {
  state = { ...state, ...patch };
  for (const l of listeners) l();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

let loading: Promise<void> | undefined;
/** Asks the server once per page load; `again` asks anew (the voice picker, in case the model came back). */
export function loadVoices(again = false): Promise<void> {
  if (loading && !again) return loading;
  loading = api.voices().then(
    // A server from before Pocket TTS lists one set of voices for both languages.
    (v) => set({ available: true, voices: v.byLanguage ?? { english: v.voices, french: v.voices }, chosen: v.chosen, defaults: v.defaults }),
    () => set({ available: false }),
  );
  return loading;
}

export const speechState = (): SpeechState => state;

export function useSpeech(): SpeechState {
  useEffect(() => void loadVoices(), []);
  return useSyncExternalStore(subscribe, () => state);
}

/** Saves this user's voice for `language`; it applies to the next thing read. */
export async function chooseVoice(language: SpeechLanguage, voice: string): Promise<void> {
  const before = state.chosen[language];
  set({ chosen: { ...state.chosen, [language]: voice } });
  try {
    await api.setVoice(language, voice);
  } catch (err) {
    set({ chosen: { ...state.chosen, [language]: before } });
    throw err;
  }
}

/** The speeds this user's settings say (from /me). */
export const setSpeechRates = (rates: Record<SpeechLanguage, number>) => set({ rates });

// A slider sends a value per step while it's dragged: the player follows each at once (even mid-piece),
// and the server is told once the slider has been still this long.
const SAVE_AFTER_MS = 400;
const saveTimers: Partial<Record<SpeechLanguage, ReturnType<typeof setTimeout>>> = {};

/**
 * This user's speed for `language`, heard from the next ~15 ms of audio on (anything already playing
 * included, within about half a second), and saved once it settles. The promise settles with that save;
 * one replaced by a later move never settles.
 */
export function chooseSpeechRate(language: SpeechLanguage, rate: number): Promise<void> {
  const value = toSpeechRate(rate);
  set({ rates: { ...state.rates, [language]: value } });
  clearTimeout(saveTimers[language]);
  return new Promise((resolve, reject) => {
    saveTimers[language] = setTimeout(() => {
      api.saveSettings({ speechRates: { [language]: value } }).then(() => resolve(), reject);
    }, SAVE_AFTER_MS);
  });
}

// ── playback ──

let context: AudioContext | undefined;
type Run = { key: string; abort: AbortController; sources: Set<AudioBufferSourceNode> };
let run: Run | undefined;

/** Drops the audio output, so the next tap starts a new one. */
function dropAudioOut(): void {
  const old = context;
  context = undefined;
  old?.close().catch(() => {
    // already closed
  });
}

/**
 * The audio output, started inside the tap: iOS only lets Web Audio make sound that a tap began. One that
 * isn't running is replaced, not resumed: iOS interrupts it when Safari goes to the background, and resuming
 * it after that can leave it stuck, its clock stopped, so what's scheduled on it never plays. A tap is
 * allowed to start a new one.
 */
function audioOut(): AudioContext {
  // Safari: play like a video would, even with the ringer switched off.
  try {
    const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
    if (session) session.type = 'playback';
  } catch {
    // older browsers: nothing to set
  }
  if (context && context.state !== 'running') dropAudioOut();
  context ??= new AudioContext();
  if (context.state !== 'running') void context.resume();
  // A moment of silence, so the tap that started this counts as having made a sound.
  const unlock = context.createBufferSource();
  unlock.buffer = context.createBuffer(1, 1, 22050);
  unlock.connect(context.destination);
  unlock.start();
  return context;
}

export function stopSpeaking(): void {
  const current = run;
  if (!current) return;
  run = undefined;
  current.abort.abort();
  for (const source of current.sources) {
    try {
      source.stop();
    } catch {
      // not started yet, or already over
    }
  }
  set({ playing: null, waiting: false });
}

/**
 * Reads `text` (speech text, see shared/speech.ts) aloud, or stops it if `key` is what's playing. Each
 * sentence goes to the voice for its language (`fallback`'s when it shows none), or all of it to
 * `language`'s. Call from a tap.
 */
export function toggleSpeaking(key: string, text: string, opts: { language?: SpeechLanguage; fallback?: SpeechLanguage } = {}): void {
  if (state.playing === key) return stopSpeaking();
  stopSpeaking();
  const parts = speechParts(text, opts);
  // The voices and speed as they are now: a change while this plays applies to the next thing read.
  const voices = state.chosen;
  if (!parts.length || !voices.english || !voices.french) return;
  const out = audioOut();
  const mine: Run = { key, abort: new AbortController(), sources: new Set() };
  run = mine;
  set({ playing: key, waiting: true, failed: null });
  watchClock(out, mine);
  play(out, mine, parts, voices).catch((err) => {
    if (run !== mine) return; // stopped: the abort is what failed
    stopSpeaking();
    set({ failed: { key, message: err instanceof ApiError ? err.message : "Couldn't read that aloud." } });
  });
}

/** How long audio may sit scheduled on a clock that doesn't move before the player gives up on it. */
export const STALLED_MS = 3000;
const WATCH_MS = 250;

/**
 * Gives up on an output whose clock stopped (see `audioOut`) while it has audio to play and the page is
 * shown: otherwise the button would stay on Stop forever. The output is dropped, so another tap starts afresh.
 */
function watchClock(out: AudioContext, mine: Run): void {
  let clock = out.currentTime;
  let since = performance.now();
  const timer = setInterval(() => {
    if (run !== mine) return clearInterval(timer);
    const now = performance.now();
    // Nothing to play yet (still arriving), hidden (iOS may pause it then), or moving: all fine.
    if (mine.sources.size === 0 || pageHidden() || out.currentTime !== clock) {
      clock = out.currentTime;
      since = now;
      return;
    }
    if (now - since < STALLED_MS) return;
    clearInterval(timer);
    stopSpeaking();
    if (context === out) dropAudioOut();
    set({ failed: { key: mine.key, message: "The audio didn't start. Tap the speaker again." } });
  }, WATCH_MS);
}

// The player keeps about AHEAD_S of audio scheduled while the page is visible, stretching the next STEP_S
// of what has arrived whenever the queue runs low, so a speed changed while it plays is heard within about
// that. Both engines make audio several times faster than it plays, so otherwise a whole piece (up to ~20 s)
// would be stretched and scheduled the moment it arrived, at the speed of that moment. A hidden page (another
// tab, a locked phone) may not run again until it's shown, so then everything that has arrived is scheduled
// at once, as it was before the speed could change mid-piece.
const LEAD_S = 0.06; // margin for scheduling a block ahead of the audio clock
const AHEAD_S = 0.5;
const STEP_S = 0.1;
const TICK_MS = 40;

/** One piece's audio: filled as its bytes arrive (or at once, from memory), drained by the pump. */
type Feed = {
  language: SpeechLanguage;
  /** 0 until its WAV header has arrived. */
  sampleRate: number;
  chunks: Float32Array[];
  length: number;
  done: boolean;
  error?: unknown;
};

const add = (feed: Feed, samples: Float32Array) => {
  feed.chunks.push(samples);
  feed.length += samples.length;
};

/** Up to `n` samples off the front of what's waiting. */
function take(feed: Feed, n: number): Float32Array {
  const out = new Float32Array(Math.min(n, feed.length));
  let at = 0;
  while (at < out.length) {
    const chunk = feed.chunks[0]!;
    const used = Math.min(chunk.length, out.length - at);
    out.set(chunk.subarray(0, used), at);
    at += used;
    if (used === chunk.length) feed.chunks.shift();
    else feed.chunks[0] = chunk.subarray(used);
  }
  feed.length -= out.length;
  return out;
}

const pageHidden = () => document.visibilityState === 'hidden';

async function play(out: AudioContext, mine: Run, parts: SpeechPart[], voices: Record<SpeechLanguage, string>) {
  let at = 0; // when the next block starts, on the audio clock
  const queued = () => at - out.currentTime;
  const schedule = (samples: Float32Array, rate: number) => {
    if (run !== mine || !samples.length) return;
    const buffer = out.createBuffer(1, samples.length, rate);
    buffer.copyToChannel(samples as Float32Array<ArrayBuffer>, 0);
    const source = out.createBufferSource();
    source.buffer = buffer;
    source.connect(out.destination);
    const start = Math.max(at, out.currentTime + LEAD_S);
    source.start(start);
    at = start + buffer.duration;
    mine.sources.add(source);
    source.onended = () => {
      mine.sources.delete(source);
      // The last block of the last piece: done.
      if (run === mine && mine.sources.size === 0 && mine.abort.signal.reason === 'done') {
        run = undefined;
        set({ playing: null });
      }
    };
    if (state.waiting) set({ waiting: false });
  };

  let wakeUp: (() => void) | undefined;
  const wake = () => wakeUp?.();
  const feeds: Feed[] = parts.map((p) => ({ language: p.language, sampleRate: 0, chunks: [], length: 0, done: false }));
  // The pieces in order, each asked for once the last has fully arrived (one request at a time), or from memory.
  const fetching = (async () => {
    for (const [i, part] of parts.entries()) {
      const feed = feeds[i]!;
      const voice = voices[part.language];
      const key = `${voice}\n${part.text}`;
      try {
        const kept = heard.get(key);
        if (kept) {
          heard.delete(key); // to the back of the line
          heard.set(key, kept);
          feed.sampleRate = kept.rate;
          add(feed, kept.samples);
        } else {
          await fill(feed, part, voice, mine, wake);
        }
      } catch (err) {
        feed.error = err;
        return;
      } finally {
        feed.done = true;
        wake();
      }
      if (run !== mine) return;
    }
  })();

  // Stretches and schedules what has arrived, at each language's speed as it is now; true once all is scheduled.
  let index = 0;
  let stretch: Stretcher | undefined;
  const pump = (all: boolean): boolean => {
    while (index < feeds.length) {
      if (run !== mine) return true;
      const feed = feeds[index]!;
      if (feed.error) throw feed.error;
      if (feed.sampleRate && !stretch) stretch = stretcher(() => state.rates[feed.language], feed.sampleRate);
      while (stretch && feed.length && (all || queued() < AHEAD_S)) {
        schedule(stretch.push(take(feed, all ? feed.length : Math.round(feed.sampleRate * STEP_S))), feed.sampleRate);
      }
      if (feed.length || !feed.done) return false;
      if (stretch) schedule(stretch.end(), feed.sampleRate);
      stretch = undefined;
      index++;
    }
    return true;
  };
  // Going hidden: schedule everything that's here now, while the page still runs.
  const onHide = () => {
    if (!pageHidden()) return;
    try {
      pump(true);
    } catch {
      // the loop below reports it
    }
  };
  document.addEventListener('visibilitychange', onHide);
  try {
    while (!pump(pageHidden())) {
      await new Promise<void>((resolve) => {
        wakeUp = resolve;
        setTimeout(resolve, TICK_MS);
      });
      wakeUp = undefined;
    }
  } finally {
    document.removeEventListener('visibilitychange', onHide);
  }
  await fetching;
  if (run !== mine) return;
  // Everything is scheduled; the last block's end says when it's over (or now, if nothing was).
  mine.abort.abort('done');
  if (mine.sources.size === 0 && run === mine) {
    run = undefined;
    set({ playing: null });
  }
}

/** One piece from the server, into its feed as its bytes arrive; kept in memory for a replay once whole. */
async function fill(feed: Feed, { text, language }: SpeechPart, voice: string, mine: Run, wake: () => void) {
  const res = await api.speech(text, voice, language, mine.abort.signal);
  const reader = res.body!.getReader();
  let head: Uint8Array = new Uint8Array(0);
  let format: ReturnType<typeof readWavHeader>;
  let decode: ReturnType<typeof pcm16Decoder> | undefined;
  const all: Float32Array[] = []; // as spoken, for a replay at whatever speed
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    let bytes: Uint8Array = value;
    if (!format) {
      head = joinBytes(head, value);
      format = readWavHeader(head);
      if (!format) continue;
      decode = pcm16Decoder(format.channels);
      feed.sampleRate = format.sampleRate;
      bytes = head.subarray(format.dataOffset);
    }
    const samples = decode!(bytes);
    if (!samples.length) continue;
    all.push(samples);
    add(feed, samples);
    wake();
  }
  if (format) remember(`${voice}\n${text}`, join(all, all.reduce((n, s) => n + s.length, 0)), format.sampleRate);
}

// Pieces already heard, newest last. About five minutes of audio at 24 kHz is ~29 MB.
const MAX_KEPT_SAMPLES = 24_000 * 60 * 5;
const heard = new Map<string, { samples: Float32Array; rate: number }>();
let keptSamples = 0;

function remember(key: string, samples: Float32Array, rate: number) {
  if (!samples.length || samples.length > MAX_KEPT_SAMPLES || heard.has(key)) return;
  heard.set(key, { samples, rate });
  keptSamples += samples.length;
  for (const [oldest, kept] of heard) {
    if (keptSamples <= MAX_KEPT_SAMPLES) break;
    heard.delete(oldest);
    keptSamples -= kept.samples.length;
  }
}

function join(parts: Float32Array[], length: number): Float32Array {
  const out = new Float32Array(length);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function joinBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}
