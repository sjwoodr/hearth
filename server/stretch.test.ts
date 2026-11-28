import { describe, expect, it } from 'vitest';
import { SPEECH_RATES, isSpeechRate, stretchAll, stretcher } from '../shared/stretch.ts';

const RATE = 24_000;
const sine = (hz: number, seconds: number, amplitude = 0.5) =>
  Float32Array.from({ length: Math.round(RATE * seconds) }, (_, i) => amplitude * Math.sin((2 * Math.PI * hz * i) / RATE));

/** Upward zero crossings per second in the middle of `samples` (the ends fade in and out). */
function pitch(samples: Float32Array): number {
  const from = Math.floor(samples.length * 0.25);
  const to = Math.floor(samples.length * 0.75);
  let crossings = 0;
  for (let i = from + 1; i < to; i++) if (samples[i - 1]! < 0 && samples[i]! >= 0) crossings++;
  return crossings / ((to - from) / RATE);
}
const rms = (s: Float32Array) => Math.sqrt(s.reduce((sum, x) => sum + x * x, 0) / s.length);
const middle = (s: Float32Array) => s.subarray(Math.floor(s.length * 0.25), Math.floor(s.length * 0.75));

describe('stretching speech', () => {
  it('offers 0.5× to 1.5×, and nothing else', () => {
    expect(SPEECH_RATES).toEqual([0.5, 0.75, 1, 1.25, 1.5]);
    for (const rate of SPEECH_RATES) expect(isSpeechRate(rate)).toBe(true);
    for (const bad of [0, 2, 0.6, '1', null]) expect(isSpeechRate(bad)).toBe(false);
  });

  it('passes audio through untouched at 1×', () => {
    const input = sine(220, 0.5);
    const s = stretcher(1, RATE);
    expect(s.push(input)).toBe(input);
    expect(s.end()).toHaveLength(0);
  });

  it('changes the length by the rate and keeps the pitch and the loudness', () => {
    const input = sine(220, 2);
    for (const rate of [0.5, 0.75, 1.25, 1.5]) {
      const out = stretchAll(input, rate, RATE);
      expect(out.length, `rate ${rate}`).toBe(Math.round(input.length / rate));
      expect(Math.abs(pitch(out) - 220), `rate ${rate}`).toBeLessThan(220 * 0.03);
      expect(Math.abs(rms(middle(out)) - rms(middle(input))) / rms(middle(input)), `rate ${rate}`).toBeLessThan(0.1);
    }
  });

  it('keeps a voice-like mix of pitches, not just a pure tone', () => {
    // A 140 Hz voice with harmonics: its strongest repeat should stay 140 Hz.
    const input = Float32Array.from({ length: RATE * 2 }, (_, i) =>
      [1, 0.5, 0.3, 0.2].reduce((sum, a, h) => sum + a * Math.sin((2 * Math.PI * 140 * (h + 1) * i) / RATE), 0) / 2,
    );
    for (const rate of [0.5, 1.5]) {
      const out = middle(stretchAll(input, rate, RATE));
      // Autocorrelation peak between 80 and 300 Hz.
      let bestLag = 0;
      let best = -Infinity;
      for (let lag = Math.round(RATE / 300); lag <= Math.round(RATE / 80); lag++) {
        let sum = 0;
        for (let i = 0; i + lag < out.length; i++) sum += out[i]! * out[i + lag]!;
        if (sum > best) {
          best = sum;
          bestLag = lag;
        }
      }
      expect(Math.abs(RATE / bestLag - 140), `rate ${rate}`).toBeLessThan(140 * 0.03);
    }
  });

  it('gives the same audio however the stream is cut into blocks', () => {
    const input = sine(180, 1.2);
    for (const rate of [0.75, 1.25]) {
      const whole = stretchAll(input, rate, RATE);
      const s = stretcher(rate, RATE);
      const parts: Float32Array[] = [];
      let at = 0;
      for (const size of [7, 1000, 3, 4800, 1, 2500, 9999]) {
        parts.push(s.push(input.subarray(at, at + size)));
        at += size;
      }
      parts.push(s.push(input.subarray(at)), s.end());
      const joined = Float32Array.from(parts.flatMap((p) => [...p]));
      expect(joined.length).toBe(whole.length);
      expect(Math.max(...joined.map((x, i) => Math.abs(x - whole[i]!)))).toBeLessThan(1e-6);
    }
  });

  it('hands audio over as it streams in, not all at the end', () => {
    const s = stretcher(0.75, RATE);
    const first = s.push(sine(200, 0.5));
    expect(first.length).toBeGreaterThan(RATE * 0.5); // most of the half second, stretched
  });

  it('handles a piece shorter than one frame, and silence', () => {
    expect(stretchAll(sine(200, 0.01), 0.5, RATE)).toHaveLength(Math.round((RATE * 0.01) / 0.5));
    expect(stretchAll(new Float32Array(0), 1.5, RATE)).toHaveLength(0);
    const quiet = stretchAll(new Float32Array(RATE), 0.5, RATE);
    expect(quiet).toHaveLength(RATE * 2);
    expect(quiet.every((x) => x === 0)).toBe(true);
  });
});
