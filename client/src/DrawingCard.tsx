// The card under a reply that offered to draw a picture (README "Drawing pictures"): the model's description,
// which the user can edit, and Draw. Nothing is drawn until they press it. The picture comes back to this page
// only: it's never stored, so a reload leaves the card saying it was drawn, with Draw it again (the same seed
// and description make the same picture) and nothing else. Fast or Hi-Res: the tiers this user may use (an admin
// sets each one's model, and who may use it); the toggle shows only when there's a choice, and the last one picked
// is remembered in this browser.
import { useEffect, useState } from 'react';
import { DEFAULT_SEED, isSeed, MAX_DRAWING_PROMPT_CHARS, MAX_SEED, randomSeed, SHAPE_LABEL, SHAPES, TIER_LABEL, type Drawing, type DrawTier, type Shape, type Tier } from '../../shared/drawing.ts';
import { api, ApiError, type DrawProgress } from './api.ts';

// Pictures drawn on this page, by reply: kept while it's open, so leaving a chat and coming back still shows them.
// A private chat's replies have their own (negative) ids here, so they're kept the same way, until a reload.
// With its seed and tier, so a card rebuilt from a record that never heard of the picture (a private chat stores none)
// still knows it was drawn, and with what; and how long it took, for the caption.
const drawn = new Map<number, { url: string; type: string; seed?: number; tier?: Tier; took?: number; backup?: boolean }>();
// Pictures folded away on this page (the ▸ on their bar), by reply, so a folded one stays folded when you come back.
const folded = new Set<number>();

/** The picture as a URL the page can show and download: sd-server sends PNG (JPEG understood too). */
function pictureUrl(base64: string): { url: string; type: string } {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const type = bytes[0] === 0xff && bytes[1] === 0xd8 ? 'image/jpeg' : 'image/png';
  return { url: URL.createObjectURL(new Blob([bytes], { type })), type };
}

const TIER_KEY = 'hearth.drawTier';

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
function aboutPicture(took: number | undefined, seed: number | undefined, backup?: boolean): string {
  const time = took !== undefined ? `Drawn in ${(took / 1000).toFixed(1)} seconds${backup ? ' on the backup server' : ''}` : '';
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
  /** Where this page keeps the picture while it's open: the reply's id, saved or not. */
  pictureKey?: number;
  drawing: Drawing;
  /** The tiers this user may draw with (Fast, Hi-Res), each with its model's name; none: they can't draw here. */
  drawTiers: DrawTier[];
  /** What became of the card, for the message it belongs to. */
  onChange?: (drawing: Drawing) => void;
};

export function DrawingCard({ messageId, pictureKey, drawing, drawTiers, onChange }: Props) {
  const canDraw = drawTiers.length > 0;
  const kept = pictureKey !== undefined ? drawn.get(pictureKey) : undefined;
  const [prompt, setPrompt] = useState(drawing.prompt);
  const [shape, setShape] = useState<Shape>(drawing.shape);
  const [state, setState] = useState(kept ? 'drawn' : drawing.state);
  const [seed, setSeed] = useState(drawing.seed ?? kept?.seed);
  // How long the picture on show took to draw (ms); known only for pictures drawn on this page.
  const [took, setTook] = useState(kept?.took);
  // Whether the slower backup server drew the picture on show (the main one was off).
  const [byBackup, setByBackup] = useState(kept?.backup);
  // The next picture's seed, in its box: every card starts at DEFAULT_SEED (42), so the card for "the same, but with
  // a red door" keeps the first one's composition; re-rolled after each picture, so Draw another draws something new.
  const [nextSeed, setNextSeed] = useState(() => String(DEFAULT_SEED));
  const [tier, setTier] = useState<Tier | undefined>(() => tierFor(drawTiers, drawing.tier));
  // What drew the last picture: Draw it again uses it, as a seed only repeats a picture on the same model.
  const [drawnTier, setDrawnTier] = useState<Tier | undefined>(drawing.tier ?? kept?.tier);
  const [picture, setPicture] = useState(kept ?? null);
  const [hidden, setHidden] = useState(() => pictureKey !== undefined && folded.has(pictureKey));
  // Removed with the × on its bar: gone from the page, and the card says so (the same seed draws it again).
  const [removed, setRemoved] = useState(false);
  const [editing, setEditing] = useState(false);
  // `backup`: the slower backup server took it (the main one is off), for Hi-Res or not, which decides how long it'll be.
  const [working, setWorking] = useState<{ since: number; progress: DrawProgress | null; stop: AbortController; backup?: { hires: boolean } } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!working) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [working]);

  /** Draws it; `again` is a seed to draw the same picture as before. */
  async function draw(again?: number) {
    setError(null);
    setEditing(false);
    setNow(Date.now());
    const stop = new AbortController();
    const started = performance.now();
    let backup = false;
    setWorking({ since: Date.now(), progress: null, stop });
    try {
      const use = again !== undefined ? tierFor(drawTiers, drawnTier) : tierFor(drawTiers, tier);
      const body = {
        prompt: prompt.trim(),
        shape,
        ...(use ? { tier: use } : {}),
        ...(messageId !== undefined ? { messageId } : {}),
        seed: again ?? seedOf(nextSeed) ?? randomSeed(),
      };
      for await (const event of api.draw(body, stop.signal)) {
        if (event.type === 'progress') {
          const { type: _type, ...progress } = event;
          setWorking((w) => w && { ...w, progress });
        } else if (event.type === 'backup') {
          backup = true;
          setWorking((w) => w && { ...w, backup: { hires: use === 'hires' } });
        } else if (event.type === 'error') setError(event.error);
        else if (event.type === 'done') {
          const made = pictureUrl(event.image);
          const ms = performance.now() - started;
          if (pictureKey !== undefined) {
            const old = drawn.get(pictureKey);
            if (old) URL.revokeObjectURL(old.url);
            drawn.set(pictureKey, { ...made, seed: event.seed, took: ms, backup, ...(event.tier ?? use ? { tier: event.tier ?? use } : {}) });
          }
          setPicture(made);
          setTook(ms);
          setByBackup(backup);
          setRemoved(false);
          fold(false);
          setSeed(event.seed);
          setNextSeed(String(randomSeed()));
          setDrawnTier(event.tier ?? use);
          setState('drawn');
          onChange?.({ prompt: body.prompt, shape, state: 'drawn', seed: event.seed, ...(event.tier ?? use ? { tier: event.tier ?? use } : {}) });
        }
      }
    } catch (err) {
      // Stop closes the request, and the server cancels the picture: nothing to report.
      if (!stop.signal.aborted) setError(err instanceof ApiError ? err.message : "Couldn't reach hearth to draw it.");
    } finally {
      setWorking(null);
    }
  }

  function chooseTier(t: Tier) {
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
    }
    setPicture(null);
    setHidden(false);
    setRemoved(true);
  }

  async function decline() {
    setState('declined');
    onChange?.({ prompt: prompt.trim(), shape, state: 'declined' });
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
        {!hidden && <img src={picture.url} alt={prompt} width={width} height={height} />}
        {!hidden && <figcaption>
          <a className="button" href={picture.url} download={fileName(picture.type)}>
            Download
          </a>
          {canDraw && !working && (
            <button type="button" className="link" disabled={seedOf(nextSeed) === undefined} onClick={() => void draw()}>
              Draw another
            </button>
          )}
          <span className="small muted">
            {aboutPicture(took, seed, byBackup)}Not kept anywhere: download it to keep it.
          </span>
          {canDraw && !working && <SeedBox value={nextSeed} onChange={setNextSeed} disabled={!!working} />}
        </figcaption>}
        {status}
        {problem}
      </figure>
    );
  }

  if (state === 'drawn') {
    return (
      <div className="drawing-card" role="group" aria-label="Picture">
        <p className="drawing-head">
          {removed
            ? `Removed${seed !== undefined ? ` (seed ${seed})` : ''}. Draw it again to bring it back.`
            : `Drawn earlier${seed !== undefined ? ` (seed ${seed})` : ''}. Pictures aren't kept, so it's gone now.`}
        </p>
        <p className="drawing-prompt">{prompt}</p>
        {canDraw && !working && (
          <div className="drawing-actions">
            <button type="button" onClick={() => void draw(seed)}>
              Draw it again
            </button>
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

  return (
    <div className="drawing-card" role="group" aria-label="Picture to draw">
      <p className="drawing-head">A picture to draw</p>
      {editing ? (
        <textarea
          aria-label="What to draw"
          value={prompt}
          maxLength={MAX_DRAWING_PROMPT_CHARS}
          rows={5}
          onChange={(e) => setPrompt(e.target.value)}
        />
      ) : (
        <p className="drawing-prompt">{prompt}</p>
      )}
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
                onClick={() => setShape(s)}
              >
                {SHAPE_LABEL[s]}
              </button>
            ))}
          </div>
          {drawTiers.length > 1 && (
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
          <SeedBox value={nextSeed} onChange={setNextSeed} disabled={!!working} />
          {!working && (
            <div className="drawing-actions">
              <button type="button" disabled={!prompt.trim() || seedOf(nextSeed) === undefined} onClick={() => void draw()}>
                Draw
              </button>
              <button type="button" className="link" onClick={() => setEditing((e) => !e)}>
                {editing ? 'Done editing' : 'Edit'}
              </button>
              <button type="button" className="link" onClick={() => void decline()}>
                No thanks
              </button>
            </div>
          )}
          {!working && <p className="small muted">Nothing is drawn unless you say so. The picture isn't kept: download it if you want it.</p>}
        </>
      ) : (
        <p className="small muted">Only an admin can draw pictures here.</p>
      )}
      {status}
      {problem}
    </div>
  );
}
