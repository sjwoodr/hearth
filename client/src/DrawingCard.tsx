// The card under a reply that offered to draw a picture (README "Drawing pictures"): the model's description,
// which the user can edit, and Draw. Nothing is drawn until they press it. The picture comes back to this page
// only: it's never stored, so a reload leaves the card saying it was drawn, with Draw it again (the same seed
// and description make the same picture) and nothing else.
import { useEffect, useState } from 'react';
import { MAX_DRAWING_PROMPT_CHARS, SHAPE_LABEL, SHAPES, type Drawing, type Shape } from '../../shared/drawing.ts';
import { api, ApiError, type DrawProgress } from './api.ts';

// Pictures drawn on this page, by reply: kept while it's open, so leaving a chat and coming back still shows them.
// A private chat's replies have their own (negative) ids here, so they're kept the same way, until a reload.
const drawn = new Map<number, { url: string; type: string }>();

/** The picture as a URL the page can show and download: sd-server sends PNG (JPEG understood too). */
function pictureUrl(base64: string): { url: string; type: string } {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const type = bytes[0] === 0xff && bytes[1] === 0xd8 ? 'image/jpeg' : 'image/png';
  return { url: URL.createObjectURL(new Blob([bytes], { type })), type };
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
  /** Whether this user may draw (an admin, unless the server lets everyone). */
  canDraw: boolean;
  /** What became of the card, for the message it belongs to. */
  onChange?: (drawing: Drawing) => void;
};

export function DrawingCard({ messageId, pictureKey, drawing, canDraw, onChange }: Props) {
  const kept = pictureKey !== undefined ? drawn.get(pictureKey) : undefined;
  const [prompt, setPrompt] = useState(drawing.prompt);
  const [shape, setShape] = useState<Shape>(drawing.shape);
  const [state, setState] = useState(drawing.state);
  const [seed, setSeed] = useState(drawing.seed);
  const [picture, setPicture] = useState(kept ?? null);
  const [editing, setEditing] = useState(false);
  const [working, setWorking] = useState<{ since: number; progress: DrawProgress | null; stop: AbortController } | null>(null);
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
    setWorking({ since: Date.now(), progress: null, stop });
    try {
      const body = { prompt: prompt.trim(), shape, ...(messageId !== undefined ? { messageId } : {}), ...(again !== undefined ? { seed: again } : {}) };
      for await (const event of api.draw(body, stop.signal)) {
        if (event.type === 'progress') {
          const { type: _type, ...progress } = event;
          setWorking((w) => w && { ...w, progress });
        } else if (event.type === 'error') setError(event.error);
        else if (event.type === 'done') {
          const made = pictureUrl(event.image);
          if (pictureKey !== undefined) {
            const old = drawn.get(pictureKey);
            if (old) URL.revokeObjectURL(old.url);
            drawn.set(pictureKey, made);
          }
          setPicture(made);
          setSeed(event.seed);
          setState('drawn');
          onChange?.({ prompt: body.prompt, shape, state: 'drawn', seed: event.seed });
        }
      }
    } catch (err) {
      // Stop closes the request, and the server cancels the picture: nothing to report.
      if (!stop.signal.aborted) setError(err instanceof ApiError ? err.message : "Couldn't reach hearth to draw it.");
    } finally {
      setWorking(null);
    }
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
      <span className="small muted">About half a minute; a minute or more when the model has to load first.</span>
    </div>
  );
  const problem = error && (
    <p className="drawing-error" role="alert">
      {error}
    </p>
  );

  if (picture) {
    return (
      <figure className="drawing">
        <img src={picture.url} alt={prompt} width={width} height={height} />
        <figcaption>
          <a className="button" href={picture.url} download={fileName(picture.type)}>
            Download
          </a>
          {canDraw && !working && (
            <button type="button" className="link" onClick={() => void draw()}>
              Draw another
            </button>
          )}
          <span className="small muted">Not kept anywhere: download it to keep it.</span>
        </figcaption>
        {status}
        {problem}
      </figure>
    );
  }

  if (state === 'drawn') {
    return (
      <div className="drawing-card" role="group" aria-label="Picture">
        <p className="drawing-head">Drawn earlier. Pictures aren't kept, so it's gone now.</p>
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
          {!working && (
            <div className="drawing-actions">
              <button type="button" disabled={!prompt.trim()} onClick={() => void draw()}>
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
