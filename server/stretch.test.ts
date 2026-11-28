import { describe, expect, it } from 'vitest';
import { SPEECH_RATE_MARKS, isSpeechRate, speechRateLabel, stretchAll, stretcher, toSpeechRate } from '../shared/stretch.ts';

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
  it('offers 0.5× to 1.5× in steps of 0.05, and nothing else', () => {
    for (const rate of [...SPEECH_RATE_MARKS, 0.55, 0.6, 0.85, 1.05, 1.45, 0.1 + 0.75]) expect(isSpeechRate(rate), String(rate)).toBe(true);
    for (const bad of [0, 0.45, 0.62, 1.51, 1.55, 2, NaN, Infinity, '1', null]) expect(isSpeechRate(bad), String(bad)).toBe(false);
    // What a slider sends, made tidy and kept in range.
    expect(toSpeechRate(0.8500000000000001)).toBe(0.85);
    expect(toSpeechRate(0.86)).toBe(0.85);
    expect(toSpeechRate(0.2)).toBe(0.5);
    expect(toSpeechRate(9)).toBe(1.5);
    expect(toSpeechRate(NaN)).toBe(1);
    expect([0.5, 0.85, 1, 1.25, 1.5].map(speechRateLabel)).toEqual(['0.5×', '0.85×', '1×', '1.25×', '1.5×']);
  });

  it('passes audio through untouched at 1×', () => {
    const input = sine(220, 0.5);
    const s = stretcher(1, RATE);
    expect(s.push(input)).toBe(input);
    expect(s.end()).toHaveLength(0);
  });

  it('changes the length by the rate and keeps the pitch and the loudness', () => {
    const input = sine(220, 2);
    for (const rate of [0.5, 0.65, 0.75, 0.85, 1.15, 1.25, 1.35, 1.5]) {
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

  it('follows a speed that changes while it runs, keeping the pitch', () => {
    // 1× for the first second of input, then 1.5× for the second: about 1 + 1/1.5 s out.
    const input = sine(220, 2);
    const s = stretcher(() => (fed < RATE ? 1 : 1.5), RATE);
    let fed = 0;
    const parts: Float32Array[] = [];
    for (let at = 0; at < input.length; at += 1200) {
      parts.push(s.push(input.subarray(at, at + 1200)));
      fed = at + 1200;
    }
    parts.push(s.end());
    const out = Float32Array.from(parts.flatMap((p) => [...p]));
    const expected = RATE * (1 + 1 / 1.5);
    expect(Math.abs(out.length - expected)).toBeLessThan(RATE * 0.06); // a few frames read ahead of the switch
    expect(Math.abs(pitch(out) - 220)).toBeLessThan(220 * 0.03);
    expect(Math.abs(pitch(out.subarray(out.length - RATE / 2)) - 220)).toBeLessThan(220 * 0.03);
  });

  it('ends exactly where the input does, after a change of speed', () => {
    // The pace is asked once per frame (360 samples of output at 24 kHz): 50 frames at 1×, then 1.5×.
    // 50 × 360 = 18,000 samples at 1×, then the other 30,000 at 1.5× give 20,000: 38,000 in all.
    let asked = 0;
    const out = stretchAll(sine(220, 2), () => (++asked <= 50 ? 1 : 1.5), RATE);
    expect(out.length).toBe(38_000);
  });

  it('gives back the input at a steady 1× asked for as a function, past its fade-in', () => {
    const input = sine(200, 1);
    const out = stretchAll(input, () => 1, RATE);
    expect(out.length).toBe(input.length);
    const fade = Math.round(RATE * 0.015);
    let worst = 0;
    for (let i = fade; i < input.length - fade; i++) worst = Math.max(worst, Math.abs(out[i]! - input[i]!));
    expect(worst).toBeLessThan(1e-4);
  });

  it('keeps an asked speed in range, whatever the function says', () => {
    const input = sine(200, 1);
    expect(stretchAll(input, () => 5, RATE).length).toBe(Math.round(input.length / 1.5));
    expect(stretchAll(input, () => 0.1, RATE).length).toBe(Math.round(input.length / 0.5));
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
