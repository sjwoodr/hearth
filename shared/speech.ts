// Reading aloud (README "Listen"): what of a reply gets spoken, in what pieces, and how the browser reads
// the WAV that streams back. Shared so the server's tests cover what the client does.
import { plainSymbols } from './plain-symbols.ts';

/** The most the server reads aloud in one request; the client sends pieces of SPEECH_CHUNK_CHARS. */
export const MAX_SPEECH_CHARS = 500;
/**
 * Replies are read in pieces this long, one request each, the next asked for once the last is made.
 * The audio streams as it's made, so the size doesn't change how soon it starts.
 */
export const SPEECH_CHUNK_CHARS = 300;

/** "female-french" → "French, female"; "female-american-english" → "American English, female". */
export function voiceLabel(voice: string): string {
  if (voice === 'default') return "Default (the model's own)";
  // Pocket TTS's catalog names: pocket:bill_boerst → Bill Boerst.
  if (voice.startsWith('pocket:')) return voice.slice(7).split('_').map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : w)).join(' ');
  const m = /^(female|male)-(.+)$/.exec(voice);
  if (!m) return voice;
  const language = m[2]!
    .split('-')
    .map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : w))
    .join(' ');
  return `${language}, ${m[1]}`;
}

/** Voices in picker order: the model's own first, then by language, female before male. */
export const sortVoices = (voices: string[]) =>
  [...voices].sort((a, b) => (a === 'default' ? -1 : b === 'default' ? 1 : voiceLabel(a).localeCompare(voiceLabel(b))));

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const TABLE_RULE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const THEMATIC_BREAK = /^ {0,3}([-*_])(\s*\1){2,}\s*$/;
// Emoji and what joins or styles them; read aloud they're noise ("smiling face with smiling eyes").
const EMOJI = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u{FE0F}\u{200D}\u{20E3}\u{E0020}-\u{E007F}]/gu;

/**
 * A reply's Markdown as the words to say: code blocks, links' addresses, markup and emoji left out,
 * a link read by its text, a table row as its cells. Lines stay lines.
 */
export function speechText(markdown: string): string {
  const lines: string[] = [];
  let fence: string | undefined;
  for (const line of plainSymbols(markdown).split('\n')) {
    const f = FENCE.exec(line);
    if (fence) {
      if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length && line.trim() === f[1]) fence = undefined;
      continue;
    }
    if (f) {
      fence = f[1];
      continue;
    }
    if (TABLE_RULE.test(line) || THEMATIC_BREAK.test(line)) {
      lines.push('');
      continue;
    }
    let l = line
      .replace(/^ {0,3}#{1,6}\s+/, '')
      .replace(/^\s*(?:>\s?)+/, '')
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '');
    if (/^\s*\|.*\|\s*$/.test(l)) {
      l = l
        .trim()
        .slice(1, -1)
        .split('|')
        .map((cell) => cell.trim())
        .filter(Boolean)
        .join(', ');
    }
    lines.push(inline(l));
  }
  return lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// An emphasised French phrase (two words or more) in an English sentence is quoted, so speechParts reads
// it in the French voice; a lone word stays in the sentence's voice, rather than a request of its own.
const emphasised = (inner: string) => (/\s/.test(inner.trim()) && speechLanguage(inner) === 'french' ? `« ${inner} »` : inner);

function inline(line: string): string {
  return line
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<https?:\/\/[^>\s]+>/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/<\/?[a-zA-Z][^>]*>/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, (_m, _mark: string, inner: string) => emphasised(inner))
    .replace(/(?<![\p{L}\p{N}*])\*(?=\S)(.+?)(?<=\S)\*(?![\p{L}\p{N}*])/gu, (_m, inner: string) => emphasised(inner))
    .replace(/(?<![\p{L}\p{N}_])_(?=\S)(.+?)(?<=\S)_(?![\p{L}\p{N}_])/gu, (_m, inner: string) => emphasised(inner))
    .replace(/~~(.+?)~~/g, '$1')
    // "je mange → nous mangeons": a pause, not "right arrow".
    .replace(/\s*(?:→|⇒|->|=>)\s*/g, ', ')
    .replace(EMOJI, '')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/**
 * The languages read aloud, each in its own voice. The model's voices are a language and a gender
 * ("female-french" asks it to "perform TTS in French using a female voice"), so a French voice
 * reading English sounds British: French sentences go to the French voice, the rest to the English.
 */
export const SPEECH_LANGUAGES = ['english', 'french'] as const;
export type SpeechLanguage = (typeof SPEECH_LANGUAGES)[number];
export type SpeechPart = { text: string; language: SpeechLanguage };

// Words only one of the two languages uses much. Shared spellings are left out of both: "on", "a",
// "an" and "or" are words in each, "pour", "son", "car" and "plus" are English too, "non" starts
// "non-native", and "ai" is how a lowercased "AI" looks.
const FRENCH_WORDS = new Set(
  (
    'je tu il elle nous vous ils elles le la les un une des du de au aux et ou est sont suis es êtes sommes ' +
    'avez avons ont été était être avoir faire fait vais va vas allons allez peux peut veux veut dit ne pas ' +
    'que qui quoi dont où quand comment pourquoi ce cet cette ces se mon ma mes ta tes sa ses notre votre ' +
    'nos vos leur leurs moi toi lui eux dans sur avec sans chez mais donc puis comme très aussi bien encore ' +
    'toujours beaucoup oui merci bonjour bonsoir salut voilà voici ça bonne nuit y en alors enfin tout rien ' +
    'parfait exactement absolument'
  ).split(' '),
);
const ENGLISH_WORDS = new Set(
  (
    'the and is are was were be been being i you he she it we they me him her his its our their them my ' +
    'your this that these those to of in for with from at by about into than then there here what which who ' +
    'when where why how not but if so just can could would should will do does did have has had get got ' +
    'yes no very too also really because like more some all any one out up know think want good great say said ' +
    // and what an English explanation of French grammar leans on, so its frame outweighs the terms it names
    'use uses used take takes verb verbs word words means mean always most only both each every'
  ).split(' '),
);
// An elided article or pronoun (j'ai, l'eau, qu'il, c'est): only French writes a letter, an apostrophe
// and then the word. English's ('s, n't, 're) come after the word.
const ELISION = /(?<!\p{L})(?:c|j|l|d|qu|n|m|t|s)'(?=\p{L})/giu;
const ACCENTED = /[éèêëàâçùûîïôœ]/;
// The verbs a grammar explanation names ("The passé composé uses avoir or être…"): an English sentence
// about French is full of them, so they count half, like an accented word, and its frame decides.
const FRENCH_TERMS = new Set(['avoir', 'être', 'faire', 'aller']);

/**
 * The language a sentence is in, by counting words only one of the two uses: a sentence's frame (its
 * little words, French elisions) counts a whole sign each, the French terms an English explanation
 * names (accented words, the verbs above) half. Undefined when they tie, as a name or a number do.
 */
export function speechLanguage(text: string): SpeechLanguage | undefined {
  const plain = text.replace(/[\u2018\u2019\u02bc]/g, "'").toLowerCase();
  let french = plain.match(ELISION)?.length ?? 0;
  let english = 0;
  for (const word of plain.replace(ELISION, ' ').match(/\p{L}+/gu) ?? []) {
    if (FRENCH_TERMS.has(word)) french += 0.5;
    else if (FRENCH_WORDS.has(word)) french++;
    else if (ACCENTED.test(word)) french += 0.5;
    else if (ENGLISH_WORDS.has(word)) english++;
  }
  return french > english ? 'french' : english > french ? 'english' : undefined;
}

// Quoted text: « … » (French's own marks, so always French), or “ … ” and "…" (French when they read so).
const QUOTED = /«\s*([^»]*?)\s*»|“([^”]*)”|"([^"\n]*)"/g;
const quotedFrench = (m: RegExpMatchArray) => {
  const inner = (m[1] ?? m[2] ?? m[3] ?? '').trim();
  return /\p{L}/u.test(inner) && (m[1] !== undefined || speechLanguage(inner) === 'french') ? inner : undefined;
};

/** `text` without its quoted French: an English sentence's frame, what its own language is judged by. */
const withoutQuotedFrench = (text: string) => text.replace(QUOTED, (...args) => (quotedFrench(args as unknown as RegExpMatchArray) ? ' ' : args[0]));

/** An English stretch cut at its quoted French, each quote to be read in the French voice. */
function splitQuotedFrench(text: string): SpeechPart[] {
  const out: SpeechPart[] = [];
  let at = 0;
  for (const m of text.matchAll(QUOTED)) {
    const inner = quotedFrench(m);
    if (inner === undefined) continue;
    out.push({ text: text.slice(at, m.index).trim(), language: 'english' }, { text: inner, language: 'french' });
    at = m.index! + m[0].length;
  }
  out.push({ text: text.slice(at).trim(), language: 'english' });
  return out;
}

const ENDS_A_THOUGHT = /[.!?…:;,»"”')\]]$/;
// Between sentences: after . ! ? or … and any closing quote or bracket (French puts a space before
// « » 's closer), and never just before a closer, so « Je suis allé. » stays whole.
const SENTENCE_GAP = /(?<=[.!?…](?:\s?[»"”’')\]])*)\s+(?![»”’)\]])/u;

/**
 * Text cut into pieces for one speech request each, each in one language: whole sentences of the same
 * language packed up to `max` characters, an overlong one cut at its clauses, else words. A sentence
 * is judged by its frame, and each side of a colon on its own ("Here's how: je suis allé…"); in an
 * English one, quoted French (« … », or “ … ” that reads as French) is cut out and read in the French
 * voice. A sentence with no sign of either language takes the one before it (the first, the text's as a
 * whole, else `fallback`: English for replies, French for a word from the popup). A line that ends
 * without punctuation gets a full stop, so a list read as one piece still pauses between its items.
 * `language` reads it all in one.
 */
export function speechParts(
  text: string,
  opts: { max?: number; language?: SpeechLanguage; fallback?: SpeechLanguage } = {},
): SpeechPart[] {
  const max = opts.max ?? SPEECH_CHUNK_CHARS;
  let language: SpeechLanguage = opts.language ?? speechLanguage(text) ?? opts.fallback ?? 'english';
  const pieces: SpeechPart[] = [];
  const add = (stretch: string, lang: SpeechLanguage) => {
    for (const clause of splitTo(stretch, max, /(?<=[,;:])\s+/)) {
      for (const piece of splitTo(clause, max, /\s+/, true)) {
        // A stray "..." or closing quote has nothing to say, and alone it would be refused.
        if (/[\p{L}\p{N}]/u.test(piece)) pieces.push({ text: piece, language: lang });
      }
    }
  };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!/[\p{L}\p{N}]/u.test(line)) continue;
    const ended = ENDS_A_THOUGHT.test(line) ? line : `${line}.`;
    for (const sentence of ended.split(SENTENCE_GAP)) {
      if (opts.language) {
        add(sentence, opts.language);
        continue;
      }
      for (const segment of sentence.split(/(?<=:)\s+/)) {
        const frame = speechLanguage(withoutQuotedFrench(segment));
        language = frame ?? speechLanguage(segment) ?? language;
        if (frame === 'english') for (const part of splitQuotedFrench(segment)) add(part.text, part.language);
        else add(segment, language);
      }
    }
  }
  const parts: SpeechPart[] = [];
  for (const piece of pieces) {
    const last = parts.at(-1);
    if (last && last.language === piece.language && last.text.length + 1 + piece.text.length <= max) last.text += ` ${piece.text}`;
    else parts.push({ ...piece });
  }
  return parts;
}

// `text` as is if it fits, else split at `at` and packed back up to `max`; a single word longer than
// `max` (no such French word, but a pasted string might be) is cut when `hard`.
function splitTo(text: string, max: number, at: RegExp, hard = false): string[] {
  if (text.length <= max) return [text];
  const out: string[] = [];
  for (const part of text.split(at)) {
    if (!part) continue;
    const last = out.at(-1);
    if (last !== undefined && last.length + 1 + part.length <= max) out[out.length - 1] = `${last} ${part}`;
    else if (hard && part.length > max) for (let i = 0; i < part.length; i += max) out.push(part.slice(i, i + max));
    else out.push(part);
  }
  return out;
}

export type WavFormat = { sampleRate: number; channels: number; dataOffset: number };

const MAX_WAV_HEADER = 4096;
const ascii = (b: Uint8Array, at: number) => String.fromCharCode(b[at]!, b[at + 1]!, b[at + 2]!, b[at + 3]!);

/**
 * The format of a 16-bit PCM WAV and where its samples start, read from its first bytes. Undefined
 * while more bytes are needed. Ollama streams the WAV as it's made, so its length fields are
 * placeholders (0xFFFFFFFF) and aren't used. Throws for anything that isn't 16-bit PCM.
 */
export function readWavHeader(head: Uint8Array): WavFormat | undefined {
  if (head.length < 12) return undefined;
  if (ascii(head, 0) !== 'RIFF' || ascii(head, 8) !== 'WAVE') throw new Error('The audio is not a WAV.');
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  let format: Omit<WavFormat, 'dataOffset'> | undefined;
  for (let at = 12; ; ) {
    if (at >= MAX_WAV_HEADER) throw new Error('The WAV header is too long.');
    if (head.length < at + 8) return undefined;
    const id = ascii(head, at);
    const size = view.getUint32(at + 4, true);
    if (id === 'data') {
      if (!format) throw new Error('The WAV has no format.');
      return { ...format, dataOffset: at + 8 };
    }
    if (id === 'fmt ') {
      if (head.length < at + 24) return undefined;
      const encoding = view.getUint16(at + 8, true);
      const bits = view.getUint16(at + 22, true);
      // 1 is PCM; 0xFFFE (extensible) is PCM too when it says 16 bits.
      if ((encoding !== 1 && encoding !== 0xfffe) || bits !== 16) throw new Error('The audio is not 16-bit PCM.');
      format = { channels: view.getUint16(at + 10, true), sampleRate: view.getUint32(at + 12, true) };
      if (!format.channels || !format.sampleRate) throw new Error('The WAV format is broken.');
    }
    at += 8 + size + (size & 1);
  }
}

/**
 * Turns 16-bit little-endian PCM into samples between -1 and 1, mixed down to one channel. Bytes
 * arrive in network-sized pieces, so a frame split between two pieces waits for the rest.
 */
export function pcm16Decoder(channels: number): (bytes: Uint8Array) => Float32Array {
  const frame = 2 * channels;
  let carry = new Uint8Array(0);
  return (bytes) => {
    const all = new Uint8Array(carry.length + bytes.length);
    all.set(carry);
    all.set(bytes, carry.length);
    const usable = all.length - (all.length % frame);
    carry = all.slice(usable);
    const view = new DataView(all.buffer, 0, usable);
    const out = new Float32Array(usable / frame);
    for (let i = 0; i < out.length; i++) {
      let sum = 0;
      for (let c = 0; c < channels; c++) sum += view.getInt16((i * channels + c) * 2, true);
      out[i] = sum / channels / 32768;
    }
    return out;
  };
}
