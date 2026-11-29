import { IMAGE_TOKENS } from './images.ts';
import type { ChatMessage } from './ollama.ts';
import { estimateTokens } from '../shared/memory-budget.ts';

// Ceiling: a character-count estimate, not the model's tokenizer. ~3.5 chars per token
// errs toward over-counting English, so trimming happens slightly early rather than late. It lives
// in shared/ for the Memories page, which shows how much of the memory allowance is used.
export { estimateTokens };
const messageTokens = (m: ChatMessage) => estimateTokens(m.content) + (m.images?.length ?? 0) * IMAGE_TOKENS;

/**
 * The system prompt plus as much recent history as fits in `budget` tokens. Oldest
 * messages drop first; the latest message is always kept. Trimming here, rather than
 * letting Ollama truncate, guarantees the system prompt survives.
 */
export function fitHistory(system: string, history: ChatMessage[], budget: number): ChatMessage[] {
  let used = estimateTokens(system);
  const kept: ChatMessage[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i]!;
    const cost = messageTokens(message);
    if (used + cost > budget && kept.length > 0) break;
    used += cost;
    kept.unshift(message);
  }
  // A tool's answer cut off from the call before it (a reply that offered a picture, drawing.ts) goes too.
  while (kept.length > 1 && kept[0]!.role === 'tool') kept.shift();
  return [{ role: 'system', content: system }, ...kept];
}
