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
/** A tier this user may draw with, its model's name, and whether that model can change a picture (`edits`). */
export type DrawTier = { id: Tier; model: string; edits?: boolean };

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
 * again the same (a seed only repeats a picture on the same model). An offer to change a picture also has `edit` (which
 * picture) and `change` (the instruction for the editor; `prompt` is still the whole picture, to draw it new instead),
 * and `edited` once the picture was changed rather than drawn new.
 */
export type Drawing = {
  prompt: string;
  shape: Shape;
  state: DrawingState;
  seed?: number;
  tier?: Tier;
  edit?: EditSource;
  change?: string;
  edited?: boolean;
  /** What the model saw in the picture once it was drawn (text only: the picture is never kept), for later turns. */
  seen?: string;
  /** What it told them about the picture, when the card asked it to comment. */
  comment?: string;
};

/** How long what the model saw in a picture, and what it said about it, may be. */
export const MAX_SEEN_CHARS = 1200;
export const MAX_COMMENT_CHARS = 600;
