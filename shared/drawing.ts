// Drawing pictures (server/drawing.ts, client/src/DrawingCard.tsx): what server and page share.

/** Each shape's size in pixels: about a megapixel, which the measured model draws in ~30 s on an 8 GB laptop GPU. */
export const SHAPES = { square: [1024, 1024], landscape: [1024, 768], portrait: [768, 1024] } as const;
export type Shape = keyof typeof SHAPES;
export const SHAPE_LABEL: Record<Shape, string> = { square: 'Square', landscape: 'Wide', portrait: 'Tall' };
export const isShape = (value: unknown): value is Shape => typeof value === 'string' && Object.hasOwn(SHAPES, value);

export const MAX_DRAWING_PROMPT_CHARS = 2000;

export type DrawingState = 'offered' | 'drawn' | 'declined';
/** What a reply offered to draw (`messages.drawing`), and what became of it; `seed` once drawn, to draw it again the same. */
export type Drawing = { prompt: string; shape: Shape; state: DrawingState; seed?: number };
