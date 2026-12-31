// Drawing pictures (server/drawing.ts, client/src/DrawingCard.tsx): what server and page share.

/** Each shape's size in pixels: about a megapixel, which the measured model draws in ~30 s on an 8 GB laptop GPU. */
export const SHAPES = { square: [1024, 1024], landscape: [1024, 768], portrait: [768, 1024] } as const;
export type Shape = keyof typeof SHAPES;
export const SHAPE_LABEL: Record<Shape, string> = { square: 'Square', landscape: 'Wide', portrait: 'Tall' };
export const isShape = (value: unknown): value is Shape => typeof value === 'string' && Object.hasOwn(SHAPES, value);

export const MAX_DRAWING_PROMPT_CHARS = 2000;

/** A picture's seed: a whole number from 0 to this. The same seed, text, size and model draw the same picture. */
export const MAX_SEED = 2 ** 31 - 1;
export const isSeed = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= MAX_SEED;
export const randomSeed = () => Math.floor(Math.random() * (MAX_SEED + 1));
/** The seed every new card starts with, so a later card with a small change to the description keeps the composition. */
export const DEFAULT_SEED = 42;

/** The two choices on a card (server/drawing.ts): an admin sets each one's model, and who may use it, in Settings. */
export const TIERS = ['fast', 'hires'] as const;
export type Tier = (typeof TIERS)[number];
export const TIER_LABEL: Record<Tier, string> = { fast: 'Fast', hires: 'Hi-Res' };
export const isTier = (value: unknown): value is Tier => value === 'fast' || value === 'hires';
/**
 * A LoRA a catalog model can draw with (server/drawing.ts, the catalog's `loras`), as the card shows it: a box to tick per
 * picture. `name` is what the card sends and the drawing records; `label` is the box's text; `trigger`, the words the LoRA
 * was trained on, which ticking the box adds to the description (`withTrigger`).
 */
export type DrawLora = { name: string; label: string; trigger?: string };
/** A LoRA's name in the catalog, as it's sent and recorded: a word like watercolor or ink-v2. */
export const isLoraName = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(value);
/** The most LoRAs one picture may use. */
export const MAX_PICTURE_LORAS = 4;

/** A tier this user may draw with, its model's name, whether that model can change a picture (`edits`), and its LoRAs. */
export type DrawTier = { id: Tier; model: string; edits?: boolean; loras?: DrawLora[] };

/**
 * The description with a LoRA's trigger words at its start, unless it already has them anywhere (in any case): what the
 * card shows when its box is ticked, and what the server makes sure of before sending the picture.
 */
export function withTrigger(prompt: string, trigger: string | undefined): string {
  const t = trigger?.trim();
  if (!t || prompt.toLowerCase().includes(t.toLowerCase())) return prompt;
  return prompt.trim() ? `${t}, ${prompt.trimStart()}` : t;
}

/** The description without the trigger words `withTrigger` put at its start (unticking the box); words anywhere else stay. */
export function withoutTrigger(prompt: string, trigger: string | undefined): string {
  const t = trigger?.trim();
  if (!t) return prompt;
  const start = prompt.trimStart();
  if (start.toLowerCase() === t.toLowerCase()) return '';
  const lead = `${t}, `;
  return start.toLowerCase().startsWith(lead.toLowerCase()) ? start.slice(lead.length) : prompt;
}

/**
 * What an admin sets in Settings (server/drawing.ts): the card's two tiers, and the model that changes a picture (the
 * card's Change it, from a photo or a picture drawn here), each with who may use it. Changes default to Fast's model
 * for Fast's users, which is how they worked before they had their own setting.
 */
export const DRAWING_ROLES = ['fast', 'hires', 'edit'] as const;
export type DrawingRole = (typeof DRAWING_ROLES)[number];
export const ROLE_LABEL: Record<DrawingRole, string> = { ...TIER_LABEL, edit: 'Changes' };

/**
 * What an offer asks to change instead of drawing something new: the photo the user sent last ("photo"), or the last
 * picture drawn in this chat ("picture"). The page sends that picture with the card's Change it, from what it holds:
 * pictures are never stored, so after a reload there's only drawing it new.
 */
export const EDIT_SOURCES = ['photo', 'picture'] as const;
export type EditSource = (typeof EDIT_SOURCES)[number];
export const isEditSource = (value: unknown): value is EditSource => value === 'photo' || value === 'picture';

export type DrawingState = 'offered' | 'drawn' | 'declined';
/**
 * What a reply offered to draw (`messages.drawing`), and what became of it; once drawn, `seed` and `tier`, to draw it
 * again the same (a seed only repeats a picture on the same model), and `loras`, the LoRAs it was drawn with. An offer
 * to change a picture also has `edit` (which picture) and `change` (the instruction for the editor; `prompt` is still the
 * whole picture, to draw it new instead), and `edited` once the picture was changed rather than drawn new.
 */
export type Drawing = {
  prompt: string;
  shape: Shape;
  state: DrawingState;
  seed?: number;
  tier?: Tier;
  /** The catalog names of the LoRAs the picture was drawn with, so Draw it again ticks the same boxes. */
  loras?: string[];
  edit?: EditSource;
  change?: string;
  edited?: boolean;
  /** What the model saw in the picture once it was drawn (text only: the picture is never kept), for later turns. */
  seen?: string;
  /** What it told them about the picture, when the card asked it to comment. */
  comment?: string;
  /**
   * More pictures drawn from this card (its Draw another), in order, each recorded as a drawing of its own: always
   * `drawn`, with its own description, shape, tier, LoRAs and seed, and what the model saw and said. Never nested.
   */
  extra?: Drawing[];
  /**
   * A more picture opened by Draw another: where in the chat it belongs, the chat's newest message when its card was
   * opened (the owner's call, 2026-12-30: a new card opens at the end of the chat and stays at that point). `after` is
   * that message's id (stored and locked chats), `afterAt` its time as the page has it (a private chat, whose messages
   * have no ids the server knows). Its card shows after that message, and the model reads about it as a note on the
   * next message of theirs (`laterPictures`, server/drawing.ts). More pictures from before v0.20.1 have neither: they sit
   * under their reply and read inside it.
   */
  after?: number;
  afterAt?: string;
};

/** A message id a more picture can follow: a positive whole number. */
export const isMessageId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
/** A message's time as the server and the page keep it (SQLite, UTC): "2026-12-30 21:15:03". */
export const isMessageTime = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value);
/** Whether a more picture has a place of its own in the chat (opened at its end), rather than under its reply. */
export const isPlaced = (d: Drawing): boolean => d.after !== undefined || d.afterAt !== undefined;

/**
 * How many more pictures one reply's card may keep (Draw another), past the first: a ceiling against a runaway record,
 * not a limit anyone should meet (owner's call, 2026-12-30: six was hit in an evening's use). The model reads only the
 * latest few of them (EXTRA_PICTURES_READ in server/drawing.ts), so the count doesn't grow the prompt.
 */
export const MAX_EXTRA_PICTURES = 100;
/** Which picture of a card a drawing is for: the first (none), another one already recorded (its index), or a new one. */
export type DrawingSlot = number | 'new';
export const isExtraIndex = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) < MAX_EXTRA_PICTURES;

/** How long what the model saw in a picture, and what it said about it, may be. */
export const MAX_SEEN_CHARS = 1200;
export const MAX_COMMENT_CHARS = 600;
