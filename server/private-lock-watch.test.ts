// The page's side of the private-chat lock: when it locks (client/src/private-lock.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchForLock } from '../client/src/private-lock.ts';
import { PRIVATE_IDLE_MS } from '../shared/private-lock.ts';

function page(hidden = false) {
  const doc = Object.assign(new EventTarget(), { hidden });
  const win = new EventTarget();
  const hide = () => {
    doc.hidden = true;
    doc.dispatchEvent(new Event('visibilitychange'));
  };
  const show = () => {
    doc.hidden = false;
    doc.dispatchEvent(new Event('visibilitychange'));
  };
  return { doc, win, hide, show };
}

describe('when a private chat locks', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('locks the moment the page is hidden, once', () => {
    const p = page();
    const onLock = vi.fn();
    watchForLock(onLock, { doc: p.doc, win: p.win });
    p.show();
    expect(onLock).not.toHaveBeenCalled();
    p.hide();
    expect(onLock).toHaveBeenCalledTimes(1);
    p.show();
    p.hide();
    vi.advanceTimersByTime(PRIVATE_IDLE_MS * 2);
    expect(onLock).toHaveBeenCalledTimes(1);
  });

  it('locks on pagehide, and at once if the page is already hidden', () => {
    const p = page();
    const onLock = vi.fn();
    watchForLock(onLock, { doc: p.doc, win: p.win });
    p.win.dispatchEvent(new Event('pagehide'));
    expect(onLock).toHaveBeenCalledTimes(1);

    const hidden = page(true);
    const onHiddenLock = vi.fn();
    watchForLock(onHiddenLock, { doc: hidden.doc, win: hidden.win });
    expect(onHiddenLock).toHaveBeenCalledTimes(1);
  });

  it('locks after 5 minutes untouched, and every touch, key, wheel or scroll starts the 5 minutes again', () => {
    const p = page();
    const onLock = vi.fn();
    watchForLock(onLock, { doc: p.doc, win: p.win });
    expect(PRIVATE_IDLE_MS).toBe(5 * 60_000);
    for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart', 'scroll']) {
      vi.advanceTimersByTime(PRIVATE_IDLE_MS - 1000);
      p.win.dispatchEvent(new Event(type));
    }
    expect(onLock).not.toHaveBeenCalled();
    vi.advanceTimersByTime(PRIVATE_IDLE_MS - 1);
    expect(onLock).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onLock).toHaveBeenCalledTimes(1);
  });

  it('a mouse moving or the page regaining focus is not someone there', () => {
    const p = page();
    const onLock = vi.fn();
    watchForLock(onLock, { doc: p.doc, win: p.win });
    vi.advanceTimersByTime(PRIVATE_IDLE_MS - 1000);
    for (const type of ['mousemove', 'focus', 'pointermove']) p.win.dispatchEvent(new Event(type));
    vi.advanceTimersByTime(1000);
    expect(onLock).toHaveBeenCalledTimes(1);
  });

  it('does nothing once stopped: no lock on hiding, no timer left', () => {
    const p = page();
    const onLock = vi.fn();
    const stop = watchForLock(onLock, { doc: p.doc, win: p.win });
    stop();
    stop();
    p.hide();
    p.win.dispatchEvent(new Event('pagehide'));
    vi.advanceTimersByTime(PRIVATE_IDLE_MS * 2);
    expect(onLock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves no listener or timer behind after locking', () => {
    const p = page();
    const added = { doc: 0, win: 0 };
    const removed = { doc: 0, win: 0 };
    for (const [name, target] of [['doc', p.doc], ['win', p.win]] as const) {
      const add = target.addEventListener.bind(target);
      const remove = target.removeEventListener.bind(target);
      target.addEventListener = (...args: Parameters<EventTarget['addEventListener']>) => (added[name]++, add(...args));
      target.removeEventListener = (...args: Parameters<EventTarget['removeEventListener']>) => (removed[name]++, remove(...args));
    }
    watchForLock(() => {}, { doc: p.doc, win: p.win });
    p.hide();
    expect(removed).toEqual(added);
    expect(vi.getTimerCount()).toBe(0);
  });
});
