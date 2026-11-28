// Reading aloud faster or slower without changing the voice's pitch (README "Listen"), for learners who
// want French slower and anyone who wants English quicker. Neither speech engine has a speed setting, and
// Web Audio's playbackRate shifts the pitch with the speed (a slow voice drops an octave at 0.5×), so the
// player stretches the samples itself: WSOLA (waveform-similarity overlap-add). It cuts the audio into
// short overlapping frames, takes them from the input at the new pace, and nudges each one a few
// milliseconds to where its waveform best continues the one before, so the joins don't click or buzz.
// It works on audio as it streams in, so the first words still play at once, and the pace is read per
// frame, so a speed changed while it plays is heard from the next frame on.

/** The speed's range and step: a slider from 0.5× to 1.5× in twentieths (21 places). */
export const SPEECH_RATE_MIN = 0.5;
export const SPEECH_RATE_MAX = 1.5;
export const SPEECH_RATE_STEP = 0.05;
/** The speeds marked under the slider. */
export const SPEECH_RATE_MARKS = [0.5, 0.75, 1, 1.25, 1.5] as const;
export type SpeechRate = number;

/** A speed in the range, on a step (allowing for floating point: 0.85 arrives as 0.8500000000000001). */
export const isSpeechRate = (value: unknown): value is SpeechRate => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  if (value < SPEECH_RATE_MIN - 1e-9 || value > SPEECH_RATE_MAX + 1e-9) return false;
  const steps = value / SPEECH_RATE_STEP;
  return Math.abs(steps - Math.round(steps)) < 1e-6;
};

/** The nearest speed on a step, inside the range, as a tidy number (0.85, not 0.8500000000000001). */
export const toSpeechRate = (value: number): SpeechRate => {
  const clamped = Math.min(SPEECH_RATE_MAX, Math.max(SPEECH_RATE_MIN, Number.isFinite(value) ? value : 1));
  return Number((Math.round(clamped / SPEECH_RATE_STEP) * SPEECH_RATE_STEP).toFixed(2));
};

/** "0.85×", "1×", "1.5×". */
export const speechRateLabel = (rate: number) => `${Number(rate.toFixed(2))}×`;

export type Stretcher = {
  /** More input; returns the output that's final so far. */
  push(samples: Float32Array): Float32Array;
  /** No more input: the rest of the output. */
  end(): Float32Array;
};

const FRAME_S = 0.03; // long enough to hold a couple of pitch periods of a low voice
const SEARCH_S = 0.008; // how far a frame may move to line up with the one before

/**
 * A stretcher for mono audio at `sampleRate`, played `rate` times as fast. A fixed 1 passes audio
 * through as is; a function is asked again for every frame (~15 ms of output), so the pace can change
 * while it runs (at 1 it then gives back the input, faded in over its first 15 ms).
 */
export function stretcher(rate: number | (() => number), sampleRate: number): Stretcher {
  if (rate === 1) return { push: (samples) => samples, end: () => new Float32Array(0) };
  const pace = typeof rate === 'function' ? () => toSpeechRate(rate()) : () => rate;
  const frame = 2 * Math.round((sampleRate * FRAME_S) / 2);
  const hop = frame / 2; // output advances half a frame per frame: a Hann window at 50% overlap sums to 1
  const search = Math.round(sampleRate * SEARCH_S);
  const window = new Float32Array(frame);
  for (let i = 0; i < frame; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / frame);

  let input = new Float32Array(0);
  let inputStart = 0; // the input index of input[0] (older input is dropped once no frame can reach it)
  let received = 0;
  let k = 0; // the next frame
  let position = 0; // where the next frame is taken from in the input, before alignment (fractional)
  let previous = 0; // where the last frame was taken from
  let last: { frame: number; position: number; rate: number } | undefined; // the last frame, for the end
  let produced = 0;
  let overlap = new Float32Array(frame); // output from frame k's start on, still being added to

  const at = (index: number) => {
    const i = index - inputStart;
    return i >= 0 && i < input.length ? input[i]! : 0;
  };

  // The frame start near `nominal` whose first half best matches what naturally follows the last frame.
  const bestStart = (nominal: number) => {
    if (k === 0) return 0;
    const follow = previous + hop;
    let best = nominal;
    let bestScore = -Infinity;
    for (let d = -search; d <= search; d++) {
      const start = nominal + d;
      if (start < 0) continue;
      let dot = 0;
      let energy = 1e-9;
      for (let i = 0; i < hop; i++) {
        const x = at(start + i);
        dot += x * at(follow + i);
        energy += x * x;
      }
      const score = dot / Math.sqrt(energy);
      if (score > bestScore) {
        bestScore = score;
        best = start;
      }
    }
    return best;
  };

  // Every frame whose input (and search room) has arrived; `final` allows the rest, reading past the end as silence.
  const run = (final: boolean) => {
    const out: Float32Array[] = [];
    for (;;) {
      const nominal = Math.round(position);
      if (final ? nominal >= received : nominal + search + frame > received) break;
      const start = bestStart(nominal);
      for (let i = 0; i < frame; i++) overlap[i]! += window[i]! * at(start + i);
      out.push(overlap.slice(0, hop));
      const next = new Float32Array(frame);
      next.set(overlap.subarray(hop));
      overlap = next;
      const r = pace();
      last = { frame: k, position, rate: r };
      previous = start;
      position += hop * r;
      k++;
      // Keep only what the next frame's search can still reach.
      const keepFrom = Math.min(previous + hop, Math.round(position) - search);
      if (keepFrom > inputStart) {
        input = input.slice(keepFrom - inputStart);
        inputStart = keepFrom;
      }
    }
    return join(out);
  };

  return {
    push(samples) {
      const grown = new Float32Array(input.length + samples.length);
      grown.set(input);
      grown.set(samples, input.length);
      input = grown;
      received += samples.length;
      const out = run(false);
      produced += out.length;
      return out;
    },
    end() {
      // The last frames, then the tail they overlap into, cut where the input's end falls in the output:
      // after the last frame's start by what was left of the input, at that frame's pace.
      const out = join([run(true), overlap]);
      const total = last ? last.frame * hop + Math.round((received - last.position) / last.rate) : 0;
      const rest = out.subarray(0, Math.max(0, total - produced));
      produced += rest.length;
      return rest;
    },
  };
}

/** All of `samples` at once. */
export function stretchAll(samples: Float32Array, rate: number | (() => number), sampleRate: number): Float32Array {
  const s = stretcher(rate, sampleRate);
  return join([s.push(samples), s.end()]);
}

function join(parts: Float32Array[]): Float32Array {
  if (parts.length === 1) return parts[0]!;
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
