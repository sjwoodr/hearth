import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { api, type ActiveModel, type ModelInfo, type ModelPause } from './api.ts';

const CAPABILITIES = ['vision', 'thinking', 'tools'] as const;
const LABELS: Record<(typeof CAPABILITIES)[number], string> = { vision: 'photos', thinking: 'Think', tools: 'web search' };
/** The pause lengths offered, in minutes (the server allows up to 8 hours). */
const PAUSE_MINUTES = [60, 120, 240];

/** When a pause ends: "2:30 PM", or "Sun 1:15 AM" when that's another day. */
export function pauseEnd(iso: string): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return at.toDateString() === new Date().toDateString() ? time : `${at.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

/**
 * Admin only: switch the model every user talks to. One model fits in memory, so a switch is for
 * everyone, and the first reply after it waits ~15 s while the model loads. hearth goes back to the
 * default on its own once the other model has been idle and unloaded. Also pauses every model call
 * (model-pause.ts on the server), which works even when Ollama can't list its models.
 */
export function ModelPicker({
  onClose,
  onSwitched,
  pausedUntil,
  onPause,
}: {
  onClose: () => void;
  onSwitched: (active: ActiveModel) => void;
  pausedUntil: string | null;
  onPause: (pause: ModelPause | null) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  // A tap or click on the dimmed backdrop closes it, as Escape does: a modal dialog reports those as
  // clicks on itself, outside its box. Only when the press started out there too, so a text selection
  // dragged past the edge doesn't close it.
  const pressedOutside = useRef(false);
  const outside = (e: MouseEvent<HTMLDialogElement>) => {
    const box = dialog.current?.getBoundingClientRect();
    return !!box && e.target === dialog.current && (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom);
  };
  const [data, setData] = useState<{ active: ActiveModel; models: ModelInfo[]; pause: ModelPause | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    dialog.current?.showModal();
    api.models().then(setData, (err) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  async function setPause(run: () => Promise<{ pause: ModelPause | null }>) {
    setBusy(true);
    setError('');
    try {
      const { pause } = await run();
      onPause(pause);
      setData((d) => (d ? { ...d, pause } : d));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function choose(run: () => Promise<{ active: ActiveModel }>) {
    setBusy(true);
    setError('');
    try {
      const { active } = await run();
      onSwitched(active);
      dialog.current?.close();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="model-picker"
      onClose={onClose}
      onPointerDown={(e) => (pressedOutside.current = outside(e))}
      onClick={(e) => pressedOutside.current && outside(e) && dialog.current?.close()}
      aria-labelledby="model-picker-title"
    >
      <h2 id="model-picker-title">Model</h2>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <section className="model-pause" aria-labelledby="model-pause-title">
        <h3 id="model-pause-title">Pause</h3>
        {pausedUntil ? (
          <p>
            Paused until {pauseEnd(pausedUntil)}
            {data?.pause?.by && <span className="muted"> (by {data.pause.by})</span>}.{' '}
            <button type="button" className="link" disabled={busy} onClick={() => setPause(api.resumeModels)}>
              Resume now
            </button>
          </p>
        ) : (
          <>
            <p className="muted">
              Stops every model call for everyone (replies, memories, titles, word lookups, reading aloud) and unloads hearth's
              models, to free the machine for maintenance or a benchmark. Everyone sees a notice, and it ends by itself.
            </p>
            <div className="pause-choices">
              {PAUSE_MINUTES.map((minutes) => (
                <button key={minutes} type="button" disabled={busy} onClick={() => setPause(() => api.pauseModels(minutes))}>
                  {minutes / 60} {minutes === 60 ? 'hour' : 'hours'}
                </button>
              ))}
            </div>
          </>
        )}
      </section>
      <p className="muted">
        Switches every user at once. The next reply waits about 15 s while the model loads, then rereads the chat. Memory
        extraction waits until the default is back, and hearth returns to it by itself once the other model sits idle.
      </p>
      {!data && !error && <p className="muted">Loading Ollama's models…</p>}
      {data && (
        <ul className="model-list">
          {data.models.map((m) => {
            const current = m.name === data.active.model;
            return (
              <li key={m.name} className={current ? 'current' : undefined}>
                <button
                  type="button"
                  disabled={busy || current}
                  aria-current={current ? 'true' : undefined}
                  onClick={() => choose(() => (m.name === data.active.default ? api.resetModel() : api.setModel(m.name)))}
                >
                  <span className="model-name">
                    {m.name}
                    {m.name === data.active.default && <span className="muted"> · default</span>}
                    {current && <span className="muted"> · in use</span>}
                  </span>
                  <span className="model-meta">
                    {(m.size / 1e9).toFixed(1)} GB
                    {CAPABILITIES.map((c) => (
                      <span key={c} className={`chip${m.capabilities.includes(c) ? '' : ' missing'}`}>
                        {m.capabilities.includes(c) ? LABELS[c] : `no ${LABELS[c]}`}
                      </span>
                    ))}
                  </span>
                  {m.aliases && <span className="model-aliases muted">also tagged {m.aliases.join(', ')}</span>}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <div className="dialog-actions">
        <button type="button" className="link" onClick={() => dialog.current?.close()}>
          Close
        </button>
      </div>
    </dialog>
  );
}
