// The card under a reply that offered to draw a picture (README "Drawing pictures"): the model's description,
// which the user can edit, and Draw. Nothing is drawn until they press it. The picture comes back to this page
// only: it's never stored, so a reload leaves the card saying it was drawn, with Draw it again (the same seed
// and description make the same picture) and nothing else. Fast or Hi-Res: the tiers this user may use (an admin
// sets each one's model, and who may use it); the toggle shows only when there's a choice, and the last one picked
// is remembered in this browser. An offer to change a picture (a photo they sent, or one drawn here) offers both:
// Change it, with the Changes model (an admin's setting, `drawEdit`) and the picture this page still holds (`source`),
// or Draw a new one from the description, with either tier; without the picture (a reload) there's only drawing it new.
// Redraw draws the picture again with a new seed, in its place; Draw another opens a card of its own below, filled in
// from it (the description open to edit), whose picture is kept beside the first (`DrawingCards`, up to
// MAX_EXTRA_PICTURES more per reply, each recorded on the reply as one of its drawing's `extra`).
// LoRAs: a box for each one the chosen tier's model has (the catalog's, set in the chart). Ticking one adds its trigger
// words to the description, so the box shows exactly what's sent; the picture records which were used, and Draw it again
// uses them again.
import { createContext, useContext, useRef, useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import {
  DEFAULT_SEED,
  isSeed,
  MAX_EXTRA_PICTURES,
  MAX_DRAWING_PROMPT_CHARS,
  MAX_SEED,
  randomSeed,
  SHAPE_LABEL,
  SHAPES,
  TIER_LABEL,
  withoutTrigger,
  withTrigger,
  type Drawing,
  type DrawingSlot,
  type DrawLora,
  type DrawTier,
  type Shape,
  type Tier,
} from '../../shared/drawing.ts';
import { api, ApiError, type DrawEvent, type DrawProgress } from './api.ts';
import { pictureToChange, shapeOf } from './images.ts';

// Pictures drawn on this page, by reply: kept while it's open, so leaving a chat and coming back still shows them.
// A private chat's replies have their own (negative) ids here, so they're kept the same way, until a reload; a locked
// chat's are numbered within that chat, so their keys say which (`locked:<chat>:<id>`) to stay apart from stored ones.
// With its seed and tier, so a card rebuilt from a record that never heard of the picture (a private chat stores none)
// still knows it was drawn, and with what; how long it took, for the caption; and whether it was a change.
const drawn = new Map<
  PictureKey,
  { url: string; type: string; at?: number; seed?: number; tier?: Tier; loras?: string[]; took?: number; backup?: boolean; edited?: boolean; comment?: string }
>();
// Pictures folded away on this page (the ▸ on their bar), by reply, so a folded one stays folded when you come back.
const folded = new Set<PictureKey>();

// The chat watches the pictures on this page (useSyncExternalStore): a card offering to change "the last picture"
// finds it among them, and loses it when it's removed or drawn again.
let picturesSeen = 0;
const watchers = new Set<() => void>();
const picturesChanged = () => {
  picturesSeen++;
  watchers.forEach((w) => w());
};
export const watchPictures = (watcher: () => void) => {
  watchers.add(watcher);
  return () => void watchers.delete(watcher);
};
export const picturesVersion = () => picturesSeen;
/** The picture drawn on this page for a reply, while it's still here: the latest of its card's pictures (`<key>:<card>` for the more ones). */
export const pictureOf = (key: PictureKey): string | undefined => {
  let latest: { url: string; at?: number } | undefined;
  for (const [k, v] of drawn) if ((k === key || String(k).startsWith(`${key}:`)) && (!latest || (v.at ?? 0) > (latest.at ?? 0))) latest = v;
  return latest?.url;
};

/**
 * Pictures being drawn, by card: only the run's id and when it started. A card that leaves the page (the chat left, or a
 * locked chat locking) lets go of its picture without stopping it, and the card that comes back in its place picks it
 * up from the server (which keeps it 5 minutes after it's done, server/drawing-runs.ts; the run's first line says what
 * it draws). Kept in the tab's session storage too, so ↻ or iOS reloading the page doesn't lose it (owner's report,
 * 2026-12-31); nothing of the chat goes there, and the card's place is hashed.
 */
type Running = { run: string; startedAt: number };
/** Past this a picture can't still be on the server (its longest deadline, then the 5 minutes it's kept). */
const RUNNING_FOR_MS = 20 * 60_000;
/** How long the server keeps a finished picture: a picture started more recently than this should still be there. */
const KEPT_MS = 5 * 60_000;
const RUNNING_STORE = 'hearth.drawing.running';
const running = new Map<string, Running>(
  (() => {
    try {
      const stored = JSON.parse(sessionStorage.getItem(RUNNING_STORE) ?? '{}') as Record<string, Running>;
      return Object.entries(stored).filter(
        ([k, r]) => /^[0-9a-f]{8}$/.test(k) && /^[0-9a-f]{32}$/.test(r?.run ?? '') && typeof r.startedAt === 'number' && Date.now() - r.startedAt < RUNNING_FOR_MS,
      );
    } catch {
      return [];
    }
  })(),
);
const saveRunning = () => {
  try {
    if (running.size) sessionStorage.setItem(RUNNING_STORE, JSON.stringify(Object.fromEntries(running)));
    else sessionStorage.removeItem(RUNNING_STORE);
  } catch {
    // storage blocked: kept in memory only
  }
};
const keepRunning = (key: string, r: Running) => (running.set(key, r), saveRunning());
const dropRunning = (key: string) => (running.delete(key), saveRunning());
/** FNV-1a: the store holds no chat's or reply's id in plain (not a secret, just not lying there readable). */
const hashed = (text: string) => {
  let h = 0x811c9dc5;
  for (const ch of text) h = Math.imul(h ^ ch.codePointAt(0)!, 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
};
/**
 * A card's place in `running`: its reply and which picture of it. None for a Draw another card not yet drawn, nor in a
 * private chat (negative ids, numbered per chat, so a new one could match an old one's; its page stays while it's locked).
 */
const runningKey = (pictureKey: PictureKey | undefined, slot: DrawingSlot | undefined) =>
  pictureKey === undefined || slot === 'new' || (typeof pictureKey === 'number' && pictureKey < 0) ? undefined : hashed(`${String(pictureKey)}#${slot ?? 'first'}`);

/** Tries in a row, with nothing new arriving, before a dropped picture is given up on. */
const MAX_RESUME_FAILS = 8;
/** No line at all for this long (the server sends one every 10 s) means the connection is gone. */
const STALLED_MS = 25_000;

/** A picture's run id: 32 hex characters, from the page (crypto.randomUUID needs HTTPS; this doesn't). */
const newRunId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');

/**
 * Watches a picture's stream for a connection that died without saying so: nothing heard for STALLED_MS while the page
 * shows, or the page shown again after being hidden (a phone's screen locked), each ends this try so the card picks the
 * picture up again at once.
 */
function watchStream(attempt: AbortController) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wasHidden = document.hidden;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => (document.hidden ? arm() : attempt.abort()), STALLED_MS);
  };
  const onVisibility = () => {
    if (document.hidden) wasHidden = true;
    else if (wasHidden) attempt.abort();
  };
  document.addEventListener('visibilitychange', onVisibility);
  arm();
  return {
    heard: arm,
    stop() {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    },
  };
}

/** Waits to try again: until the page shows, then a moment longer each time (none the first). */
async function backAgain(fails: number, stop: AbortSignal) {
  if (document.hidden)
    await new Promise<void>((resolve) => {
      const done = () => {
        if (document.hidden && !stop.aborted) return;
        document.removeEventListener('visibilitychange', done);
        stop.removeEventListener('abort', done);
        resolve();
      };
      document.addEventListener('visibilitychange', done);
      stop.addEventListener('abort', done);
    });
  const ms = fails <= 1 ? 0 : Math.min(500 * 2 ** (fails - 2), 8000);
  if (ms && !stop.aborted) await new Promise((resolve) => setTimeout(resolve, ms));
}

/** A reply's place in the page's picture memory: its id, or for a locked chat `locked:<chat>:<id>`. */
export type PictureKey = number | string;

/** Change it (Fast's model, from the picture) or draw a new one (from the description). */
type How = 'change' | 'new';

/** The picture as a URL the page can show and download: sd-server sends PNG (JPEG understood too). */
function pictureUrl(base64: string): { url: string; type: string } {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const type = bytes[0] === 0xff && bytes[1] === 0xd8 ? 'image/jpeg' : 'image/png';
  return { url: URL.createObjectURL(new Blob([bytes], { type })), type };
}

const TIER_KEY = 'hearth.drawTier';
// Whether the assistant comments on each finished picture (the card's box), remembered in this browser.
const COMMENT_KEY = 'hearth.drawComment';
const loadCommentOn = () => {
  try {
    return localStorage.getItem(COMMENT_KEY) === '1';
  } catch {
    return false;
  }
};

/** The tier to use: `wanted` if this user may, else the one they picked last, else their first. */
function tierFor(tiers: DrawTier[], wanted?: Tier): Tier | undefined {
  const mine = (t: string | null | undefined) => tiers.find((x) => x.id === t)?.id;
  let last: string | null = null;
  try {
    last = localStorage.getItem(TIER_KEY);
  } catch {
    // storage blocked: no memory of the last pick
  }
  return mine(wanted) ?? mine(last) ?? tiers[0]?.id;
}

/** The seed box's text as a seed, or undefined while it isn't one. */
function seedOf(text: string): number | undefined {
  const t = text.trim();
  return /^\d{1,10}$/.test(t) && isSeed(Number(t)) ? Number(t) : undefined;
}

/**
 * The caption's first sentence: how long the picture took and its seed. Timed from Draw to the picture, waiting and
 * loading included, as "Answered in" under the reply times only the reply (and Draw another times each picture anew).
 */
function aboutPicture(took: number | undefined, seed: number | undefined, backup?: boolean, edited?: boolean, loras: string[] = []): string {
  const what = loras.length ? ` with ${loras.join(' and ')}` : '';
  const time = took !== undefined ? `${edited ? 'Changed' : 'Drawn'} in ${(took / 1000).toFixed(1)} seconds${what}${backup ? ' on the backup server' : ''}` : '';
  if (time) return seed !== undefined ? `${time}, seed ${seed}. ` : `${time}. `;
  return seed !== undefined ? `Seed ${seed}. ` : '';
}

/** The seed for the next picture: 42 to start with, anyone may type their own (the same seed, text, shape and model draw the same picture). */
function SeedBox({ value, onChange, disabled }: { value: string; onChange: (v: string) => void; disabled: boolean }) {
  const bad = seedOf(value) === undefined;
  return (
    <div className="drawing-seed">
      <label>
        Seed{' '}
        <input
          type="text"
          inputMode="numeric"
          value={value}
          maxLength={10}
          disabled={disabled}
          aria-invalid={bad}
          aria-describedby={bad ? 'drawing-seed-hint' : undefined}
          onChange={(e) => onChange(e.target.value)}
        />
      </label>
      <button type="button" className="link" aria-label="A new random seed" title="A new random seed" disabled={disabled} onClick={() => onChange(String(randomSeed()))}>
        🎲
      </button>
      {bad && (
        <span id="drawing-seed-hint" className="small muted">
          A whole number from 0 to {MAX_SEED}.
        </span>
      )}
    </div>
  );
}

/** Where a picture has got to, in words. */
function progressText(p: DrawProgress | null): string {
  if (!p) return 'Starting…';
  switch (p.stage) {
    case 'queued':
      return p.position ? `Waiting: ${p.position} ${p.position === 1 ? 'picture' : 'pictures'} ahead…` : 'Waiting for another picture to finish…';
    case 'loading':
      return 'Loading the model…';
    case 'preparing':
      return 'Getting ready…';
    case 'drawing':
      return `Drawing: step ${p.step} of ${p.steps}`;
    case 'finishing':
      return 'Finishing…';
  }
}

/** hearth-2026-11-28-2130.png: when it was drawn, here. */
function fileName(type: string): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `hearth-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.${type === 'image/jpeg' ? 'jpg' : 'png'}`;
}

type Props = {
  /** The saved reply the card belongs to; its outcome and seed are recorded there. None in a private chat. */
  messageId?: number;
  /** Where this page keeps the picture while it's open: the reply's id, saved or not (a locked chat's, with its chat). */
  pictureKey?: PictureKey;
  drawing: Drawing;
  /** The tiers this user may draw with (Fast, Hi-Res), each with its model's name; none: they can't draw here. */
  drawTiers: DrawTier[];
  /** The model that changes pictures (an admin's Changes setting), if this user may change them: its name. */
  drawEdit?: string;
  /** What became of the card, for the message it belongs to; for one of its more pictures, with its index (or 'new' when nothing gave one). */
  onChange?: (drawing: Drawing, slot?: DrawingSlot) => void;
  /** Which picture of the reply's card this is: the first (none), a more one already recorded (its index), or a new one. */
  slot?: DrawingSlot;
  /** The seed a new card starts with (Draw another passes the next one, so it isn't the same picture again). */
  seedStart?: number;
  /** Draw another: a new card below, from this picture's description and settings and the next seed. */
  onDrawAnother?: (template: Drawing, seed: number) => void;
  /** The reply already keeps the most pictures it can (MAX_EXTRA_PICTURES more): Draw another gives way to a note saying so. */
  anotherFull?: boolean;
  /** A new card's Cancel, before it has drawn anything. */
  onCancel?: () => void;
  /** For an offer to change a picture: that picture, while this page still has it (a photo's data: URL or a drawn one's blob: URL). */
  source?: string;
  /** What the assistant is called, for its comment on a picture. */
  assistant?: string;
};

export function DrawingCard({ messageId, pictureKey, drawing, drawTiers, drawEdit, onChange, source, assistant = 'hearth', slot, seedStart, onDrawAnother, anotherFull, onCancel }: Props) {
  const canDraw = drawTiers.length > 0;
  const kept = pictureKey !== undefined ? drawn.get(pictureKey) : undefined;
  // Change it needs an offer to change, the picture on this page, and a Changes model this user may use.
  const canChange = !!drawing.edit && !!source && !!drawEdit;
  const [picked, setPicked] = useState<How | null>(null);
  const how: How = picked ?? (canChange ? 'change' : 'new');
  const [change, setChange] = useState(drawing.change ?? drawing.prompt);
  // Whether the picture on show (or the last one drawn) was a change, for its caption and Draw it again.
  const [editedLast, setEditedLast] = useState(kept?.edited ?? drawing.edited ?? false);
  const [prompt, setPrompt] = useState(drawing.prompt);
  const [shape, setShape] = useState<Shape>(drawing.shape);
  // An offer to change starts in the picture's own shape (the model can't see it); a shape picked on the card stays.
  const [shapePicked, setShapePicked] = useState(false);
  const [state, setState] = useState(kept ? 'drawn' : drawing.state);
  const [seed, setSeed] = useState(drawing.seed ?? kept?.seed);
  // How long the picture on show took to draw (ms); known only for pictures drawn on this page.
  const [took, setTook] = useState(kept?.took);
  // Whether the slower backup server drew the picture on show (the main one was off).
  const [byBackup, setByBackup] = useState(kept?.backup);
  // The next picture's seed, in its box: every card starts at DEFAULT_SEED (42), so the card for "the same, but with
  // a red door" keeps the first one's composition; re-rolled after each picture, so Draw another draws something new.
  const [nextSeed, setNextSeed] = useState(() => String(seedStart ?? DEFAULT_SEED));
  const [tier, setTier] = useState<Tier | undefined>(() => tierFor(drawTiers, drawing.tier));
  // What drew the last picture: Draw it again uses it, as a seed only repeats a picture on the same model.
  const [drawnTier, setDrawnTier] = useState<Tier | undefined>(drawing.tier ?? kept?.tier);
  // The LoRAs ticked for the next picture (a picture drawn earlier keeps its own, as its description has their trigger
  // words), and the ones the last picture used (Draw it again uses those).
  const [ticked, setTicked] = useState<string[]>(() => kept?.loras ?? drawing.loras ?? []);
  const [drawnLoras, setDrawnLoras] = useState<string[]>(kept?.loras ?? drawing.loras ?? []);
  const [picture, setPicture] = useState(kept ?? null);
  const [hidden, setHidden] = useState(() => pictureKey !== undefined && folded.has(pictureKey));
  // Removed with the × on its bar: gone from the page, and the card says so (the same seed draws it again).
  const [removed, setRemoved] = useState(false);
  // A new card from Draw another opens with its description ready to change.
  const [editing, setEditing] = useState(slot === 'new');
  // `backup`: the slower backup server took it (the main one is off), for Hi-Res or not, which decides how long it'll be.
  const [working, setWorking] = useState<{ since: number; progress: DrawProgress | null; stop: AbortController; backup?: { hires: boolean } } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);
  // The assistant's comment on the picture on show (the box below), as it arrives; kept with the picture and the record.
  const [commentOn, setCommentOn] = useState(loadCommentOn);
  const [comment, setComment] = useState<string | null>(kept?.comment ?? drawing.comment ?? null);
  const [commenting, setCommenting] = useState(false);
  // Each Draw is a turn: a comment still arriving for an earlier picture mustn't land on a newer one.
  const turns = useRef(0);

  useEffect(() => {
    if (!working) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [working]);
  // Leaving the page lets go of a picture being drawn (it isn't stopped: `running`), so nothing of this card, a locked
  // chat's included, acts after it's gone; coming back picks it up. One per mount (React's dev mode mounts twice).
  const leaving = useRef(new AbortController());
  const key = runningKey(pictureKey, slot);
  useEffect(() => {
    const left = new AbortController();
    leaving.current = left;
    const was = key !== undefined ? running.get(key) : undefined;
    if (was && Date.now() - was.startedAt < RUNNING_FOR_MS) void draw(undefined, 'new', was);
    else if (key !== undefined && was) dropRunning(key);
    return () => left.abort();
    // Once per mount: the card's key never changes while it's on the page.
  }, []);

  useEffect(() => {
    if (!drawing.edit || !source || shapePicked) return;
    let live = true;
    const image = new Image();
    image.onload = () => live && image.naturalWidth > 0 && setShape(shapeOf(image.naturalWidth, image.naturalHeight));
    image.src = source;
    return () => {
      live = false;
    };
  }, [drawing.edit, source, shapePicked]);

  /** A tier's LoRAs (its model's, from the catalog). */
  const lorasOf = (t: Tier | undefined): DrawLora[] => drawTiers.find((x) => x.id === t)?.loras ?? [];
  /** Of `names`, the ones the tier's model has. */
  const onTier = (names: string[], t: Tier | undefined) => names.filter((n) => lorasOf(t).some((l) => l.name === n));
  /** The labels to say a picture was drawn with. */
  const labelsOf = (names: string[], t: Tier | undefined) => names.map((n) => lorasOf(t).find((l) => l.name === n)?.label ?? n);

  /** Ticks or unticks a LoRA, adding its trigger words to the description or taking them off. */
  function tick(lora: DrawLora, on: boolean) {
    setTicked((now) => (on ? [...now.filter((n) => n !== lora.name), lora.name] : now.filter((n) => n !== lora.name)));
    setPrompt((p) => (on ? withTrigger(p, lora.trigger) : withoutTrigger(p, lora.trigger)));
  }

  /** The offer's own fields, kept on whatever becomes of the card. */
  const offer = drawing.edit ? { edit: drawing.edit, change: change.trim() || drawing.prompt } : {};

  /**
   * Draws it, or changes the picture (`mode`); `again` is a seed to make the same picture as before. `resume`: a picture
   * this card's place was drawing when it left the page, picked up again from the server.
   */
  async function draw(again?: number, mode: How = how, resume?: Running) {
    setError(null);
    setEditing(false);
    setNow(Date.now());
    const stop = new AbortController();
    const away = leaving.current.signal;
    const startedAt = resume?.startedAt ?? Date.now();
    const started = performance.now() - (Date.now() - startedAt);
    const turn = ++turns.current;
    const current = () => turns.current === turn;
    // Picked up again, what it draws comes in the run's first line (below); until then, the card's own.
    let asked = resume ? false : commentOn;
    let backup = false;
    let record: Drawing | undefined;
    let placed: DrawingSlot | undefined = slot;
    setCommenting(false);
    setWorking({ since: startedAt, progress: null, stop });
    const run = resume?.run ?? newRunId();
    try {
      // A change goes to the Changes model (an admin's setting): the server takes no tier with it. Recorded as Fast's.
      let use = mode === 'change' ? 'fast' : again !== undefined ? tierFor(drawTiers, drawnTier) : tierFor(drawTiers, tier);
      let picture: string | undefined;
      if (mode === 'change' && !resume) {
        if (!source) throw new Error('gone');
        picture = await pictureToChange(source).catch(() => {
          throw new Error('gone');
        });
      }
      // The LoRAs: the ones ticked, or for the same picture again the ones it used, as far as the tier still has them.
      const loras = mode === 'new' ? onTier(again !== undefined ? drawnLoras : ticked, use) : [];
      const body = {
        prompt: prompt.trim(),
        shape,
        ...(mode === 'new' && use ? { tier: use } : {}),
        ...(loras.length ? { loras } : {}),
        ...(slot !== undefined ? { extra: slot } : {}),
        ...(messageId !== undefined ? { messageId } : {}),
        // A new more picture's place, recorded with it in a stored chat (a Redraw keeps the one recorded).
        ...(slot === 'new' && messageId !== undefined && drawing.after !== undefined && drawing.after > 0 ? { after: drawing.after } : {}),
        seed: again ?? seedOf(nextSeed) ?? randomSeed(),
        ...(picture ? { source: picture, change: change.trim() } : {}),
        ...(asked ? { comment: true } : {}),
      };
      /** One event of the picture's stream. */
      const handle = (event: DrawEvent) => {
        if (event.type === 'start') {
          if (!resume) return;
          if (event.prompt) body.prompt = event.prompt;
          if (event.shape) body.shape = event.shape;
          if (event.tier) use = event.tier;
          if (event.comment !== undefined) asked = event.comment;
        } else if (event.type === 'progress') {
          const { type: _type, ...progress } = event;
          setWorking((w) => w && { ...w, progress });
        } else if (event.type === 'backup') {
          backup = true;
          setWorking((w) => w && { ...w, backup: { hires: use === 'hires' } });
        } else if (event.type === 'error') setError(event.error);
        else if (event.type === 'done') {
          const made = pictureUrl(event.image);
          const ms = performance.now() - started;
          const edited = !!event.edited;
          if (pictureKey !== undefined) {
            const old = drawn.get(pictureKey);
            if (old) URL.revokeObjectURL(old.url);
            drawn.set(pictureKey, {
              ...made,
              at: Date.now(),
              seed: event.seed,
              took: ms,
              backup,
              edited,
              ...(event.tier ?? use ? { tier: event.tier ?? use } : {}),
              ...(event.loras?.length ? { loras: event.loras } : {}),
            });
            picturesChanged();
          }
          setPicture(made);
          setTook(ms);
          setByBackup(backup);
          setEditedLast(edited);
          setRemoved(false);
          fold(false);
          setSeed(event.seed);
          setNextSeed(String(randomSeed()));
          setDrawnTier(event.tier ?? use);
          setDrawnLoras(event.loras ?? []);
          setState('drawn');
          // The picture is in: the card is free again while the assistant looks at it (and comments, if asked).
          setWorking(null);
          setComment(asked ? '' : null);
          setCommenting(asked);
          record = {
            prompt: body.prompt,
            shape: body.shape,
            state: 'drawn',
            seed: event.seed,
            ...(event.tier ?? use ? { tier: event.tier ?? use } : {}),
            ...(event.loras?.length ? { loras: event.loras } : {}),
            ...offer,
            ...(edited ? { edited: true } : {}),
            // Where it sits in the chat (a private or locked chat's page keeps this; a stored chat's server too).
            ...(drawing.after !== undefined ? { after: drawing.after } : {}),
            ...(drawing.afterAt !== undefined ? { afterAt: drawing.afterAt } : {}),
          };
          // A more picture's index: the server's, once it has recorded one; else as it was ('new' in a private chat).
          placed = event.extra ?? slot;
          onChange?.(record, placed);
        } else if (event.type === 'comment') {
          if (current()) setComment((c) => (c ?? '') + event.text);
        } else if (event.type === 'seen' && record && current()) {
          setCommenting(false);
          if (event.comment) setComment(event.comment);
          if (pictureKey !== undefined && event.comment) {
            const entry = drawn.get(pictureKey);
            if (entry) entry.comment = event.comment;
          }
          // What it saw and said goes on the record, so a private chat sends it back with the rest.
          onChange?.({ ...record, ...(event.seen ? { seen: event.seen } : {}), ...(event.comment ? { comment: event.comment } : {}) }, placed);
        }
      };
      // The picture outlives a dropped connection (a phone's screen locking for a moment) and the card leaving the page:
      // the server keeps it, and the card picks it up again from the events it has (server/drawing-runs.ts).
      stop.signal.addEventListener('abort', () => void api.drawStop(run).catch(() => undefined), { once: true });
      if (key !== undefined) keepRunning(key, { run, startedAt });
      let got = 0;
      let fails = 0;
      for (let first = !resume; ; first = false) {
        const attempt = new AbortController();
        const onStop = () => attempt.abort();
        stop.signal.addEventListener('abort', onStop, { once: true });
        away.addEventListener('abort', onStop, { once: true });
        const watch = watchStream(attempt);
        let ended = false;
        try {
          const events = first ? api.draw({ ...body, run }, attempt.signal) : api.drawResume(run, got, attempt.signal);
          for await (const event of events) {
            if (away.aborted) return;
            watch.heard();
            if (event.type === 'working') continue;
            got++;
            fails = 0;
            if (event.type === 'end') ended = true;
            else handle(event);
          }
          // A stream that stops without its end (a proxy closing it) dropped like any other.
          if (ended) break;
          throw new Error('dropped');
        } catch (err) {
          if (stop.signal.aborted || away.aborted) throw err;
          // A refusal of the picture itself, or a picture the server no longer has, isn't the connection. Picked up
          // again by a card that came back, one gone long enough to have been dropped says nothing (the card shows what
          // was recorded); one that should still be there was lost (a restart), and the card says so.
          if (err instanceof ApiError && (first || err.status === 404))
            throw first ? err : new Error(resume && got === 0 && Date.now() - startedAt >= KEPT_MS ? 'expired' : 'lost');
          if (++fails > MAX_RESUME_FAILS) throw err;
          await backAgain(fails, stop.signal);
          if (stop.signal.aborted || away.aborted) throw err;
        } finally {
          stop.signal.removeEventListener('abort', onStop);
          away.removeEventListener('abort', onStop);
          watch.stop();
        }
      }
    } catch (err) {
      // Stop: the server cancels the picture, nothing to report. Gone from the page: the card that comes back says.
      if (stop.signal.aborted || away.aborted || (err instanceof Error && err.message === 'expired')) return;
      if (err instanceof Error && err.message === 'lost') setError('The picture was lost while the page was away (hearth may have restarted). Draw it again.');
      else if (err instanceof Error && err.message === 'gone') setError("The picture to change isn't on this page any more. Draw a new one instead.");
      else setError(err instanceof ApiError ? err.message : "Couldn't reach hearth to draw it.");
    } finally {
      // Still this card's picture unless it left the page (the card that comes back takes it).
      if (!away.aborted && key !== undefined && running.get(key)?.run === run) dropRunning(key);
      if (current() && !away.aborted) {
        setWorking(null);
        setCommenting(false);
      }
    }
  }

  function chooseComment(on: boolean) {
    setCommentOn(on);
    try {
      localStorage.setItem(COMMENT_KEY, on ? '1' : '0');
    } catch {
      // storage blocked: for this card only
    }
  }

  function chooseTier(t: Tier) {
    // LoRAs the new tier's model doesn't have come off, trigger words and all.
    lorasOf(tier)
      .filter((l) => ticked.includes(l.name) && !lorasOf(t).some((x) => x.name === l.name))
      .forEach((l) => tick(l, false));
    setTier(t);
    try {
      localStorage.setItem(TIER_KEY, t);
    } catch {
      // storage blocked: picked for this card only
    }
  }

  function fold(hide: boolean) {
    setHidden(hide);
    if (pictureKey !== undefined) hide ? folded.add(pictureKey) : folded.delete(pictureKey);
  }

  /** The ×: the picture goes from the page (it was never stored), leaving the card's Draw it again. */
  function remove() {
    if (picture) URL.revokeObjectURL(picture.url);
    if (pictureKey !== undefined) {
      drawn.delete(pictureKey);
      folded.delete(pictureKey);
      picturesChanged();
    }
    setPicture(null);
    setHidden(false);
    setRemoved(true);
  }

  /** Back to the card, set to draw a new picture from the description: its tiers, shape and seed to choose. */
  function drawNew() {
    setPicked('new');
    setState('offered');
  }

  /** Draw another: a card of its own at the end of the chat, from what drew this picture, with the next seed. */
  function another() {
    // Never the picture's own seed: after a reload the box is back at 42, often the seed it was drawn with, and the
    // same description and seed draw the same picture again.
    const next = seedOf(nextSeed);
    onDrawAnother?.(
      { prompt: prompt.trim(), shape, state: 'offered', ...(drawnTier ? { tier: drawnTier } : {}), ...(drawnLoras.length ? { loras: drawnLoras } : {}) },
      next !== undefined && next !== seed ? next : randomSeed(),
    );
  }

  async function decline() {
    setState('declined');
    onChange?.({ prompt: prompt.trim(), shape, state: 'declined', ...offer });
    if (messageId !== undefined) await api.declineDrawing(messageId).catch(() => undefined);
  }

  const [width, height] = SHAPES[shape];
  const waited = working ? Math.floor((now - working.since) / 1000) : 0;
  const status = working && (
    <div className="drawing-status" role="status">
      <p>
        {progressText(working.progress)}
        <span className="elapsed">{waited} s</span>
        <button type="button" className="link" onClick={() => working.stop.abort()}>
          Stop
        </button>
      </p>
      <span className="small muted">
        {working.backup
          ? `The usual image server is off, so the slower backup is drawing it: about ${working.backup.hires ? 'three minutes' : 'a minute'}.`
          : 'About half a minute; a minute or more when the model has to load first (as after a switch between Fast and Hi-Res).'}
      </span>
    </div>
  );
  const problem = error && (
    <p className="drawing-error" role="alert">
      {error}
    </p>
  );

  if (picture) {
    return (
      <figure className={`drawing${hidden ? ' folded' : ''}`}>
        <div className="drawing-bar">
          <button
            type="button"
            className="link drawing-fold"
            aria-expanded={!hidden}
            aria-label={hidden ? 'Show the picture' : 'Hide the picture'}
            title={hidden ? 'Show the picture' : 'Hide the picture'}
            onClick={() => fold(!hidden)}
          >
            {hidden ? '▸' : '▾'}
          </button>
          {hidden && <span className="small muted">Picture hidden{seed !== undefined ? ` · seed ${seed}` : ''}</span>}
          <button type="button" className="link drawing-remove" aria-label="Remove the picture" title="Remove the picture (its seed draws it again)" onClick={remove}>
            ×
          </button>
        </div>
        {!hidden && <img src={picture.url} alt={editedLast ? change : prompt} width={width} height={height} />}
        {!hidden && (commenting || comment) && (
          <p className="drawing-comment" aria-live="polite">
            <strong>{assistant}</strong> {comment || 'is looking at it…'}
          </p>
        )}
        {!hidden && <figcaption>
          <a className="button" href={picture.url} download={fileName(picture.type)}>
            Download
          </a>
          {canDraw && !working && (
            <button
              type="button"
              className="link"
              disabled={seedOf(nextSeed) === undefined}
              title={editedLast && canChange ? undefined : 'Draws it again with the seed below, in place of this one'}
              onClick={() => void draw(undefined, editedLast && canChange ? 'change' : 'new')}
            >
              {editedLast && canChange ? 'Change it again' : 'Redraw'}
            </button>
          )}
          {canDraw && !working && onDrawAnother && (
            <button type="button" className="link" title="A new card below, from this description, to change before drawing; this picture stays" onClick={another}>
              Draw another
            </button>
          )}
          {canDraw && !working && anotherFull && <span className="small muted">{FULL_NOTE}</span>}
          <span className="small muted">
            {aboutPicture(took, seed, byBackup, editedLast, labelsOf(drawnLoras, drawnTier))}Not kept anywhere: download it to keep it.
          </span>
          {canDraw && !working && <SeedBox value={nextSeed} onChange={setNextSeed} disabled={!!working} />}
          {canDraw && !working && (
            <label className="check drawing-comment-choice">
              <input type="checkbox" checked={commentOn} onChange={(e) => chooseComment(e.target.checked)} />
              {assistant} comments on the next one
            </label>
          )}
        </figcaption>}
        {status}
        {problem}
      </figure>
    );
  }

  if (state === 'drawn') {
    const seedNote = seed !== undefined ? ` (seed ${seed})` : '';
    // A change can be made again only while the picture it started from is still on this page.
    const again = editedLast && !canChange ? 'Draw a new one' : editedLast ? 'Change it again' : 'Draw it again';
    return (
      <div className="drawing-card" role="group" aria-label="Picture">
        <p className="drawing-head">
          {removed
            ? `Removed${seedNote}. ${again} to bring it back.`
            : editedLast
              ? `Changed earlier${seedNote}. Pictures aren't kept, so it's gone now${canChange ? '' : ', and so is the one it started from'}.`
              : `Drawn earlier${seedNote}. Pictures aren't kept, so it's gone now.`}
        </p>
        <p className="drawing-prompt">{editedLast && canChange ? change : prompt}</p>
        {comment && !removed && (
          <p className="drawing-comment">
            <strong>{assistant}</strong> {comment}
          </p>
        )}
        {canDraw && !working && (
          <div className="drawing-actions">
            <button type="button" onClick={() => (editedLast && !canChange ? drawNew() : void draw(seed, editedLast ? 'change' : 'new'))}>
              {again}
            </button>
            {editedLast && canChange && (
              <button type="button" className="link" onClick={drawNew}>
                Draw a new one
              </button>
            )}
            {onDrawAnother && !editedLast && (
              <button type="button" className="link" onClick={another}>
                Draw another
              </button>
            )}
            {anotherFull && !editedLast && <span className="small muted">{FULL_NOTE}</span>}
          </div>
        )}
        {status}
        {problem}
      </div>
    );
  }

  if (state === 'declined') {
    return (
      <p className="drawing-declined">
        Picture not drawn.
        {canDraw && (
          <button type="button" className="link" onClick={() => setState('offered')}>
            Draw it after all
          </button>
        )}
      </p>
    );
  }

  const changing = how === 'change';
  const which = drawing.edit === 'photo' ? 'photo' : 'picture';
  // Why an offer to change can only be drawn new.
  const noChange = !drawing.edit || canChange || !canDraw
    ? null
    : !source
      ? `The ${which} to change isn't on this page (pictures aren't kept), so this draws a new one from the description.`
      : `Changing pictures isn't open to you here, so this draws a new one from the description.`;
  const text = changing ? change : prompt;
  return (
    <div className="drawing-card" role="group" aria-label={slot === 'new' ? 'Another picture to draw' : drawing.edit ? `A change to the ${which}` : 'Picture to draw'}>
      <p className="drawing-head">{slot === 'new' ? 'Another picture' : !drawing.edit ? 'A picture to draw' : changing ? `A change to ${which === 'photo' ? 'your photo' : 'the picture'}` : 'A new picture, with the change'}</p>
      {canChange && canDraw && (
        <div className="drawing-shapes drawing-how" role="radiogroup" aria-label="How">
          {(['change', 'new'] as const).map((h) => (
            <button
              key={h}
              type="button"
              role="radio"
              aria-checked={how === h}
              className={`chip${how === h ? ' on' : ''}`}
              disabled={!!working}
              title={h === 'change' ? `Changes this ${which} with ${drawEdit}` : 'Draws a new picture from the description, with any model'}
              onClick={() => setPicked(h)}
            >
              {h === 'change' ? 'Change it' : 'Draw a new one'}
            </button>
          ))}
        </div>
      )}
      {changing && <img className="drawing-source" src={source} alt={`The ${which} to change`} />}
      {editing ? (
        <textarea
          aria-label={changing ? 'What to change' : 'What to draw'}
          value={text}
          maxLength={MAX_DRAWING_PROMPT_CHARS}
          rows={changing ? 3 : 5}
          onChange={(e) => (changing ? setChange : setPrompt)(e.target.value)}
        />
      ) : (
        <p className="drawing-prompt">{text}</p>
      )}
      {noChange && <p className="small muted">{noChange}</p>}
      {canDraw ? (
        <>
          <div className="drawing-shapes" role="radiogroup" aria-label="Shape">
            {(Object.keys(SHAPES) as Shape[]).map((s) => (
              <button
                key={s}
                type="button"
                role="radio"
                aria-checked={shape === s}
                className={`chip${shape === s ? ' on' : ''}`}
                disabled={!!working}
                onClick={() => {
                  setShape(s);
                  setShapePicked(true);
                }}
              >
                {SHAPE_LABEL[s]}
              </button>
            ))}
          </div>
          {drawTiers.length > 1 && !changing && (
            <div className="drawing-shapes drawing-tiers" role="radiogroup" aria-label="Quality">
              {drawTiers.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  role="radio"
                  aria-checked={tier === t.id}
                  className={`chip${tier === t.id ? ' on' : ''}`}
                  disabled={!!working}
                  title={t.model}
                  onClick={() => chooseTier(t.id)}
                >
                  {TIER_LABEL[t.id]}
                </button>
              ))}
            </div>
          )}
          {!changing && lorasOf(tier).length > 0 && (
            <div className="drawing-loras" role="group" aria-label="LoRAs">
              {lorasOf(tier).map((l) => (
                <label key={l.name} className="check drawing-lora" title={l.trigger ? `A LoRA: adds “${l.trigger}” to the description` : 'A LoRA'}>
                  <input type="checkbox" checked={ticked.includes(l.name)} disabled={!!working} onChange={(e) => tick(l, e.target.checked)} />
                  {l.label}
                </label>
              ))}
            </div>
          )}
          <SeedBox value={nextSeed} onChange={setNextSeed} disabled={!!working} />
          <label className="check drawing-comment-choice">
            <input type="checkbox" checked={commentOn} disabled={!!working} onChange={(e) => chooseComment(e.target.checked)} />
            {assistant} comments on it when it's done
          </label>
          {!working && (
            <div className="drawing-actions">
              <button type="button" disabled={!text.trim() || seedOf(nextSeed) === undefined} onClick={() => void draw()}>
                {changing ? 'Change it' : 'Draw'}
              </button>
              <button type="button" className="link" onClick={() => setEditing((e) => !e)}>
                {editing ? 'Done editing' : 'Edit'}
              </button>
              {onCancel ? (
                <button type="button" className="link" onClick={onCancel}>
                  Cancel
                </button>
              ) : (
                <button type="button" className="link" onClick={() => void decline()}>
                  No thanks
                </button>
              )}
            </div>
          )}
          {!working && (
            <p className="small muted">
              {changing
                ? `Changes are made with ${drawEdit}. Nothing is sent unless you say so, and the result isn't kept: download it if you want it.`
                : "Nothing is drawn unless you say so. The picture isn't kept: download it if you want it."}
            </p>
          )}
        </>
      ) : (
        <p className="small muted">Only an admin can draw pictures here.</p>
      )}
      {status}
      {problem}
    </div>
  );
}

/**
 * Where in the chat a Draw another card goes (owner's call, 2026-12-30: at the end of the chat, and it stays at that
 * point): the conversation gives the place after each message, and the chat's newest message when one opens. Without
 * a provider (or once the message it followed is gone), a card shows under its reply as before.
 */
export type LaterSpots = {
  /** The element after a message, where the cards opened after it go; null when it isn't on the page. */
  spotFor: (messageId: number) => HTMLElement | null;
  /** The message a card opened now goes after: its id (a stored or locked chat's real one; a private chat's page id) and time. */
  newest: () => { id: number; at: string } | undefined;
  /** Changes when a spot comes or goes, so the cards look again. */
  version: number;
};
export const LaterSpotsContext = createContext<LaterSpots | null>(null);

/** Said in place of Draw another once a reply keeps all the pictures it can. */
const FULL_NOTE = `This reply keeps ${MAX_EXTRA_PICTURES + 1} pictures, the most it can: redraw one of them, or ask for a new picture in the chat.`;

/** One of a card's more pictures on the page: its place on the page (`cid`), its recorded index (or 'new' until it has one), its drawing. */
type ExtraCard = { cid: string; slot: DrawingSlot; drawing: Drawing; seed?: number };

/**
 * A reply's card and the more pictures drawn from it (Draw another), each a card of its own below the first: recorded
 * ones from the drawing's `extra`, and new ones opened on this page (dropped by Cancel until they've drawn). The message
 * gets one drawing back, the first picture's with its `extra`, so a private chat sends them all back with its history.
 */
export function DrawingCards(props: Props) {
  const { drawing, pictureKey, onChange } = props;
  const { extra: recorded, ...first } = drawing;
  const main = useRef<Drawing>(first);
  const [cards, setCards] = useState<ExtraCard[]>(() => (recorded ?? []).map((d, i) => ({ cid: `x${i}`, slot: i, drawing: d })));
  const list = useRef(cards);
  const opened = useRef(0);

  /** The message's drawing: the first picture's, with every more picture that has an index, in order. */
  function emit(now: ExtraCard[]) {
    const extra = now
      .filter((c): c is ExtraCard & { slot: number } => typeof c.slot === 'number')
      .sort((a, b) => a.slot - b.slot)
      .map((c) => c.drawing);
    onChange?.({ ...main.current, ...(extra.length ? { extra } : {}) });
  }
  function apply(now: ExtraCard[], tell = true) {
    list.current = now;
    setCards(now);
    if (tell) emit(now);
  }
  const spots = useContext(LaterSpotsContext);
  // The card just opened by Draw another, to bring into view once it's on the page.
  const [justOpened, setJustOpened] = useState<string | null>(null);
  const room = cards.length < MAX_EXTRA_PICTURES;
  const drawAnother = room
    ? (template: Drawing, seed: number) => {
        // It goes at the end of the chat: after the newest message, which it then stays after.
        const newest = spots?.newest();
        const place = newest ? { after: newest.id, afterAt: newest.at } : {};
        const cid = `d${opened.current++}`;
        apply([...list.current, { cid, slot: 'new', drawing: { ...template, ...place }, seed }], false);
        setJustOpened(cid);
      }
    : undefined;
  /** A more picture drawn or looked at: its record, at the index it was given (a private chat's next free one). */
  const changed = (cid: string) => (record: Drawing, slot?: DrawingSlot) =>
    apply(
      list.current.map((c) => {
        if (c.cid !== cid) return c;
        const taken = list.current.filter((o) => typeof o.slot === 'number').map((o) => o.slot as number);
        const at = typeof slot === 'number' ? slot : typeof c.slot === 'number' ? c.slot : taken.length ? Math.max(...taken) + 1 : 0;
        return { ...c, drawing: record, slot: at };
      }),
    );

  return (
    <>
      <DrawingCard
        {...props}
        drawing={first}
        onChange={(d) => {
          const { extra: _extra, ...rest } = d;
          main.current = rest;
          emit(list.current);
        }}
        onDrawAnother={drawAnother}
        anotherFull={!room}
      />
      {cards.map((c) => {
        const card = (
          <DrawingCard
            key={c.cid}
            {...props}
            source={undefined}
            pictureKey={pictureKey === undefined ? undefined : `${pictureKey}:${c.cid}`}
            drawing={c.drawing}
            slot={c.slot}
            seedStart={c.seed}
            onChange={changed(c.cid)}
            onDrawAnother={drawAnother}
            anotherFull={!room}
            onCancel={c.slot === 'new' ? () => apply(list.current.filter((o) => o.cid !== c.cid), false) : undefined}
          />
        );
        // One with a place of its own shows after the message it followed; else (v0.20.0's, or that message gone) here.
        const spot = c.drawing.after !== undefined ? spots?.spotFor(c.drawing.after) : null;
        if (!spot) return card;
        const shown = (
          <div
            className="later-picture"
            ref={(el) => {
              if (el && c.cid === justOpened) {
                el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                setJustOpened(null);
              }
            }}
          >
            {card}
          </div>
        );
        return createPortal(shown, spot, c.cid);
      })}
    </>
  );
}
