// The private-chat lock's rules, shared by the server (server/private-lock.ts, which has the why) and the page
// (client/src/private-lock.ts, client/src/PrivateLock.tsx, the Settings dialog).

export const PIN_MIN_DIGITS = 4;
export const PIN_MAX_DIGITS = 8;
/** A PIN: 4 to 8 digits. */
export const isPin = (value: unknown): value is string =>
  typeof value === 'string' && new RegExp(`^\\d{${PIN_MIN_DIGITS},${PIN_MAX_DIGITS}}$`).test(value);

/** A private chat with messages locks after this long untouched (owner's choice, 2026-11-29: 5 minutes). */
export const PRIVATE_IDLE_MS = 5 * 60_000;

/** Wrong tries before the page ends the private chat, and the server stops checking for a while. */
export const MAX_UNLOCK_TRIES = 5;
