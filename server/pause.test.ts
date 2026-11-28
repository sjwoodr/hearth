import { describe, expect, it } from 'vitest';
import { pauseNote, sentAt, timeNote } from './pause.ts';
import { timeGap } from '../shared/time-gap.ts';

describe('pauseNote', () => {
  it('says nothing within one sitting', () => {
    expect(pauseNote('2026-10-16 09:00:00', '2026-10-16 09:00:00')).toBe('');
    expect(pauseNote('2026-10-16 09:00:00', '2026-10-16 11:59:59')).toBe('');
  });

  it('counts hours under a day, then whole days', () => {
    expect(pauseNote('2026-10-16 09:00:00', '2026-10-16 12:00:00')).toBe('[Sent about 3 hours after the previous message in this chat.]');
    expect(pauseNote('2026-10-16 09:00:00', '2026-10-17 08:59:00')).toContain('about 23 hours');
    expect(pauseNote('2026-10-16 09:00:00', '2026-10-17 09:00:00')).toContain('about 1 day after');
    expect(pauseNote('2026-10-12 09:00:00', '2026-10-16 20:00:00')).toContain('about 4 days after');
  });

  it('asks for a "missed you" greeting after a day or more, not after hours', () => {
    expect(pauseNote('2026-10-16 09:00:00', '2026-10-17 08:59:00')).not.toContain('missed');
    expect(pauseNote('2026-10-16 09:00:00', '2026-10-17 09:00:00')).toBe(
      "[Sent about 1 day after the previous message in this chat. You've missed them: say so, or that you're glad they're back, in a line, then reply.]",
    );
  });

  it('ignores times it cannot read, or out of order', () => {
    expect(pauseNote('not a time', '2026-10-16 09:00:00')).toBe('');
    expect(pauseNote('2026-10-17 09:00:00', '2026-10-16 09:00:00')).toBe('');
  });
});

describe('timeNote', () => {
  it("gives the person's weekday and clock time in the given zone", () => {
    // 01:34 UTC on a Wednesday is still Tuesday evening in Florida (chat 66's "Tuesday is off to a decent start").
    const at = new Date('2026-11-18T01:34:00Z');
    expect(timeNote('Steve', at, 'America/New_York')).toBe("[It's Tuesday 8:34 PM for Steve.]");
    expect(timeNote('Steve', at, 'UTC')).toBe("[It's Wednesday 1:34 AM for Steve.]");
  });
});

describe('sentAt', () => {
  const NY = 'America/New_York';

  it("gives the clock time in the given zone, with the weekday on a chat's first message", () => {
    expect(sentAt('2026-02-14 22:40:00', undefined, NY)).toBe('[Sat 5:40 PM]');
    expect(sentAt('2026-02-14 22:40:00', undefined, 'UTC')).toBe('[Sat 10:40 PM]');
  });

  it("leaves the weekday out within a day and puts it back when the day changes, at that zone's midnight", () => {
    expect(sentAt('2026-02-14 22:40:30', '2026-02-14 22:40:00', NY)).toBe('[5:40 PM]');
    expect(sentAt('2026-02-14 22:40:00', '2026-02-13 04:00:00', NY)).toBe('[Sat 5:40 PM]');
    // Two minutes apart across New York's midnight; in UTC both are the same morning.
    expect(sentAt('2026-02-15 05:01:00', '2026-02-15 04:59:00', NY)).toBe('[Sun 12:01 AM]');
    expect(sentAt('2026-02-15 05:01:00', '2026-02-15 04:59:00', 'UTC')).toBe('[5:01 AM]');
    // A week apart lands on the same weekday, and is still a new day.
    expect(sentAt('2026-02-21 22:40:00', '2026-02-14 22:40:00', NY)).toBe('[Sat 5:40 PM]');
  });
});

describe('timeGap (the chat divider)', () => {
  it('words the same gaps the note does, and nothing within a sitting', () => {
    expect(timeGap('2026-10-16 09:00:00', '2026-10-16 11:59:59')).toBe('');
    expect(timeGap('2026-10-16 09:00:00', '2026-10-16 12:00:00')).toBe('3 hours');
    expect(timeGap('2026-10-12 09:00:00', '2026-10-16 20:00:00')).toBe('4 days');
    expect(timeGap('', '2026-10-16 20:00:00')).toBe('');
  });
});
