// Drawing pictures (README "Drawing pictures"): the model offers, the user draws. When someone asks for a
// picture, the model calls draw_picture with a description written for an image model. Nothing is drawn
// then: the reply carries a card with the description, and only the user's Draw sends it to the image
// server (HEARTH_DRAWING_URL: stable-diffusion.cpp's sd-server, on another machine with a GPU), which takes
// about half a minute. The picture streams back to the page and is never stored: a reload leaves the card
// saying it was drawn, with its seed, so Draw again makes the same picture. The card offers two tiers, Fast
// and Hi-Res (`Tier`): an admin picks each one's model from the catalog and who may use it, in Settings, and a
// model whose licence asks for review of what's drawn is for admins only whatever its tier says.
//
// Like web search, the user decides each time (the card), because a drawing costs another machine half a
// minute and the description is the model's guess at what they want; unlike search, the model doesn't wait
// for the answer: the card's outcome reaches it in later turns, as the tool's result (`withDrawing`).
//
// Changing a picture (a photo they sent, or one drawn here): the call also says which (`edit`) and the change, and
// the card offers both, Change it (Fast's model, if it can edit: the page sends the picture with the change) or Draw a
// new one (the whole description, either tier). The picture comes from the page and goes straight to the image
// server, never into storage.
import type { Context, Hono } from 'hono';
import { stream } from 'hono/streaming';
import type { StreamingApi } from 'hono/utils/stream';
import type { DB } from './db.ts';
import { drawingRun, drawingRuns, isRunId, type DrawingRun, type DrawingRuns } from './drawing-runs.ts';
import { requireAdmin } from './model-routes.ts';
import type { ChatFn, ChatMessage, ToolCall } from './ollama.ts';
import { plainSymbols } from '../shared/plain-symbols.ts';
import { MAX_IMAGE_BYTES, parseImages } from './images.ts';
import type { SessionUser } from './sessions.ts';

type Env = { Variables: { user: SessionUser } };

import {
  DRAWING_ROLES,
  isEditSource,
  isExtraIndex,
  isLoraName,
  isSeed,
  isShape,
  isTier,
  MAX_COMMENT_CHARS,
  MAX_DRAWING_PROMPT_CHARS,
  MAX_EXTRA_PICTURES,
  isMessageId,
  isMessageTime,
  isPlaced,
  MAX_PICTURE_LORAS,
  MAX_SEED,
  MAX_SEEN_CHARS,
  randomSeed,
  ROLE_LABEL,
  SHAPES,
  TIER_LABEL,
  TIERS,
  withTrigger,
  type Drawing,
  type DrawingRole,
  type DrawingSlot,
  type DrawingState,
  type DrawLora,
  type DrawTier,
  type EditSource,
  type Shape,
  type Tier,
} from '../shared/drawing.ts';

export type { Drawing } from '../shared/drawing.ts';
export type DrawingUsers = 'admins' | 'everyone';

/**
 * A model hearth can draw with, from the catalog (HEARTH_DRAWING_CATALOG; without one, the configured model and
 * hearth's own Kroma beside it). `review`: its licence asks whoever deploys it to review what it makes (Kroma's,
 * the Krea 2 Community License, does), so only admins draw with it, whichever tier it's in and whatever that
 * tier allows. Keeping it to admins is hearth's review.
 */
export type DrawingModel = {
  /** What a tier names it by. */
  id: string;
  label: string;
  recipe: string;
  /** Slot to file id, as the server's /sdcpp/v1/model-files lists them. */
  models: Record<string, string>;
  steps?: number;
  cfgScale?: number;
  review: boolean;
  /** It can change a picture it's given (sd-server's ref_images): FLUX.2 klein can, Kroma can't. */
  edits: boolean;
  /** LoRAs to draw with, each ticked per picture on the card (only the catalog lists them). */
  loras?: DrawingLora[];
};
/**
 * A LoRA for a catalog model: its file as the image server's GET /sdapi/v1/loras lists it (`path`, a file in its
 * models/loras), sent as sd-server's `lora` with its `strength` (0 to 2). The file stays on the image server; hearth only
 * names it, and only once that server lists it (a picture naming a file it lacks can wedge sd-server).
 */
export type DrawingLora = DrawLora & {
  path: string;
  strength: number;
  /** It draws the assistant itself (a LoRA made from how the user pictures it), so looking at the picture, it knows it's them. */
  assistant?: boolean;
};
/** Who a picture shows, when one of its LoRAs draws the assistant: the words that drew them, if the LoRA has any. */
export type SelfPortrait = { trigger?: string };
/** A tier's model, or the model that changes pictures (none: off; Hi-Res and Changes only), and who may use it. */
export type TierSetting = { model: string | null; users: DrawingUsers };
/** What an admin sets: Fast, Hi-Res and Changes (shared/drawing.ts, DRAWING_ROLES). */
export type Tiers = Record<DrawingRole, TierSetting>;
export type DrawingRequest = { prompt: string; shape: Shape; edit?: EditSource; change?: string };

export const DRAW_PICTURE_TOOL = {
  type: 'function',
  function: {
    name: 'draw_picture',
    description:
      'Offer to draw a picture. The user sees your description on a card and presses Draw if they want it ' +
      '(it takes about half a minute); nothing is drawn until they do.',
    parameters: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description:
            'The picture, described for an image model in one detailed English paragraph: the subject, what it is doing, ' +
            'the setting, the composition and framing, the lighting, the colours and the style (photo, painting, sketch...).',
        },
        shape: { type: 'string', enum: Object.keys(SHAPES), description: 'square, landscape (wide) or portrait (tall).' },
        edit: {
          type: 'string',
          enum: ['photo', 'picture'],
          description:
            'Only when they ask to change an existing image: "photo" for the photo they sent last, "picture" for the last ' +
            'picture drawn in this chat. Leave it out for a new picture.',
        },
        change: {
          type: 'string',
          description:
            'With edit: the change, as one short instruction for an image editor, saying what to keep ' +
            '("Make the sky dark and stormy; keep everything else the same").',
        },
      },
      required: ['prompt'],
    },
  },
};

/** Appended to the system prompt whenever the tool is offered, so it stays the same between turns. */
export const DRAWING_INSTRUCTIONS = `## Drawing pictures

You can draw pictures with the draw_picture tool. When someone asks you to draw, paint, sketch, illustrate or make a picture or image of something, call draw_picture with a detailed description of it, instead of describing a picture in words or saying you can't draw. The call doesn't draw anything yet: they see your description on a card under your reply and decide whether to draw it. So after the call, add a short line about it, and never write as if the picture were already finished. Only call it when they ask for a picture: talking about pictures or art, or "picture this", isn't asking for one.

When they ask to change a photo they sent or a picture drawn here ("make the sky darker", "put him on a horse", "turn it into a watercolor"), call draw_picture with edit ("photo" or "picture"), change (the change as a short instruction, saying what to keep), and prompt (the whole picture described again with the change made). The card lets them change that picture or draw a new one from your description.`;

/** The tool's answer when the card is shown. */
export const DRAWING_SHOWN =
  'The card with your description is under your reply now. They press Draw if they want the picture (about half a minute). ' +
  "Add a short line about it, and don't describe the picture as finished.";
/** The tool's answer when nothing could draw it. */
export const DRAWING_OFF =
  "Nothing was shown: the computer that draws pictures is switched off right now. Tell them you can't draw at the moment, and that they can ask again later.";

const cleanText = (value: unknown) => (typeof value === 'string' ? value.trim().slice(0, MAX_DRAWING_PROMPT_CHARS) : '');

/**
 * What a draw_picture call asks for (the shape defaults to square); undefined for any other call or an empty one. An
 * edit without its change uses the description as the instruction.
 */
export function drawingFromCall(call: ToolCall): DrawingRequest | undefined {
  if (call.function.name !== 'draw_picture') return undefined;
  const args = call.function.arguments ?? {};
  const prompt = cleanText(args.prompt);
  if (!prompt) return undefined;
  const asked = { prompt, shape: isShape(args.shape) ? args.shape : 'square' } as DrawingRequest;
  if (!isEditSource(args.edit)) return asked;
  return { ...asked, edit: args.edit, change: cleanText(args.change) || prompt };
}

/**
 * The drawing this reply has already offered: the last draw_picture call after the last user message whose
 * answer showed the card. A reply resumed after a search card keeps it this way.
 */
export function drawingInTurn(prompt: ChatMessage[]): DrawingRequest | undefined {
  const turn = prompt.slice(prompt.findLastIndex((m) => m.role === 'user') + 1);
  let found: DrawingRequest | undefined;
  for (const [i, m] of turn.entries()) {
    if (m.role !== 'assistant' || !m.tool_calls) continue;
    const answers = turn.slice(i + 1).filter((a) => a.role === 'tool' && a.tool_name === 'draw_picture');
    m.tool_calls.forEach((call) => {
      const asked = drawingFromCall(call);
      if (asked && answers.some((a) => a.content === DRAWING_SHOWN)) found = asked;
    });
  }
  return found;
}

const OUTCOME: Record<DrawingState, string> = {
  offered: "The card was shown under your reply; they haven't drawn it.",
  drawn: 'The card was shown under your reply, and they drew the picture and saw it.',
  declined: 'The card was shown under your reply; they chose not to draw it.',
};
const EDITED = 'The card was shown under your reply, and they changed the picture as asked and saw the result.';
const DRAWN_NEW = 'The card was shown under your reply, and they drew a new picture from your description instead of changing it, and saw it.';
const DRAWN_ANSWERS = [OUTCOME.drawn, EDITED, DRAWN_NEW];

/**
 * A note on the newest message when the chat's latest picture card was drawn: that picture is on their screen, and a
 * change to it should come as an edit. Without it, a long chat of plain draw_picture calls taught the model to answer
 * "now change it so…" with a new description alone (chat 76, replayed: edit in 0 of 8).
 */
export function editNote(name: string, history: ChatMessage[]): string {
  const answer = history.findLast((m) => m.role === 'tool' && m.tool_name === 'draw_picture');
  if (!answer || !DRAWN_ANSWERS.some((drawn) => answer.content.startsWith(drawn))) return '';
  return `[The last picture you drew for ${name} is on their screen. If ${name} wants it changed, call draw_picture with edit "picture", change (one short sentence: what to change, and to keep the rest) and prompt (the whole picture again with the change); leave edit out only for a different picture.]`;
}

/** What a drawn picture used, and what the model saw and said about it. */
function aboutDrawn(drawing: Drawing): string {
  const loras = drawing.loras?.length ? `\nIt was drawn with the LoRA${drawing.loras.length > 1 ? 's' : ''} ${drawing.loras.join(', ')}.` : '';
  const seen = drawing.seen ? `\nYou looked at the picture. It shows: ${drawing.seen}` : '';
  const said = drawing.comment ? `\nYou told them: ${drawing.comment}` : '';
  return loras + seen + said;
}
/** How much of an extra picture's changed description the model reads back (what it saw says the rest). */
const EXTRA_DESCRIPTION_CHARS = 400;
/**
 * How many of a card's more pictures the model reads about, the latest ones; earlier ones are only counted. Each one
 * read costs up to ~2,200 characters in every later prompt (its description, what it saw and what it said).
 */
export const EXTRA_PICTURES_READ = 3;
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max).trimEnd()}…` : text);

/**
 * The tool's answer for a stored drawing: what became of the card, and once drawn, what it saw and said about it; then
 * the more pictures they drew from the card (Draw another), numbered from 2: the latest EXTRA_PICTURES_READ in full,
 * any before them only counted. A card with none reads as it always did, and one with up to that many as it did before.
 */
function outcome(drawing: Drawing): string {
  if (drawing.state !== 'drawn') return OUTCOME[drawing.state];
  const what = drawing.edit ? (drawing.edited ? EDITED : DRAWN_NEW) : OUTCOME.drawn;
  // More pictures with a place of their own (v0.20.1 on) are read there (laterPictures); these are v0.20.0's, which
  // always came before any of those, so their numbers are their indexes.
  const extra = (drawing.extra ?? []).filter((e) => !isPlaced(e));
  const skipped = Math.max(0, extra.length - EXTRA_PICTURES_READ);
  const earlier =
    skipped === 0
      ? ''
      : skipped === 1
        ? '\n\nPicture 2: they drew another one from your card.'
        : `\n\nPictures 2 to ${skipped + 1}: they drew ${skipped} more from your card.`;
  const more = extra.slice(skipped).map((e, j) => `\n\nPicture ${skipped + j + 2}: they drew another one from your card, ${howDrawn(drawing, e)}.${aboutDrawn(e)}`);
  return what + aboutDrawn(drawing) + earlier + more.join('');
}

/** How a more picture's description relates to its card's. */
const howDrawn = (card: Drawing, e: Drawing) =>
  e.prompt === card.prompt ? 'from the same description' : `with the description changed to: «${clip(e.prompt, EXTRA_DESCRIPTION_CHARS)}»`;

/** A message as the prompt builders have it, for placing the more pictures drawn after it: its id, or its time in a private chat. */
export type ChatPlace = { role: string; id?: number; at?: string | null; drawing?: Drawing | null };

/**
 * The more pictures with a place of their own (Draw another, v0.20.1 on), as notes for the model on the first message
 * of theirs after that place: what was drawn there, while they kept talking. Keyed by index in `chat`, the messages in
 * the prompt; `cards` is every message of the chat, folded ones too, as a card can be older than the summary. A picture
 * whose next message of theirs isn't in `chat` (folded, or not sent yet) isn't read. Per card, the latest
 * EXTRA_PICTURES_READ read in full, the ones before only in a line; each note's words follow from the chat as stored, so
 * a turn reads the same the next time unless a newer picture is drawn from that card.
 */
export function laterPictures(name: string, cards: ChatPlace[], chat: ChatPlace[]): Map<number, string> {
  const notes = new Map<number, string[]>();
  for (const message of cards) {
    const card = message.drawing;
    if (!card || card.state !== 'drawn' || !card.extra?.length) continue;
    const placed = card.extra.map((e, i) => ({ e, n: i + 2 })).filter(({ e }) => isPlaced(e));
    placed.forEach(({ e, n }, k) => {
      const target = chat.findIndex(
        (m) =>
          m.role === 'user' &&
          (e.after !== undefined && m.id !== undefined ? m.id > e.after : e.afterAt !== undefined && typeof m.at === 'string' ? m.at > e.afterAt : false),
      );
      if (target < 0) return;
      const full = k >= placed.length - EXTRA_PICTURES_READ;
      const note = `[Before this message, ${name} pressed Draw another on your picture card for «${clip(card.prompt, 80)}» and drew picture ${n} from it, ${howDrawn(card, e)}.${full ? aboutDrawn(e) : ''}]`;
      notes.set(target, [...(notes.get(target) ?? []), note]);
    });
  }
  return new Map([...notes].map(([i, list]) => [i, list.join('\n')]));
}

/** A message with the notes on pictures drawn before it, ahead of its words. */
export const afterPictures = (content: string, note: string | undefined) => (note ? `${note}\n\n${content}` : content);

/**
 * A stored reply that offered a drawing, as the model reads it in later turns: its call, the card's outcome
 * as the tool's answer, then what it wrote. The outcome changes once (when they draw or decline), after which
 * the prompt reads the same every turn.
 */
export function withDrawing(reply: ChatMessage, drawing: Drawing | null): ChatMessage[] {
  if (!drawing) return [reply];
  const args = { prompt: drawing.prompt, shape: drawing.shape, ...(drawing.edit ? { edit: drawing.edit, change: drawing.change ?? drawing.prompt } : {}) };
  const call: ToolCall = { function: { name: 'draw_picture', arguments: args } };
  return [
    { role: 'assistant', content: '', tool_calls: [call] },
    { role: 'tool', tool_name: 'draw_picture', content: outcome(drawing) },
    reply,
  ];
}

// ── storage: only the description, its shape, the outcome and the seed; never the picture ──

/** The drawing a message of this user's offered, if any. */
export function getDrawing(db: DB, userId: number, messageId: number): Drawing | undefined {
  const row = db
    .prepare(
      `SELECT m.drawing FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE m.id = ? AND c.user_id = ? AND m.drawing IS NOT NULL`,
    )
    .get(messageId, userId) as { drawing: string } | undefined;
  return (row && parseDrawing(row.drawing)) ?? undefined;
}

export const parseDrawing = (json: string | null): Drawing | null => (json ? (JSON.parse(json) as Drawing) : null);

const STATES: readonly DrawingState[] = ['offered', 'drawn', 'declined'];
/** LoRA names as a page or a request sends them: a list of up to MAX_PICTURE_LORAS different names, else undefined. */
function loraNames(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_PICTURE_LORAS || !value.every(isLoraName)) return undefined;
  return new Set(value).size === value.length ? value : undefined;
}
/** A drawing as a browser sends it back with a private chat's history; null if it isn't a well-formed one. */
export function readDrawing(value: unknown): Drawing | null {
  const read = readOne(value);
  if (!read) return null;
  // More pictures drawn from the card: each a drawn picture of its own, never an offer to change one, never nested.
  const list = (value as { extra?: unknown }).extra;
  const extra = Array.isArray(list)
    ? list
        .slice(0, MAX_EXTRA_PICTURES)
        .map((e) => {
          const one = readOne(e);
          if (!one) return null;
          // With its seed and tier, so a locked chat's Draw it again makes the same picture after a reload (the first
          // picture's are added by its route; a private chat's page has no Draw it again, and they're harmless there).
          const { after, afterAt, seed, tier } = e as { after?: unknown; afterAt?: unknown; seed?: unknown; tier?: unknown };
          return {
            ...one,
            ...(isSeed(seed) ? { seed } : {}),
            ...(isTier(tier) ? { tier } : {}),
            ...(isMessageId(after) ? { after } : {}),
            ...(isMessageTime(afterAt) ? { afterAt } : {}),
          };
        })
        .filter((e): e is Drawing => !!e && e.state === 'drawn' && !e.edit)
    : [];
  return extra.length && read.state === 'drawn' ? { ...read, extra } : read;
}

function readOne(value: unknown): Drawing | null {
  const d = value as Partial<Drawing> | null;
  if (!d || typeof d !== 'object' || typeof d.prompt !== 'string' || !isShape(d.shape) || !STATES.includes(d.state as DrawingState)) return null;
  const prompt = d.prompt.trim();
  if (!prompt || prompt.length > MAX_DRAWING_PROMPT_CHARS) return null;
  const looked = (value: unknown, max: number) => (typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : undefined);
  const seen = d.state === 'drawn' ? looked(d.seen, MAX_SEEN_CHARS) : undefined;
  const comment = d.state === 'drawn' ? looked(d.comment, MAX_COMMENT_CHARS) : undefined;
  const loras = d.state === 'drawn' ? loraNames(d.loras) : undefined;
  const read: Drawing = {
    prompt,
    shape: d.shape,
    state: d.state as DrawingState,
    ...(loras?.length ? { loras } : {}),
    ...(seen ? { seen } : {}),
    ...(comment ? { comment } : {}),
  };
  if (!isEditSource(d.edit)) return read;
  const change = typeof d.change === 'string' ? d.change.trim() : '';
  return {
    ...read,
    edit: d.edit,
    change: change && change.length <= MAX_DRAWING_PROMPT_CHARS ? change : prompt,
    ...(d.edited === true && read.state === 'drawn' ? { edited: true } : {}),
  };
}

/** Whether `other` is a message in the same chat as `messageId`, both this user's. */
function sameChat(db: DB, userId: number, messageId: number, other: number): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM messages a JOIN messages b ON b.conversation_id = a.conversation_id
       JOIN conversations c ON c.id = a.conversation_id
       WHERE a.id = ? AND b.id = ? AND c.user_id = ?`,
    )
    .get(messageId, other, userId);
}

/** Records what became of a message's drawing; false if it isn't one of this user's. */
export function setDrawing(db: DB, userId: number, messageId: number, drawing: Drawing): boolean {
  return (
    db
      .prepare(
        `UPDATE messages SET drawing = ? WHERE id = ? AND drawing IS NOT NULL
         AND conversation_id IN (SELECT id FROM conversations WHERE user_id = ?)`,
      )
      .run(JSON.stringify(drawing), messageId, userId).changes > 0
  );
}

// ── looking at the picture once it's drawn ──
//
// The model never saw its own pictures, so it couldn't tell how one turned out (a fire drawn against someone's head
// went unremarked). Now every finished picture is looked at once, in the background, and what it shows is kept as text
// on the drawing (`seen`), read back in later turns: the picture itself is still never kept, like a photo's
// `image_note`. When the card asks for it, the model also says a sentence or two about it (`comment`), shown under the
// picture and kept beside what it saw.

/** Who the assistant is in a picture of itself: the person its LoRA's words drew, else the main person. */
const whoIsYou = (self: SelfPortrait) => (self.trigger ? `person described as «${self.trigger}»` : 'main person in it');

// A picture drawn with a LoRA of the assistant shows the assistant: told nothing, the model took the person for a
// stranger (4 of 4 comments said "she", on the owner's character LoRA) or, in the owner's chats, for the user ("you look
// so nice"). Told who it is, it described the picture as itself 4 of 4 ("I am sitting on…") and its comments spoke as the
// one pictured 4 of 4 ("seeing myself sitting there…"; live model, 2026-12-30, ad hoc).
/** What the model is asked about a finished picture. */
const lookAt = (asked: string, self?: SelfPortrait) =>
  `You made this picture with an image model, from this description: «${asked}». ` +
  (self ? `The ${whoIsYou(self)} is you: this is a picture of you, so describe them as yourself ("me", "I"). ` : '') +
  `For the record (this isn't shown to ` +
  "anyone; it stands in for the picture in your conversation from now on), describe in two or three sentences what " +
  'the picture actually shows, including where the main things are relative to each other, and say plainly anything ' +
  'that came out differently from the description: something missing or added, something in the wrong place, garbled ' +
  'text. If it matches, say so. Reply with only that.';
// The comment goes by what the picture was seen to show, never by what was asked: told the request, the model
// praised "that single sheet of pastry" on a picture whose top was still separate puffs (3 of 3), while the plain
// description, asked the same, said the request wasn't followed (3 of 3).
const commentOn = (name: string, seen: string, self?: SelfPortrait, assistant?: string) =>
  `[This is the picture you just drew for ${name}.` +
  (self ? ` It's a picture of you${assistant ? `, ${assistant},` : ''} as ${name} imagines you: the ${whoIsYou(self)} is you, not ${name}.` : '') +
  `${seen ? ` You looked at it closely first, and it shows: ${seen}` : ''}] ` +
  'What do you think of how it came out? Say it to them in a sentence or two, in your own words.';

export type DrawingEyes = {
  /** What a finished picture shows, as text for later turns (background priority); `self` when it's a picture of the assistant. */
  describe: (image: string, asked: string, self?: SelfPortrait) => Promise<string>;
  /** A sentence or two about it in the assistant's own voice, from what it saw (`seen`), streamed (as a reply: they're watching). */
  comment: (image: string, seen: string, user: SessionUser, signal: AbortSignal, self?: SelfPortrait) => AsyncIterable<string>;
};

/** The model's eyes on its pictures: `describeImages` for what they show, `chat` (with the user's assistant's prompt) for a comment. */
export function drawingEyes(deps: {
  describeImages?: (messages: ChatMessage[]) => Promise<string>;
  chat: ChatFn;
  systemPrompt: (user: SessionUser) => string;
  /** What this user calls the assistant, to tell it the picture is of it. */
  assistantName?: (user: SessionUser) => string;
}): DrawingEyes | undefined {
  const { describeImages } = deps;
  if (!describeImages) return undefined;
  return {
    describe: async (image, asked, self) => (await describeImages([{ role: 'user', content: lookAt(asked, self), images: [image] }])).slice(0, MAX_SEEN_CHARS),
    comment: (image, seen, user, signal, self) =>
      deps.chat(
        [
          { role: 'system', content: deps.systemPrompt(user) },
          { role: 'user', content: commentOn(user.name, seen, self, deps.assistantName?.(user)), images: [image] },
        ],
        signal,
        { userId: user.id },
      ),
  };
}

/**
 * What the model saw in this message's picture (and said about it): the card's first picture, or its extra picture
 * `slot`. Kept only if that picture is still the one recorded (same seed).
 */
export function saveLook(db: DB, userId: number, messageId: number, seed: number, look: { seen?: string; comment?: string }, slot?: number): void {
  const now = getDrawing(db, userId, messageId);
  const target = slot === undefined ? now : now?.extra?.[slot];
  if (!now || !target || target.state !== 'drawn' || target.seed !== seed) return;
  const looked = { ...target, ...(look.seen ? { seen: look.seen } : {}), ...(look.comment ? { comment: look.comment } : {}) };
  setDrawing(db, userId, messageId, slot === undefined ? looked : { ...now, extra: now.extra!.map((e, i) => (i === slot ? looked : e)) });
}

/**
 * Records a picture drawn from a message's card, read and written at once: the first picture (`slot` undefined; the card's
 * more pictures stay), a more picture already recorded (its index), or a new one (appended, up to MAX_EXTRA_PICTURES).
 * Its index among the more pictures, or undefined for the first one (or when there's no room or no such card).
 */
function recordPicture(db: DB, userId: number, messageId: number, slot: DrawingSlot | undefined, picture: Drawing): number | undefined {
  const now = getDrawing(db, userId, messageId);
  if (!now) return undefined;
  if (slot === undefined) {
    setDrawing(db, userId, messageId, { ...picture, ...(now.extra?.length ? { extra: now.extra } : {}) });
    return undefined;
  }
  const extra = [...(now.extra ?? [])];
  const at = slot === 'new' ? extra.length : slot;
  if (at >= MAX_EXTRA_PICTURES || at > extra.length) return undefined;
  // A Redraw keeps the picture's place in the chat; a new one brings its own.
  const was = extra[at];
  const place = was ? { ...(was.after !== undefined ? { after: was.after } : {}), ...(was.afterAt !== undefined ? { afterAt: was.afterAt } : {}) } : {};
  extra[at] = { ...picture, ...place };
  setDrawing(db, userId, messageId, { ...now, extra });
  return at;
}

// ── the image server ──
//
// sd-server's native job API (stable-diffusion.cpp, examples/server/api.md; checked against master-1154-3d0df00):
// POST /sdcpp/v1/img_gen names the recipe and its files on every picture, so a picture is Kroma's even after
// someone else's request left another model current (an applied selection stays current for every later
// request that names none). It answers 202 with a job, and GET /sdcpp/v1/jobs/{id} reports the job's stage
// (loading a model, sampling step n of 8, encoding) until it completes, fails or is cancelled. The A1111 route
// hearth used first (/sdapi/v1/txt2img) used whatever model was current and never reported its step.
// Measured on the owner's laptop (RTX 4060 8 GB, 32 GB RAM): Kroma's first picture 63 s, then ~29 s; a switch
// to another recipe and back took 59 s and 45 s, and left both models in RAM (1.5 GB free) until the server's
// idle unload.

/** What a picture is waiting on, for the card. */
export type DrawProgress =
  | { stage: 'queued'; position?: number }
  | { stage: 'loading' }
  | { stage: 'preparing' }
  | { stage: 'drawing'; step: number; steps: number }
  | { stage: 'finishing' };

/**
 * `source`: the picture to change (PNG or JPEG, base64), sent as sd-server's ref_images; only to a model that edits.
 * `loras`: names of the tier model's LoRAs to draw with (new pictures only); their trigger words join the prompt.
 */
export type DrawJob = { prompt: string; width: number; height: number; seed: number; tier?: Tier; source?: string; loras?: string[] };
export type DrawEvents = {
  onProgress?: (p: DrawProgress) => void;
  /** Said once, when the backup server takes the picture (the main one is off): it'll take minutes. */
  onBackup?: () => void;
  signal?: AbortSignal;
};
export type DrawFn = (
  /** `tier`: whose model draws it (Fast unless said); the route has already checked the user may use it. */
  job: DrawJob,
  events?: DrawEvents,
) => Promise<string>;

export type DrawingService = {
  /** Whether this user may draw at all: at least one tier is theirs. */
  allowed: (user: SessionUser) => boolean;
  /** The tiers this user may draw with, Fast first, each with its model's name. */
  tiersFor: (user: SessionUser) => DrawTier[];
  /** Whether this user may draw with `role`'s model (a tier, or Changes for changing a picture). */
  mayUse: (user: SessionUser, role: DrawingRole) => boolean;
  /** The name of the model that changes pictures, if this user may change them; undefined otherwise. */
  editFor: (user: SessionUser) => string | undefined;
  /** The catalog an admin picks from. */
  catalog: DrawingModel[];
  /** When a picture of `tier`'s model drawn with these LoRAs shows the assistant (a LoRA marked `assistant`): who it is in it. */
  selfPortrait: (tier: Tier, loras: string[]) => SelfPortrait | undefined;
  /** Each tier's model and who may use it: the defaults, with an admin's choice over them. */
  tiers: () => Tiers;
  /** An admin's change to the tiers, for everyone; an error to show, or undefined once saved. */
  setTiers: (change: unknown, by: string) => string | undefined;
  /** Whether an image server (the main one, else the backup) answers and has the recipe and every file of `user`'s first tier's model (or Fast's), checked at most every 30 seconds per model and server. */
  available: (user?: SessionUser) => Promise<boolean>;
  /** Draws one picture, on the main server unless only the backup can take it; the PNG, base64. An abort cancels the job on the server. */
  draw: DrawFn;
};

const CHECK_EVERY_MS = 30_000;
const CHECK_TIMEOUT_MS = 3000;
const REQUEST_TIMEOUT_MS = 15_000;
const POLL_MS = 500;
/** Polls that may fail in a row (a blip on the network) before the picture is given up on. */
const POLL_FAILURES = 6;
/** A first picture loads the model (~60 s on the measured laptop), a switch as long again, and a queue more. */
const DRAW_TIMEOUT_MS = 6 * 60_000;
/** The backup is slower: on the mini PC's integrated GPU a 1024x768 picture took 49 s (klein) and 189 s (Kroma, ~20 s a step), cold. */
const BACKUP_DRAW_TIMEOUT_MS = 15 * 60_000;

export type DrawingConfig = {
  url: string;
  users: DrawingUsers;
  /** The recipe and its files, named on every picture: a recipe id from /sdcpp/v1/recipes, and slot=file id pairs from /sdcpp/v1/model-files. */
  recipe: string;
  models: string;
  /** Overrides of the recipe's own steps and guidance; undefined uses the recipe's. */
  steps?: number;
  cfgScale?: number;
  /** Sent as Authorization: Bearer, when sd-server was started with --api-key-file. */
  apiKey?: string;
  /** A second sd-server, for when the first can't be reached (HEARTH_DRAWING_FALLBACK_URL, _API_KEY; the key defaults to apiKey). */
  fallback?: { url: string; apiKey?: string };
  /** hearth's own Kroma (config.ts), in the catalog beside a configured model that isn't it. Absent: only the configured one. */
  kroma?: { recipe: string; models: string };
  /** hearth's FLUX.3 Image Klein (config.ts), in the catalog the same way: never a default, an admin's choice. */
  flux3?: { recipe: string; models: string };
  /** HEARTH_DRAWING_CATALOG: a JSON list of models (id, label, recipe, models, review, edits, steps, cfgScale, loras). Empty: the configured model above, hearth's Kroma and FLUX.3. */
  catalog?: string;
  /** Each tier's default model id and who may use it (HEARTH_DRAWING_FAST, _FAST_USERS, _HIRES, _HIRES_USERS; "off" turns Hi-Res off). */
  fast?: { model?: string; users?: DrawingUsers };
  hires?: { model?: string; users?: DrawingUsers };
  /** The model that changes pictures, and who may (HEARTH_DRAWING_EDIT, _EDIT_USERS; "off" for none). Default: Fast's, if it can, for Fast's users. */
  edit?: { model?: string; users?: DrawingUsers };
};

/** "diffusion_model=diffusion_models/x.gguf,llm=text_encoders/y.gguf" as {slot: file id}; throws on anything else. */
export function parseDrawingModels(text: string): Record<string, string> {
  const models: Record<string, string> = {};
  for (const pair of text.split(',').map((p) => p.trim()).filter(Boolean)) {
    const at = pair.indexOf('=');
    const slot = pair.slice(0, at).trim();
    const id = pair.slice(at + 1).trim();
    if (at < 1 || !id || !/^[a-z0-9_]+$/.test(slot)) throw new Error(`HEARTH_DRAWING_MODELS: "${pair}" isn't slot=file (e.g. vae=vae/ae.safetensors).`);
    models[slot] = id;
  }
  if (!Object.keys(models).length) throw new Error('HEARTH_DRAWING_MODELS names no files.');
  return models;
}

const LABELS: Record<string, string> = { 'flux2-klein-4b': 'FLUX.2 klein 4B', 'krea2-turbo': 'Kroma (Krea 2 turbo)', 'flux3-klein': 'FLUX.3 Image Klein' };
/** Recipes whose models change a picture they're given; a catalog entry's `edits` says otherwise for its own. */
const EDIT_RECIPES = new Set(['flux2-klein-4b', 'flux3-klein']);
const labelFor = (recipe: string) => LABELS[recipe] ?? recipe;

/** One catalog entry from HEARTH_DRAWING_CATALOG; throws on anything malformed, so a bad setting stops the start. */
function catalogEntry(raw: unknown, at: number): DrawingModel {
  const e = raw as Record<string, unknown> | null;
  const where = `HEARTH_DRAWING_CATALOG entry ${at + 1}`;
  if (!e || typeof e !== 'object') throw new Error(`${where} isn't an object.`);
  if (typeof e.id !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/i.test(e.id)) throw new Error(`${where}: id must be a word like klein.`);
  if (typeof e.recipe !== 'string' || !e.recipe) throw new Error(`${where} (${e.id}) names no recipe.`);
  const models =
    typeof e.models === 'string'
      ? parseDrawingModels(e.models)
      : e.models && typeof e.models === 'object'
        ? parseDrawingModels(Object.entries(e.models as Record<string, unknown>).map(([slot, id]) => `${slot}=${String(id)}`).join(','))
        : undefined;
  if (!models) throw new Error(`${where} (${e.id}) names no files (models).`);
  const steps = Number(e.steps) || undefined;
  const cfgScale = Number(e.cfgScale) || undefined;
  const loras = catalogLoras(e.loras, `${where} (${e.id})`);
  return {
    id: e.id,
    label: typeof e.label === 'string' && e.label.trim() ? e.label.trim() : labelFor(e.recipe),
    recipe: e.recipe,
    models,
    ...(steps ? { steps } : {}),
    ...(cfgScale ? { cfgScale } : {}),
    review: e.review === true,
    edits: typeof e.edits === 'boolean' ? e.edits : EDIT_RECIPES.has(e.recipe),
    ...(loras.length ? { loras } : {}),
  };
}

/**
 * A catalog entry's `loras`: [{name, label?, path, strength?, trigger?, assistant?}], each a LoRA file on the image server
 * (`path`, as its /sdapi/v1/loras lists it) at `strength` (0 to 2, default 1), with the words it was trained on (`trigger`);
 * `assistant: true` for one that draws the assistant itself.
 * Throws on anything malformed, as the rest of the catalog does.
 */
function catalogLoras(raw: unknown, where: string): DrawingLora[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error(`${where}: loras must be a list.`);
  const loras = raw.map((l: unknown, i): DrawingLora => {
    const e = l as Record<string, unknown> | null;
    const at = `${where} LoRA ${i + 1}`;
    if (!e || typeof e !== 'object') throw new Error(`${at} isn't an object.`);
    if (!isLoraName(e.name)) throw new Error(`${at}: name must be a word like watercolor.`);
    if (typeof e.path !== 'string' || !e.path.trim() || e.path.length > 200) throw new Error(`${at} (${e.name}) names no file (path).`);
    const strength = e.strength === undefined ? 1 : e.strength;
    if (typeof strength !== 'number' || !(strength >= 0 && strength <= 2)) throw new Error(`${at} (${e.name}): strength must be a number from 0 to 2.`);
    if (e.trigger !== undefined && (typeof e.trigger !== 'string' || e.trigger.trim().length > 200)) throw new Error(`${at} (${e.name}): trigger must be some words.`);
    const label = typeof e.label === 'string' && e.label.trim() ? e.label.trim() : e.name;
    const trigger = typeof e.trigger === 'string' ? e.trigger.trim() : '';
    if (e.assistant !== undefined && typeof e.assistant !== 'boolean') throw new Error(`${at} (${e.name}): assistant must be true or false.`);
    return { name: e.name, label, path: e.path.trim(), strength, ...(trigger ? { trigger } : {}), ...(e.assistant ? { assistant: true } : {}) };
  });
  const names = loras.map((l) => l.name);
  const twice = names.find((n, i) => names.indexOf(n) !== i);
  if (twice) throw new Error(`${where} names the LoRA ${twice} twice.`);
  return loras;
}

/**
 * The models on offer. With HEARTH_DRAWING_CATALOG, its list; without, the configured model (HEARTH_DRAWING_RECIPE and
 * _MODELS, drawn as configured), hearth's Kroma beside it unless that's what's configured, needing review, and then
 * hearth's FLUX.3 the same way (no review: an admin decides who may use it). Throws on anything malformed.
 */
export function drawingCatalog(config: DrawingConfig): DrawingModel[] {
  if (config.catalog?.trim()) {
    let list: unknown;
    try {
      list = JSON.parse(config.catalog);
    } catch {
      throw new Error("HEARTH_DRAWING_CATALOG isn't JSON.");
    }
    if (!Array.isArray(list) || !list.length) throw new Error('HEARTH_DRAWING_CATALOG must be a list of models.');
    const models = list.map(catalogEntry);
    const ids = models.map((m) => m.id);
    const twice = ids.find((id, i) => ids.indexOf(id) !== i);
    if (twice) throw new Error(`HEARTH_DRAWING_CATALOG names ${twice} twice.`);
    return models;
  }
  const configured: DrawingModel = {
    id: config.recipe,
    label: labelFor(config.recipe),
    recipe: config.recipe,
    models: parseDrawingModels(config.models),
    ...(config.steps ? { steps: config.steps } : {}),
    ...(config.cfgScale ? { cfgScale: config.cfgScale } : {}),
    review: false,
    edits: EDIT_RECIPES.has(config.recipe),
  };
  const builtIn = (m: { recipe: string; models: string } | undefined, review: boolean): DrawingModel[] =>
    m && m.recipe !== config.recipe
      ? [{ id: m.recipe, label: labelFor(m.recipe), recipe: m.recipe, models: parseDrawingModels(m.models), review, edits: EDIT_RECIPES.has(m.recipe) }]
      : [];
  return [configured, ...builtIn(config.kroma, true), ...builtIn(config.flux3, false)];
}

/**
 * The tiers before an admin changes them: Fast is HEARTH_DRAWING_FAST's model (default the catalog's first) for
 * HEARTH_DRAWING_FAST_USERS (default HEARTH_DRAWING_USERS); Hi-Res is HEARTH_DRAWING_HIRES's ("off" for none;
 * default the catalog's second, if any) for HEARTH_DRAWING_HIRES_USERS (default admins); Changes is
 * HEARTH_DRAWING_EDIT's ("off" for none; default Fast's model if it changes pictures, else none) for
 * HEARTH_DRAWING_EDIT_USERS (default Fast's). Throws on an unknown id, or a Changes model that can't change pictures.
 */
export function defaultTiers(config: DrawingConfig, catalog: DrawingModel[]): Tiers {
  const known = (id: string | undefined, setting: string) => {
    if (id && !catalog.some((m) => m.id === id)) throw new Error(`${setting} names ${id}, which isn't in the catalog.`);
    return id;
  };
  const fast = known(config.fast?.model, 'HEARTH_DRAWING_FAST') ?? catalog[0]!.id;
  const hiresSetting = config.hires?.model;
  const hires = hiresSetting === 'off' ? null : (known(hiresSetting, 'HEARTH_DRAWING_HIRES') ?? catalog[1]?.id ?? null);
  const editSetting = config.edit?.model;
  const editing = (id: string | null | undefined) => !!id && !!catalog.find((m) => m.id === id)?.edits;
  if (editSetting && editSetting !== 'off' && known(editSetting, 'HEARTH_DRAWING_EDIT') && !editing(editSetting))
    throw new Error(`HEARTH_DRAWING_EDIT names ${editSetting}, which can't change pictures.`);
  const edit = editSetting === 'off' ? null : (editSetting ?? (editing(fast) ? fast : null));
  const fastUsers = config.fast?.users ?? config.users;
  return {
    fast: { model: fast, users: fastUsers },
    hires: { model: hires, users: config.hires?.users ?? 'admins' },
    edit: { model: edit, users: config.edit?.users ?? fastUsers },
  };
}

// An admin's tiers live in `settings`, like the chat model's choice (active-model.ts): they survive a restart, and
// only what was changed is kept over the defaults, so a deploy that changes a default still shows through.
const TIERS_KEY = 'drawing_tiers';
type StoredTiers = { [R in DrawingRole]?: Partial<TierSetting> } & { by?: string; since?: string };

function tierStore(db: DB | undefined) {
  let held: StoredTiers = {}; // without a database (the service on its own, in tests)
  return {
    get(): StoredTiers {
      if (!db) return held;
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(TIERS_KEY) as { value: string } | undefined;
      try {
        return row ? (JSON.parse(row.value) as StoredTiers) : {};
      } catch {
        return {};
      }
    },
    set(value: StoredTiers) {
      if (!db) return void (held = value);
      db.prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(TIERS_KEY, JSON.stringify(value));
    },
  };
}

const isUsers = (value: unknown): value is DrawingUsers => value === 'admins' || value === 'everyone';

/** A job's state as the card shows it, or undefined when there's nothing new to say (unknown stages included). */
export function readJobProgress(job: { status?: string; queue_position?: number; progress?: { stage?: string; completed?: number | null; total?: number | null; unit?: string | null } }): DrawProgress | undefined {
  const p = job.progress ?? {};
  if (job.status === 'queued' || p.stage === 'queued') return { stage: 'queued', ...(job.queue_position ? { position: job.queue_position } : {}) };
  switch (p.stage) {
    // Every job passes through it on the way in (the execution lock), for a moment when nothing else runs; a
    // job behind another is `queued`, with its place. Said as getting ready, not as waiting behind someone.
    case 'waiting':
    case 'preparing':
    case 'conditioning':
      return { stage: 'preparing' };
    case 'loading':
      return { stage: 'loading' };
    case 'sampling':
      return p.unit === 'steps' && Number.isInteger(p.completed) && Number.isInteger(p.total) && p.total! > 0
        ? { stage: 'drawing', step: p.completed!, steps: p.total! }
        : { stage: 'preparing' };
    case 'vae_decode':
    case 'encoding':
      return { stage: 'finishing' };
    default:
      return undefined;
  }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
  });

/** The picture couldn't be handed to the server at all (switched off, unreachable), so another server may take it. */
class Unreachable extends Error {}

type ImageHost = {
  backup: boolean;
  /** Whether it answers and has `m`'s recipe and every file (and each of `loras`), asked at most every 30 seconds per model. */
  available: (m: DrawingModel, loras?: DrawingLora[]) => Promise<boolean>;
  /** Draws with `m` and `loras`; throws Unreachable when the picture couldn't be submitted. Never sends a LoRA it doesn't list. */
  draw: (m: DrawingModel, job: DrawJob, events: DrawEvents, loras: DrawingLora[]) => Promise<string>;
};
/** What a check found: whether the server can draw the model, and (for a model with LoRAs) which LoRA files it has. */
type HostState = { up: boolean; loras?: Set<string> };

/** One sd-server: its key, what it has, and its job API. The backup gets longer for a picture, and its own log lines. */
function imageHost(
  url: string,
  apiKey: string | undefined,
  backup: boolean,
  { fetcher, now, pollMs }: { fetcher: typeof fetch; now: () => number; pollMs: number },
): ImageHost {
  const base = url.replace(/\/+$/, '');
  const headers: Record<string, string> = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  const call = (path: string, init: RequestInit = {}, timeout = REQUEST_TIMEOUT_MS) =>
    fetcher(`${base}${path}`, { ...init, headers: { ...headers, ...(init.body ? { 'Content-Type': 'application/json' } : {}) }, signal: AbortSignal.timeout(timeout) });

  // Per model: a check that finishes after a switch doesn't speak for the new one.
  let known: (HostState & { at: number; model: string }) | undefined;
  let checking: { model: string; run: Promise<HostState> } | undefined;
  // Said once each time it changes, so a wrong key or a missing file shows up in the log without repeating.
  let lastProblem: string | undefined;
  const report = (problem: string | undefined) => {
    if (problem !== lastProblem && problem) console.error(`drawing: the ${backup ? 'backup ' : ''}image server can't draw: ${problem}`);
    lastProblem = problem;
  };
  const down: HostState = { up: false };
  const check = async (m: DrawingModel): Promise<HostState> => {
    try {
      const [recipes, files] = await Promise.all([call('/sdcpp/v1/recipes', {}, CHECK_TIMEOUT_MS), call('/sdcpp/v1/model-files', {}, CHECK_TIMEOUT_MS)]);
      if (recipes.status === 401 || files.status === 401)
        return report(`it refused hearth's key (${backup ? 'HEARTH_DRAWING_FALLBACK_API_KEY' : 'HEARTH_DRAWING_API_KEY'})`), down;
      if (!recipes.ok || !files.ok) return report(`it answered ${recipes.ok ? files.status : recipes.status}`), down;
      const listed = ((await recipes.json()) as { recipes?: { id?: string }[] }).recipes ?? [];
      const present = new Set((((await files.json()) as { files?: { id?: string }[] }).files ?? []).map((f) => f.id));
      if (!listed.some((r) => r.id === m.recipe)) return report(`it has no recipe ${m.recipe}`), down;
      const missing = Object.values(m.models).filter((id) => !present.has(id));
      if (missing.length) return report(`it has no file ${missing.join(', ')}`), down;
      if (!m.loras?.length) return report(undefined), { up: true };
      // The model's LoRAs, as its models/loras holds them: one it lacks only stops pictures that use it.
      const res = await call('/sdapi/v1/loras', {}, CHECK_TIMEOUT_MS);
      const loras = new Set(res.ok ? ((await res.json()) as { path?: string }[]).map((l) => l?.path).filter((p): p is string => typeof p === 'string') : []);
      const lacking = m.loras.filter((l) => !loras.has(l.path));
      report(!res.ok ? `it didn't list its LoRAs (it answered ${res.status})` : lacking.length ? `it has no LoRA ${lacking.map((l) => l.path).join(', ')}` : undefined);
      return { up: true, loras };
    } catch {
      // Switched off or unreachable: the usual state for a laptop, not worth a log line.
      return down;
    }
  };
  /** What the server has for `m`: a recent check's answer, else a new check (one at a time per model). */
  const stateOf = (m: DrawingModel): Promise<HostState> => {
    // An answer without LoRAs (a submit, not a check) doesn't speak for a model that has them.
    if (known && known.model === m.id && now() - known.at < CHECK_EVERY_MS && (known.loras || !m.loras?.length || !known.up)) return Promise.resolve(known);
    if (checking?.model !== m.id) {
      // Kept per model, so an answer for one tier's model never stands in for another's.
      const run: Promise<HostState> = check(m).then((state) => {
        known = { ...state, at: now(), model: m.id };
        if (checking?.run === run) checking = undefined;
        return state;
      });
      checking = { model: m.id, run };
    }
    return checking.run;
  };
  const lacks = (state: HostState, loras: DrawingLora[]) => loras.filter((l) => !state.loras?.has(l.path));
  const cancel = (id: string) => void call(`/sdcpp/v1/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' }).catch(() => undefined);
  const gone = (model: string, unsent = false) => {
    known = { up: false, at: now(), model };
    const message = backup
      ? "The backup computer that draws pictures isn't answering. It may be switched off."
      : "The computer that draws pictures isn't answering. It may be switched off.";
    return unsent ? new Unreachable(message) : new Error(message);
  };

  return {
    backup,
    async available(m, loras = []) {
      const state = await stateOf(m);
      return state.up && !lacks(state, loras).length;
    },
    async draw(m, job, events, loras) {
      // A LoRA goes out only once this server has listed it: a picture naming a file it lacks can wedge sd-server.
      if (loras.length) {
        const state = await stateOf(m);
        if (!state.up) throw gone(m.id, true);
        const missing = lacks(state, loras);
        if (missing.length)
          throw new Error(`The ${backup ? 'backup ' : ''}image server doesn't have the LoRA ${missing.map((l) => l.label).join(', ')}.`);
      }
      const sample = {
        ...(m.steps ? { sample_steps: m.steps } : {}),
        ...(m.cfgScale ? { guidance: { txt_cfg: m.cfgScale } } : {}),
      };
      let submitted: Response;
      try {
        submitted = await call('/sdcpp/v1/img_gen', {
          method: 'POST',
          body: JSON.stringify({
            prompt: job.prompt,
            negative_prompt: '',
            width: job.width,
            height: job.height,
            seed: job.seed,
            batch_count: 1,
            output_format: 'png',
            ...(Object.keys(sample).length ? { sample_params: sample } : {}),
            ...(job.source ? { ref_images: [job.source] } : {}),
            ...(loras.length ? { lora: loras.map((l) => ({ path: l.path, multiplier: l.strength })) } : {}),
            model: { recipe: m.recipe, models: m.models },
          }),
        });
      } catch {
        throw gone(m.id, true);
      }
      if (submitted.status !== 202 && !submitted.ok) {
        const why = (await submitted.json().catch(() => ({}))) as { code?: string; error?: string };
        if (submitted.status === 401) throw new Error("The image server refused hearth's key.");
        if (submitted.status === 429) throw new Error('The image server has too many pictures waiting. Try again in a minute.');
        if (why.code === 'invalid_model_config') throw new Error(`The image server doesn't have the model hearth asks for (${why.error ?? m.recipe}).`);
        throw new Error(`The image server refused the picture (${submitted.status}${why.error ? `: ${why.error}` : ''}).`);
      }
      const { id } = (await submitted.json()) as { id?: string };
      if (!id) throw new Error('The image server gave no job for the picture.');
      // It took the picture, so it's up; what it had in models/loras stays as last checked.
      known = { up: true, at: now(), model: m.id, ...(known?.model === m.id && known.loras ? { loras: known.loras } : {}) };
      const deadline = now() + (backup ? BACKUP_DRAW_TIMEOUT_MS : DRAW_TIMEOUT_MS);
      let said = '';
      let failures = 0;
      for (;;) {
        await sleep(pollMs, events.signal);
        if (events.signal?.aborted) {
          cancel(id);
          throw new Error('Stopped.');
        }
        if (now() > deadline) {
          cancel(id);
          throw new Error('The picture took too long, so it was cancelled.');
        }
        let polled: { status?: string; result?: { images?: { b64_json?: string }[] }; error?: { message?: string } };
        try {
          const res = await call(`/sdcpp/v1/jobs/${encodeURIComponent(id)}`);
          if (res.status === 404 || res.status === 410) throw new Error('The image server lost the picture (it may have restarted). Try again.');
          if (!res.ok) throw new Error(`The image server answered ${res.status}.`);
          polled = (await res.json()) as typeof polled;
          failures = 0;
        } catch (err) {
          if (err instanceof Error && err.message.startsWith('The image server lost')) throw err;
          if (++failures < POLL_FAILURES) continue;
          throw gone(m.id);
        }
        if (polled.status === 'completed') {
          const image = polled.result?.images?.[0]?.b64_json;
          if (!image) throw new Error('The image server sent no picture.');
          return image;
        }
        if (polled.status === 'failed') throw new Error(`The image server couldn't draw it: ${polled.error?.message ?? 'no reason given'}.`);
        if (polled.status === 'cancelled') throw new Error('The picture was cancelled on the image server.');
        const progress = readJobProgress(polled);
        if (progress && JSON.stringify(progress) !== said) {
          said = JSON.stringify(progress);
          events.onProgress?.(progress);
        }
      }
    },
  };
}

/**
 * The image server at `config.url` (and the backup at `config.fallback`, if set), or undefined when there's none.
 * Throws on a malformed catalog or tier default. With `db` an admin's tiers are kept in `settings`; without, in memory.
 */
export function drawingService(
  config: DrawingConfig,
  { fetcher = fetch, now = Date.now, pollMs = POLL_MS, db }: { fetcher?: typeof fetch; now?: () => number; pollMs?: number; db?: DB } = {},
): DrawingService | undefined {
  if (!config.url) return undefined;
  const catalog = drawingCatalog(config);
  const defaults = defaultTiers(config, catalog);
  const store = tierStore(db);
  const byId = (id: string | null | undefined) => (id ? catalog.find((m) => m.id === id) : undefined);
  // Off is a choice for Hi-Res and Changes; Changes only takes a model that changes pictures.
  const mayBeOff = (r: DrawingRole) => r !== 'fast';
  const fits = (r: DrawingRole, id: unknown): id is string => typeof id === 'string' && !!byId(id) && (r !== 'edit' || byId(id)!.edits);
  // An admin's setting over the default, field by field; a stored model no longer in the catalog (or no longer able to
  // change pictures, for Changes) is ignored.
  const tiers = (): Tiers => {
    const stored = store.get();
    const one = (r: DrawingRole): TierSetting => {
      const s = stored[r] ?? {};
      const model = s.model === null && mayBeOff(r) ? null : fits(r, s.model) ? s.model : defaults[r].model;
      return { model, users: isUsers(s.users) ? s.users : defaults[r].users };
    };
    return { fast: one('fast'), hires: one('hires'), edit: one('edit') };
  };
  const modelOf = (r: DrawingRole) => byId(tiers()[r].model);
  const mayUse = (user: SessionUser, r: DrawingRole) => {
    const setting = tiers()[r];
    const model = byId(setting.model);
    return !!model && (r !== 'edit' || model.edits) && (user.role === 'admin' || (setting.users === 'everyone' && !model.review));
  };
  const tiersFor = (user: SessionUser): DrawTier[] =>
    TIERS.filter((t) => mayUse(user, t)).map((t) => {
      const m = modelOf(t)!;
      // The card's boxes: never the file or its strength, which stay between hearth and the image server.
      const loras = m.loras?.map(({ name, label, trigger }) => ({ name, label, ...(trigger ? { trigger } : {}) }));
      return { id: t, model: m.label, ...(m.edits ? { edits: true } : {}), ...(loras?.length ? { loras } : {}) };
    });
  const io = { fetcher, now, pollMs };
  const main = imageHost(config.url, config.apiKey, false, io);
  const backup = config.fallback?.url ? imageHost(config.fallback.url, config.fallback.apiKey ?? config.apiKey, true, io) : undefined;
  // The backup is asked only when the main server can't draw `m`: a laptop that's on costs no extra requests.
  const canDraw = async (m: DrawingModel) => (await main.available(m)) || (backup ? await backup.available(m) : false);

  return {
    // Drawing a new picture is what lets them draw at all; Changes comes on top (a card with only Change it isn't offered).
    allowed: (user) => TIERS.some((t) => mayUse(user, t)),
    tiersFor,
    mayUse,
    editFor: (user) => (mayUse(user, 'edit') ? modelOf('edit')!.label : undefined),
    catalog,
    selfPortrait(tier, names) {
      const self = modelOf(tier)?.loras?.find((l) => l.assistant && names.includes(l.name));
      return self ? (self.trigger ? { trigger: self.trigger } : {}) : undefined;
    },
    tiers,
    setTiers(change, by) {
      const c = change as { [R in DrawingRole]?: { model?: unknown; users?: unknown } } | null;
      if (!c || typeof c !== 'object') return 'Say what to change.';
      const next: StoredTiers = { ...store.get() };
      for (const r of DRAWING_ROLES) {
        const asked = c[r];
        if (asked === undefined) continue;
        if (!asked || typeof asked !== 'object') return `Say what to change for ${ROLE_LABEL[r]}.`;
        const kept: Partial<TierSetting> = { ...next[r] };
        if ('model' in asked) {
          if (asked.model === null && mayBeOff(r)) kept.model = null;
          else if (fits(r, asked.model)) kept.model = asked.model;
          else if (r === 'edit') return 'Changes needs one of the catalog\'s models that can change pictures, or none.';
          else return `${ROLE_LABEL[r]} needs one of the catalog's models${mayBeOff(r) ? ', or none' : ''}.`;
        }
        if ('users' in asked) {
          if (!isUsers(asked.users)) return 'Who may use it: admins or everyone.';
          kept.users = asked.users;
        }
        next[r] = kept;
      }
      store.set({ ...next, by, since: new Date(now()).toISOString() });
      return undefined;
    },
    async available(user) {
      const first = user ? tiersFor(user)[0]?.id : undefined;
      return canDraw(modelOf(first ?? 'fast') ?? catalog[0]!);
    },
    async draw(job, events = {}) {
      // A change goes to the Changes model; a new picture to its tier's.
      const role: DrawingRole = job.source ? 'edit' : (job.tier ?? 'fast');
      const m = modelOf(role);
      if (!m) throw new Error(`${ROLE_LABEL[role]} is switched off.`);
      if (job.source && !m.edits) throw new Error(`${m.label} can't change pictures.`);
      // LoRAs are the tier model's own, for new pictures; their trigger words join the description if it lacks them.
      if (job.source && job.loras?.length) throw new Error('LoRAs are only for new pictures.');
      const loras = (job.loras ?? []).map((name) => {
        const lora = m.loras?.find((l) => l.name === name);
        if (!lora) throw new Error(`${m.label} has no LoRA called ${name}.`);
        return lora;
      });
      const asked = { ...job, prompt: loras.reduce((p, l) => withTrigger(p, l.trigger), job.prompt) };
      // The main server, unless it can't draw this model (with these LoRAs) and the backup can. One that turns out to
      // be switched off when the picture is handed over passes it to the backup; a picture that fails later on the way fails.
      const host = !backup || (await main.available(m, loras)) || !(await backup.available(m, loras)) ? main : backup;
      if (host.backup) events.onBackup?.();
      try {
        return await host.draw(m, asked, events, loras);
      } catch (err) {
        if (!(err instanceof Unreachable) || host.backup || !backup || !(await backup.available(m, loras))) throw err;
        events.onBackup?.();
        return backup.draw(m, asked, events, loras);
      }
    },
  };
}

// ── routes ──

const parseMessageId = (value: unknown) => (Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : undefined);
const KEEPALIVE_MS = 10_000;

/**
 * Sends a run's events to one request as NDJSON, from event `from`, with a keep-alive line every few seconds (not one
 * of the run's events, so it isn't counted), until the run ends or the request closes (`onClose`).
 */
async function listenTo(s: StreamingApi, run: DrawingRun, from: number, onClose: () => void) {
  let writes: Promise<unknown> = Promise.resolve();
  const write = (event: object) => (writes = writes.then(() => s.write(`${JSON.stringify(event)}\n`)).catch(() => undefined));
  // Something every few seconds, so no proxy on the way takes a long load for a dead connection.
  const alive = setInterval(() => void write({ type: 'working' }), KEEPALIVE_MS);
  await new Promise<void>((resolve) => {
    let off = () => undefined as void;
    s.onAbort(() => {
      off();
      onClose();
      resolve();
    });
    off = run.listen(from, write, resolve);
  });
  clearInterval(alive);
  await writes;
}

export function registerDrawingRoutes(api: Hono<Env>, db: DB, service: DrawingService | undefined, eyes?: DrawingEyes, runs: DrawingRuns = drawingRuns()): void {
  if (!service) return;
  const refuse = (c: Context<Env>) =>
    service.allowed(c.get('user')) ? undefined : c.json({ error: 'Drawing pictures is only for admins here.' }, 403);

  // The tiers, for an admin (Settings, "For everyone"): the catalog to pick from, and each tier's model and who
  // may use it. A change applies to everyone at once.
  const tiersView = () => ({
    catalog: service.catalog.map(({ id, label, review, edits }) => ({ id, label, review, edits })),
    tiers: service.tiers(),
  });
  api.get('/drawing/tiers', requireAdmin, (c) => c.json(tiersView()));
  api.put('/drawing/tiers', requireAdmin, async (c) => {
    const problem = service.setTiers(await c.req.json().catch(() => null), c.get('user').username);
    return problem ? c.json({ error: problem }, 400) : c.json(tiersView());
  });

  /**
   * After a picture: what it shows (always), then, if the card asked, a comment written from that (streamed as `comment`
   * events), kept on a stored chat's reply and sent as `seen` (a private chat's page keeps it). A stored chat's look carries on
   * if the page goes away; a private chat's stops with it (`signal`), as there's nowhere left to keep it.
   */
  async function look(p: {
    image: string;
    asked: string;
    seed: number;
    user: SessionUser;
    messageId?: number;
    /** Which of the card's more pictures it is; none for the first. */
    slot?: number;
    /** It's a picture of the assistant (a LoRA of it was used): who it is in it. */
    self?: SelfPortrait;
    wantsComment: boolean;
    send: (event: object) => unknown;
    signal?: AbortSignal;
  }) {
    const { image, asked, seed, user, messageId, slot, self, wantsComment, send, signal } = p;
    // What it shows first: the comment is written from that, as the request alone fooled it.
    let seen = '';
    try {
      seen = (await eyes!.describe(image, asked, self)).trim();
    } catch (err) {
      console.error("drawing: couldn't look at a finished picture:", err instanceof Error ? err.message : err);
    }
    if (signal?.aborted) return;
    let comment = '';
    if (wantsComment) {
      try {
        for await (const piece of eyes!.comment(image, seen, user, signal ?? new AbortController().signal, self)) {
          if (comment.length + piece.length > MAX_COMMENT_CHARS) break;
          comment += piece;
          void send({ type: 'comment', text: piece });
        }
      } catch (err) {
        if (!signal?.aborted) console.error('drawing: the comment on a picture failed:', err instanceof Error ? err.message : err);
      }
      comment = plainSymbols(comment.trim());
    }
    if (messageId && (seen || comment)) saveLook(db, user.id, messageId, seed, { seen, comment }, slot);
    await send({ type: 'seen', ...(seen ? { seen } : {}), ...(comment ? { comment } : {}) });
  }

  // Draws one picture, as NDJSON: start (the seed and size), backup (once, if the backup server takes it), progress
  // (queued, loading, preparing, drawing step n of m, finishing), then done (the PNG, base64) or error. With a messageId the card's outcome and seed are
  // saved on that reply; never the picture. A closed connection (the card's Stop) cancels the job. With `source` (the
  // picture to change, from the page) and `change` (the instruction), it changes that picture with Fast's model instead,
  // which must be one that edits; the picture goes to the image server and nowhere else.
  api.post('/drawing', async (c) => {
    const refused = refuse(c);
    if (refused) return refused;
    const user = c.get('user');
    const body = (await c.req.json().catch(() => null)) as {
      prompt?: unknown;
      shape?: unknown;
      tier?: unknown;
      messageId?: unknown;
      seed?: unknown;
      source?: unknown;
      change?: unknown;
      comment?: unknown;
      loras?: unknown;
      extra?: unknown;
      after?: unknown;
      run?: unknown;
    } | null;
    const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt || prompt.length > MAX_DRAWING_PROMPT_CHARS)
      return c.json({ error: `Describe the picture in 1 to ${MAX_DRAWING_PROMPT_CHARS} characters.` }, 400);
    if (!isShape(body?.shape)) return c.json({ error: 'Choose square, landscape or portrait.' }, 400);
    const shape = body.shape;
    if (body.tier !== undefined && !isTier(body.tier)) return c.json({ error: 'Choose Fast or Hi-Res.' }, 400);
    // A change: the picture (PNG or JPEG, judged by its bytes: sd-server reads no WebP) and the instruction.
    let source: string | undefined;
    let change: string | undefined;
    if (body.source !== undefined) {
      const read = parseImages([body.source]);
      const webp = 'images' in read && Buffer.from(read.images[0]!.slice(0, 24), 'base64').subarray(8, 12).toString('latin1') === 'WEBP';
      if ('error' in read || webp)
        return c.json({ error: 'error' in read && read.error.includes('MB') ? `The picture to change must be under ${MAX_IMAGE_BYTES / 1_000_000} MB.` : 'The picture to change must be a PNG or JPEG image.' }, 400);
      source = read.images[0]!;
      change = typeof body.change === 'string' ? body.change.trim() : '';
      if (!change || change.length > MAX_DRAWING_PROMPT_CHARS) return c.json({ error: `Say what to change in 1 to ${MAX_DRAWING_PROMPT_CHARS} characters.` }, 400);
    }
    // A change goes to the Changes model, checked on its own (it may be admins only, or off); a new picture to Fast unless
    // the card says otherwise, each tier checked on its own (Hi-Res may be admins only). A change is still recorded as
    // Fast's, as it always was: its seed is drawn again by changing the picture again, not by a tier.
    const tier: Tier = source ? 'fast' : (body.tier ?? service.tiersFor(user)[0]?.id ?? 'fast');
    if (source && !service.editFor(user))
      return c.json({ error: service.tiers().edit.model ? 'Changing pictures is only for admins here.' : 'Changing pictures is switched off.' }, 403);
    if (!source && !service.mayUse(user, tier)) return c.json({ error: `${TIER_LABEL[tier]} is only for admins here.` }, 403);
    // The LoRAs ticked on the card: the tier model's own, for a new picture.
    let loras: string[] = [];
    if (body.loras !== undefined) {
      const names = loraNames(body.loras);
      if (!names) return c.json({ error: `Choose up to ${MAX_PICTURE_LORAS} different LoRAs.` }, 400);
      if (source && names.length) return c.json({ error: 'LoRAs are only for new pictures.' }, 400);
      const offeredHere = service.tiersFor(user).find((t) => t.id === tier)?.loras ?? [];
      const unknown = names.find((n) => !offeredHere.some((l) => l.name === n));
      if (unknown) return c.json({ error: `${TIER_LABEL[tier]} has no LoRA called ${unknown}.` }, 400);
      loras = names;
    }
    const messageId = body.messageId === undefined ? undefined : parseMessageId(body.messageId);
    if (body.messageId !== undefined && !messageId) return c.json({ error: 'Not found' }, 404);
    const offered = messageId ? getDrawing(db, user.id, messageId) : undefined;
    if (messageId && !offered) return c.json({ error: 'Not found' }, 404);
    // Which picture of the card: the first (none), another one already drawn (its index, for Redraw), or a new one
    // (Draw another). More pictures are always drawn new from a description, never a change.
    const extra: DrawingSlot | undefined = body.extra === 'new' || isExtraIndex(body.extra) ? body.extra : undefined;
    if (body.extra !== undefined && extra === undefined) return c.json({ error: 'Say which picture: a new one, or one already drawn.' }, 400);
    if (extra !== undefined && source) return c.json({ error: 'Another picture is drawn new, not changed.' }, 400);
    if (offered && typeof extra === 'number' && !offered.extra?.[extra]) return c.json({ error: 'Not found' }, 404);
    if (offered && extra === 'new' && (offered.extra?.length ?? 0) >= MAX_EXTRA_PICTURES)
      return c.json({ error: `A card keeps up to ${MAX_EXTRA_PICTURES} more pictures. Redraw one of them instead.` }, 400);
    // A new more picture's place in a stored chat: the chat's newest message when its card opened, which is this reply
    // or one after it in the same chat. (A Redraw keeps the place recorded; a private or locked chat's page keeps its own.)
    let after: number | undefined;
    if (body.after !== undefined && messageId && extra === 'new') {
      if (!isMessageId(body.after) || body.after < messageId || !sameChat(db, user.id, messageId, body.after))
        return c.json({ error: 'That picture has no place in this chat.' }, 400);
      after = body.after;
    }
    // The card sends the seed in its box (random, or one the user typed); without one, a random seed.
    if (body.seed !== undefined && !isSeed(body.seed)) return c.json({ error: `A seed is a whole number from 0 to ${MAX_SEED}.` }, 400);
    const seed = body.seed ?? randomSeed();
    // A page that can pick the picture up again names its run: the picture then outlives the request (drawing-runs.ts).
    if (body.run !== undefined && !isRunId(body.run)) return c.json({ error: 'That run id is malformed.' }, 400);
    const kept = body.run !== undefined ? runs.start(user.id, body.run) : undefined;
    if (body.run !== undefined && !kept) return c.json({ error: 'That run id is in use.' }, 409);
    const run = kept ?? drawingRun('');
    const [width, height] = SHAPES[shape];
    // What's recorded: the offer's edit and change carry on, so the card still offers both after drawing it new.
    const keptOffer = offered?.edit ? { edit: offered.edit, change: change ?? offered.change ?? prompt } : {};
    const stop = run.stop;
    const send = (event: object) => run.push(event);
    // A kept run's start also says what's being drawn: a page that comes back to it (after a reload, say) knows only the
    // run's id, and keeps nothing of the chat to fill in the rest.
    send({ type: 'start', seed, width, height, ...(kept ? { prompt, shape, tier, comment: body.comment === true } : {}) });
    // The drawing runs apart from the request: the request only listens. Without a kept run, the request closing is
    // Stop, as it always was; with one, only POST /drawing/stop is.
    void (async () => {
      try {
        const used = loras.length ? { loras } : {};
        const image = await service.draw(
          { prompt: change ?? prompt, width, height, seed, tier, ...(source ? { source } : {}), ...used },
          { onProgress: (p) => void send({ type: 'progress', ...p }), onBackup: () => void send({ type: 'backup' }), signal: stop.signal },
        );
        // The first picture keeps the offer's own fields (an edit and its change); more pictures are plain drawings.
        const picture: Drawing = {
          prompt,
          shape,
          state: 'drawn',
          seed,
          tier,
          ...used,
          ...(extra === undefined ? { ...keptOffer, ...(source ? { edited: true } : {}) } : {}),
          ...(after !== undefined ? { after } : {}),
        };
        // Its index among the card's more pictures: the one the server gave it, or (a private chat, nothing recorded) the one asked for.
        const slot = messageId ? recordPicture(db, user.id, messageId, extra, picture) : typeof extra === 'number' ? extra : undefined;
        send({ type: 'done', image, seed, width, height, tier, ...used, ...(source ? { edited: true } : {}), ...(slot !== undefined ? { extra: slot } : {}) });
        // A stored chat's look is kept even if the page goes away; a private chat's goes only to the page, so it stops with it.
        // A new more picture that couldn't be recorded (the card filled up meanwhile) has nowhere to keep it.
        const keepLookOn = extra === undefined || slot !== undefined ? messageId : undefined;
        if (eyes)
          await look({
            image,
            asked: change ?? prompt,
            seed,
            user,
            messageId: keepLookOn,
            slot,
            ...(loras.length && !source ? { self: service.selfPortrait(tier, loras) } : {}),
            wantsComment: body.comment === true,
            send,
            ...(messageId ? {} : { signal: stop.signal }),
          });
      } catch (err) {
        send({ type: 'error', error: err instanceof Error ? err.message : "Couldn't draw that." });
      } finally {
        // Only a kept run's stream says it's over: a page that can pick it up again needs to know a cut stream from the end.
        if (kept) send({ type: 'end' });
        run.end();
      }
    })();
    c.header('Content-Type', 'application/x-ndjson; charset=utf-8');
    c.header('Cache-Control', 'no-cache');
    return stream(c, (s) => listenTo(s, run, 0, () => !kept && stop.abort()));
  });

  // A kept run picked up again (the page lost its connection): its events from `from` on, the ones the page already
  // has left out. 404 once it's gone (5 minutes after it ended, or a restart).
  api.post('/drawing/resume', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { run?: unknown; from?: unknown } | null;
    const run = isRunId(body?.run) ? runs.get(c.get('user').id, body.run) : undefined;
    if (!run) return c.json({ error: 'That picture is gone.' }, 404);
    const from = Number.isSafeInteger(body?.from) && (body!.from as number) >= 0 ? (body!.from as number) : 0;
    c.header('Content-Type', 'application/x-ndjson; charset=utf-8');
    c.header('Cache-Control', 'no-cache');
    return stream(c, (s) => listenTo(s, run, from, () => undefined));
  });

  // Stop on a kept run: cancels the job (closing the request no longer does).
  api.post('/drawing/stop', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { run?: unknown } | null;
    const run = isRunId(body?.run) ? runs.get(c.get('user').id, body.run) : undefined;
    if (!run) return c.json({ error: 'Not found' }, 404);
    run.stop.abort();
    return c.json({ ok: true });
  });

  // "No thanks" on a card: the model reads that they chose not to draw it.
  api.post('/drawing/decline', async (c) => {
    const refused = refuse(c);
    if (refused) return refused;
    const user = c.get('user');
    const body = (await c.req.json().catch(() => null)) as { messageId?: unknown } | null;
    const messageId = parseMessageId(body?.messageId);
    const drawing = messageId ? getDrawing(db, user.id, messageId) : undefined;
    if (!messageId || !drawing) return c.json({ error: 'Not found' }, 404);
    // A picture already drawn stays drawn.
    if (drawing.state === 'offered') setDrawing(db, user.id, messageId, { ...drawing, state: 'declined' });
    return c.json({ ok: true });
  });
}
