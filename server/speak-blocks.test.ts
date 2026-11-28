import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { describe, expect, it, vi } from 'vitest';
import { markSpeakBlocks, type HastNode } from '../shared/speak-blocks.ts';

// The renderer's speakers need the player; here it's always available and plays nothing.
vi.mock('../client/src/speech.ts', () => ({
  useSpeech: () => ({ available: true, voices: [], chosen: { english: 'e', french: 'f' }, defaults: {}, playing: null, waiting: false, failed: null }),
  speechState: () => ({ playing: null }),
  stopSpeaking: () => {},
  toggleSpeaking: () => {},
}));
const { MessageMarkdown } = await import('../client/src/Markdown.tsx');

/** The tree react-markdown really builds for `markdown`, as replies are rendered (GFM). */
function treeOf(markdown: string): HastNode {
  let tree: HastNode | undefined;
  const capture = () => (t: HastNode) => void (tree = structuredClone(t));
  renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [remarkGfm], rehypePlugins: [capture] }, markdown));
  return tree!;
}

const blocksOf = (markdown: string) => markSpeakBlocks(treeOf(markdown), markdown);

describe('which blocks of a reply get a speaker', () => {
  it('gives each paragraph its own, reading just that paragraph', () => {
    const reply = 'First paragraph, about the market.\n\nSecond one, *with* emphasis.\n\nThird.';
    expect(blocksOf(reply)).toEqual(['First paragraph, about the market.', 'Second one, *with* emphasis.', 'Third.']);
  });

  it('gives none to a one-paragraph reply: the whole-reply speaker is that paragraph', () => {
    expect(blocksOf('Just one paragraph here, even if it is long and has two sentences.')).toEqual([]);
    expect(blocksOf('One paragraph.\n\n```js\nconst x = 1;\n```')).toEqual([]);
  });

  it('reads a whole list as one block, and a heading with the block after it', () => {
    const reply = '## Le passé composé\n\nIt uses avoir or être.\n\n- je suis allé\n- tu es allé\n- il est allé\n\nThat is all.';
    expect(blocksOf(reply)).toEqual(['## Le passé composé\n\nIt uses avoir or être.', '- je suis allé\n- tu es allé\n- il est allé', 'That is all.']);
  });

  it('skips code, tables and rules, and a heading with nothing after it reads alone', () => {
    const reply = [
      'Before the code.',
      '```bash\nls\n```',
      '| a | b |\n|---|---|\n| 1 | 2 |',
      '---',
      'After all that.',
      '## A last heading',
    ].join('\n\n');
    expect(blocksOf(reply)).toEqual(['Before the code.', 'After all that.', '## A last heading']);
  });

  it('reads a quote as one block', () => {
    expect(blocksOf('He wrote:\n\n> Je suis allé au marché.\n> Il faisait beau.\n\nNice!')).toEqual([
      'He wrote:',
      '> Je suis allé au marché.\n> Il faisait beau.',
      'Nice!',
    ]);
  });

  it("leaves out a block with nothing to say, so it can't be the second that earns speakers", () => {
    expect(blocksOf('Only real paragraph.\n\n😊👍')).toEqual([]);
  });
});

describe('the speakers in a rendered reply', () => {
  const render = (text: string, speakId?: string) => renderToStaticMarkup(createElement(MessageMarkdown, { text, speakId }));
  const speakers = (html: string) => html.match(/class="icon speak paragraph"/g)?.length ?? 0;

  it('puts one at the end of each paragraph, on its last line', () => {
    const html = render('First paragraph.\n\nSecond paragraph.', 'reply-7');
    expect(speakers(html)).toBe(2);
    expect(html).toMatch(/<p>First paragraph\.<button[^>]*aria-label="Read paragraph 1 aloud"[^>]*>.*?<\/button><\/p>/);
    expect(html).toMatch(/<p>Second paragraph\.<button[^>]*aria-label="Read paragraph 2 aloud"[^>]*>.*?<\/button><\/p>/);
  });

  it("puts a list's speaker at the end of its last item, tight or loose", () => {
    expect(render('Intro.\n\n- one\n- two', 'reply-7')).toMatch(/<li>two<button[^>]*paragraph[^>]*>.*?<\/button><\/li>\s*<\/ul>/);
    expect(render('Intro.\n\n- one\n\n- two', 'reply-7')).toMatch(/<li>\s*<p>two<button[^>]*paragraph[^>]*>.*?<\/button><\/p>\s*<\/li>\s*<\/ul>/);
    expect(render('Intro.\n\n- one\n- two\n  - nested', 'reply-7')).toMatch(/<li>nested<button[^>]*paragraph/);
    // After an item's closing bold or link, not inside it.
    expect(render('Intro.\n\n- one\n- see **this**', 'reply-7')).toMatch(/<li>see <strong>this<\/strong><button[^>]*paragraph[^>]*>.*?<\/button><\/li>/);
    expect(render('Intro.\n\nEnds with **bold**', 'reply-7')).toMatch(/<p>Ends with <strong>bold<\/strong><button[^>]*paragraph/);
  });

  it('shows none without a speaker id (a message you wrote, one still being written)', () => {
    expect(speakers(render('First paragraph.\n\nSecond paragraph.'))).toBe(0);
    expect(render('First paragraph.\n\nSecond paragraph.')).toBe('<p>First paragraph.</p>\n<p>Second paragraph.</p>');
  });
});
