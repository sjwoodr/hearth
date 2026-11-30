import { useEffect, useState } from 'react';
import { DRAWING_ROLES, ROLE_LABEL, type DrawingRole } from '../../shared/drawing.ts';
import { api, type ActiveModel, type DrawingTierChange, type DrawingTiers, type ModelInfo, type ModelPause } from './api.ts';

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
 * Admin only, in Settings: pause every model call (model-pause.ts on the server), which works even when
 * Ollama can't list its models, and switch the model every user talks to. One model fits in memory, so
 * a switch is for everyone, and the first reply after it waits ~15 s while the model loads. hearth goes
 * back to the default on its own once the other model has been idle and unloaded.
 */
export function ModelControls({
  onSwitched,
  pausedUntil,
  onPause,
}: {
  onSwitched: (active: ActiveModel) => void;
  pausedUntil: string | null;
  onPause: (pause: ModelPause | null) => void;
}) {
  const [data, setData] = useState<{ active: ActiveModel; models: ModelInfo[]; pause: ModelPause | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // The card's tiers and Changes (server/drawing.ts): absent when there's no image server.
  const [drawing, setDrawing] = useState<DrawingTiers | null>(null);

  useEffect(() => {
    api.models().then(setData, (err) => setError(err instanceof Error ? err.message : String(err)));
    api.drawingTiers().then(setDrawing, () => setDrawing(null));
  }, []);

  async function changeTier(tier: DrawingRole, change: NonNullable<DrawingTierChange[DrawingRole]>) {
    setBusy(true);
    setError('');
    try {
      setDrawing(await api.setDrawingTiers({ [tier]: change }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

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
      setData((d) => (d ? { ...d, active } : d));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="model-controls">
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <section className="model-pause" aria-labelledby="model-pause-title">
        <h4 id="model-pause-title">Pause</h4>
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
      <h4>Model</h4>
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
      {drawing && (
        <section className="drawing-tier-settings" aria-labelledby="drawing-tiers-title">
          <h4 id="drawing-tiers-title">Drawing</h4>
          <p className="muted">
            A picture's card offers Fast and Hi-Res for a new picture, and Change it for a photo or a picture drawn here
            (Changes, which only lists models that can change pictures). Choose each one's model and who may use it, for
            everyone. A model whose licence asks for a review of what's drawn is for admins only, whatever this says. The
            first picture after the server switches models waits up to a minute while it loads. Others see a change the next
            time they open hearth.
          </p>
          {DRAWING_ROLES.map((t) => {
            const setting = drawing.tiers[t];
            if (!setting) return null; // a server from before Changes had a setting
            const model = drawing.catalog.find((m) => m.id === setting.model);
            const choices = t === 'edit' ? drawing.catalog.filter((m) => m.edits) : drawing.catalog;
            return (
              <div className="voice-row tier-row" key={t}>
                <label htmlFor={`tier-${t}`} className="voice-language">
                  {ROLE_LABEL[t]}
                </label>
                <select id={`tier-${t}`} value={setting.model ?? ''} disabled={busy} onChange={(e) => void changeTier(t, { model: e.target.value || null })}>
                  {t !== 'fast' && <option value="">Off</option>}
                  {choices.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                      {m.review ? ' (needs review)' : ''}
                    </option>
                  ))}
                </select>
                <select
                  aria-label={`Who may use ${ROLE_LABEL[t]}`}
                  value={setting.users}
                  disabled={busy || !model}
                  onChange={(e) => void changeTier(t, { users: e.target.value as 'admins' | 'everyone' })}
                >
                  <option value="everyone">Everyone</option>
                  <option value="admins">Admins only</option>
                </select>
                {model?.review && setting.users === 'everyone' && (
                  <span className="small muted">{model.label} needs review, so only admins can use it while it's here.</span>
                )}
              </div>
            );
          })}
        </section>
      )}
    </div>
  );
}
