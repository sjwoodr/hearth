/**
 * The word that, typed alone in Search chats, lists the locked chats (the only place they show). `locked` unless the
 * server sets another (HEARTH_LOCKED_CHATS_WORD, the chart's `lockedChats.searchWord`), so an install can pick one of
 * its own. Compared without case or surrounding spaces.
 */
export const DEFAULT_LOCKED_WORD = 'locked';
export const MAX_LOCKED_WORD_CHARS = 40;

/** A setting made into the word to match: trimmed and lowercased; empty or too long falls back to the default. */
export function lockedWordOf(value: string | undefined): string {
  const word = (value ?? '').trim().toLowerCase();
  return word && word.length <= MAX_LOCKED_WORD_CHARS ? word : DEFAULT_LOCKED_WORD;
}

/** Whether a search is the word: alone, any case, spaces around it ignored. */
export const isLockedWord = (query: string, word: string = DEFAULT_LOCKED_WORD) => query.trim().toLowerCase() === lockedWordOf(word);
