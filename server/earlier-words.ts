// A long chat's earlier words (owner's request, 2026-12-04): once a chat has folded, the user's own messages from the
// folded part go to the model word for word, beside the summary. A fold summarized both sides, and the user's side is
// the small one that holds the facts: 16% of all the stored text in the owner's chats, and a fold of ~3,900 tokens took
// ~800 of theirs. (What set it off, a fold cut just after the message naming a relative so the next "she" pointed at
// nobody in view, isn't fixed by it: measured, the model still takes the more prominent "she". See CLAUDE.md.)
// - Built from the stored messages on every turn (folding never deletes them), so a chat that folded before this gets
//   its words back on its next message, and nothing new is stored.
// - It changes only when a fold moves the summary's marker, so it sits with the summary in the system prompt and
//   Ollama's cache holds between folds.
// - On top of the context budget (fitHistory gets its size back), so folding still starts at half the budget.
// - The newest of them first, up to the cap; older ones are left to the summary and look-back. A paste shows its start.
import { estimateTokens } from '../shared/memory-budget.ts';

/** Default cap, in tokens (HEARTH_EARLIER_WORDS_TOKENS): every word in 16 of the 18 folded chats measured. */
export const EARLIER_WORDS_TOKENS = 4096;
/** A message longer than this (a paste: 99% of the owner's messages are shorter) shows only its start. */
export const LONG_MESSAGE_CHARS = 1000;
const LONG_MESSAGE_START = 300;

/** One of the user's messages from the folded part: its send-time stamp ("[8:43 PM] "), text and images. */
export type EarlierMessage = { stamp: string; content: string; images: number };

/** A long message's start, cut at a word, with a note of how long it was. */
function shortened(content: string): string {
  if (content.length <= LONG_MESSAGE_CHARS) return content;
  const start = content.slice(0, LONG_MESSAGE_START);
  const space = start.lastIndexOf(' ');
  return `${space > LONG_MESSAGE_START / 2 ? start.slice(0, space) : start} […a long message, ${content.length} characters; the rest is left out]`;
}

const imageNote = (n: number) => (n === 0 ? '' : n === 1 ? '[with an image] ' : `[with ${n} images] `);

/**
 * The system prompt's section of the user's earlier messages, oldest first, or '' when there are none or `cap` is 0.
 * `messages` are the user's own messages up to the summary's marker, oldest first, already without any the summary
 * leaves out ([no extraction]).
 */
export function earlierWords(name: string, messages: EarlierMessage[], cap: number): string {
  const lines: string[] = [];
  let used = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    const text = shortened(m.content.trim());
    if (!text && !m.images) continue;
    const line = `${m.stamp}${imageNote(m.images)}${text}`.trim();
    const cost = estimateTokens(line);
    // Newest first and no gaps: an older short message never slips in past a long one that didn't fit.
    if (used + cost > cap) break;
    used += cost;
    lines.unshift(line);
  }
  if (!lines.length) return '';
  const left = messages.filter((m) => m.content.trim() || m.images).length - lines.length;
  return [
    `## ${name}'s own words from earlier`,
    `What ${name} wrote in the part of this conversation summarized above, word for word, oldest first. Your replies ` +
      `to these aren't shown; the summary covers them.` +
      (left ? ` (${left} older message${left === 1 ? '' : 's'} left out.)` : ''),
    lines.join('\n\n'),
  ].join('\n\n');
}
