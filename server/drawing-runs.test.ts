import { describe, expect, it } from 'vitest';
import { drawingRuns, isRunId, MAX_RUNS_PER_USER, RUN_KEEP_MS } from './drawing-runs.ts';

const ID = (n: number) => n.toString(16).padStart(32, '0');

describe('kept drawing runs', () => {
  it('replays what a listener missed, then sends the rest as it comes, once each', () => {
    const runs = drawingRuns();
    const run = runs.start(1, ID(1))!;
    run.push({ n: 1 });
    run.push({ n: 2 });
    const heard: object[] = [];
    let ended = 0;
    run.listen(1, (e) => heard.push(e), () => ended++);
    run.push({ n: 3 });
    run.end();
    run.push({ n: 4 });
    expect(heard).toEqual([{ n: 2 }, { n: 3 }]);
    expect(ended).toBe(1);
    // A listener after the end gets what it missed and the end at once.
    const late: object[] = [];
    run.listen(0, (e) => late.push(e), () => ended++);
    expect(late).toHaveLength(3);
    expect(ended).toBe(2);
  });

  it('keeps a finished run five minutes, a running one for as long as it runs, and each user only their own', () => {
    let t = 0;
    const runs = drawingRuns(() => t);
    const run = runs.start(1, ID(1))!;
    expect(runs.get(2, ID(1))).toBeUndefined();
    t = RUN_KEEP_MS * 3;
    expect(runs.get(1, ID(1))).toBe(run);
    run.end();
    t += RUN_KEEP_MS - 1;
    expect(runs.get(1, ID(1))).toBe(run);
    t += 1;
    expect(runs.get(1, ID(1))).toBeUndefined();
    expect(runs.size()).toBe(0);
  });

  it('refuses an id in use, and drops the oldest finished run past the limit, never a running one', () => {
    let t = 0;
    const runs = drawingRuns(() => t);
    expect(runs.start(1, ID(1))).toBeDefined();
    expect(runs.start(1, ID(1))).toBeUndefined();
    expect(runs.start(2, ID(1))).toBeDefined();
    for (let i = 2; i <= MAX_RUNS_PER_USER; i++) {
      t++;
      runs.start(1, ID(i))!.end();
    }
    t++;
    runs.start(1, ID(100));
    expect(runs.get(1, ID(1))).toBeDefined(); // still running
    expect(runs.get(1, ID(2))).toBeUndefined(); // the oldest finished
    expect(runs.get(1, ID(3))).toBeDefined();
  });

  it('takes only 32 hex characters as an id', () => {
    expect(isRunId(ID(5))).toBe(true);
    for (const bad of ['', 'A'.repeat(32), 'a'.repeat(31), 'a'.repeat(33), '../etc', 5, null]) expect(isRunId(bad)).toBe(false);
  });
});
