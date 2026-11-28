// A speaker after each paragraph of a long reply (README "Listen"), as well as the whole-reply one under
// it. Works on the HTML tree react-markdown builds (hast), from a rehype plugin: it picks the top-level
// blocks worth a speaker, puts a marker where each one's speaker goes, and returns the Markdown each reads.
import { speechText } from './speech.ts';

/** The parts of a hast node this needs; positions are offsets into the Markdown it was parsed from. */
export type HastNode = {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
};

/** The marker's property: becomes `data-speak-block` on a `<span>`, which the renderer swaps for a speaker. */
export const SPEAK_BLOCK = 'dataSpeakBlock';

// Blocks that get a speaker: a paragraph, a whole list (one speaker, not one per item) and a quote.
// A heading is read with the block after it. Code, tables and rules get none: reading aloud skips code,
// and a table read cell by cell is noise (the whole-reply speaker still reads them as before).
const SPEAKABLE = new Set(['p', 'ul', 'ol', 'blockquote']);
const HEADING = /^h[1-6]$/;

const elements = (node: HastNode) => (node.children ?? []).filter((c) => c.type === 'element');

/** Where a block's last line is, so its speaker sits at the end of the text rather than on a line of its own. */
function lastLine(node: HastNode): HastNode {
  const tag = node.tagName ?? '';
  if (tag === 'p' || HEADING.test(tag)) return node;
  const last = elements(node).at(-1);
  if (!last) return node;
  // An item's own text (a tight list) is the item itself; a loose list's item holds paragraphs.
  if (tag === 'li' && !['p', 'ul', 'ol', 'blockquote'].includes(last.tagName ?? '')) return node;
  return lastLine(last);
}

/**
 * Marks the speakers of a reply's blocks and returns the Markdown each one reads, in order (marker `i`
 * reads entry `i`). Nothing when fewer than two blocks have something to say: one is the whole reply.
 */
export function markSpeakBlocks(root: HastNode, markdown: string): string[] {
  const groups: { first: HastNode; last: HastNode }[] = [];
  let heading: HastNode | undefined;
  for (const node of elements(root)) {
    const tag = node.tagName ?? '';
    if (HEADING.test(tag)) {
      if (heading) groups.push({ first: heading, last: heading });
      heading = node;
    } else if (SPEAKABLE.has(tag)) {
      groups.push({ first: heading ?? node, last: node });
      heading = undefined;
    } else if (heading) {
      groups.push({ first: heading, last: heading });
      heading = undefined;
    }
  }
  if (heading) groups.push({ first: heading, last: heading });

  const blocks = groups
    .map((g) => ({ ...g, text: markdown.slice(g.first.position?.start.offset ?? 0, g.last.position?.end.offset ?? 0) }))
    .filter((b) => b.first.position?.start.offset !== undefined && b.last.position?.end.offset !== undefined)
    .filter((b) => /[\p{L}\p{N}]/u.test(speechText(b.text)));
  if (blocks.length < 2) return [];
  blocks.forEach((b, i) => {
    const at = lastLine(b.last);
    (at.children ??= []).push({ type: 'element', tagName: 'span', properties: { [SPEAK_BLOCK]: String(i) }, children: [] });
  });
  return blocks.map((b) => b.text);
}
