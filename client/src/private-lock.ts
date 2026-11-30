// When a private chat locks (server/private-lock.ts has the why): the moment the page is hidden (the phone locks,
// the home screen, another app or tab, a minimized window), or after PRIVATE_IDLE_MS with no touch, key or scroll.
// Not on losing focus: on a desktop that fires on every click into another window, and on opening dev tools.
// `hideNow` does the hiding that can't wait for React (ChatApp renders the lock screen just after): an iPhone takes
// the app switcher's snapshot as the page goes, so the transcript is off the screen within the event itself.
import { PRIVATE_IDLE_MS } from '../../shared/private-lock.ts';

const LOCKED_CLASS = 'private-locked';
// What counts as someone there. Captured on window, so a scroll inside the thread counts (scroll doesn't bubble).
const ACTIVITY = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'scroll'] as const;

type Listenable = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
export type LockWatchOptions = {
  doc?: Listenable & { hidden: boolean };
  win?: Listenable;
  idleMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
};

/** Calls `onLock` once, when the page is hidden or has been idle `idleMs`; returns a function that stops watching. */
export function watchForLock(onLock: () => void, opts: LockWatchOptions = {}): () => void {
  const doc = opts.doc ?? document;
  const win = opts.win ?? window;
  const idleMs = opts.idleMs ?? PRIVATE_IDLE_MS;
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  let timer: unknown;
  let watching = true;
  const stop = () => {
    if (!watching) return;
    watching = false;
    clearTimer(timer);
    doc.removeEventListener('visibilitychange', onVisibility);
    win.removeEventListener('pagehide', lock);
    for (const type of ACTIVITY) win.removeEventListener(type, rearm, { capture: true });
  };
  function lock() {
    if (!watching) return;
    stop();
    onLock();
  }
  function rearm() {
    clearTimer(timer);
    timer = setTimer(lock, idleMs);
  }
  function onVisibility() {
    if (doc.hidden) lock();
  }
  doc.addEventListener('visibilitychange', onVisibility);
  win.addEventListener('pagehide', lock);
  for (const type of ACTIVITY) win.addEventListener(type, rearm, { capture: true, passive: true });
  rearm();
  if (doc.hidden) lock();
  return stop;
}

/** Takes the whole app off the screen at once (a class the stylesheet turns into display: none on #root). */
export const hideNow = () => document.documentElement.classList.add(LOCKED_CLASS);
export const showAgain = () => document.documentElement.classList.remove(LOCKED_CLASS);
