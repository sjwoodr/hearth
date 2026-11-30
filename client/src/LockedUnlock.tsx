// Asking for the PIN that opens locked chats (server/locked-chats.ts): before opening or starting one when the page
// doesn't hold their key, and as the lock screen when a locked chat locked itself (the page was hidden or idle; the
// key and the transcript are gone from the page by then, so there's nothing behind it to hide). A modal dialog in the
// body, like the private chat's lock (PrivateLock.tsx), and styled the same. Unlike that one, running out of tries
// loses nothing: the chats are saved, so it only waits.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { PIN_MAX_DIGITS } from '../../shared/private-lock.ts';
import { api, ApiError } from './api.ts';

type Props = {
  /** `lock`: a locked chat locked itself while open (Escape does nothing). `open`: asked first (Escape cancels). */
  mode: 'lock' | 'open';
  onUnlocked: (key: string) => void;
  /** Leave (lock) or Cancel (open). */
  onCancel: () => void;
  /** Locked chats need the PIN set (again): take them to Settings. */
  onSetup: () => void;
};

export function LockedUnlock({ mode, onUnlocked, onCancel, onSetup }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [usePassword, setUsePassword] = useState(false);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Set when the PIN has to be set (again) in Settings first.
  const [setup, setSetup] = useState('');

  useEffect(() => dialog.current?.showModal(), []);
  useEffect(() => input.current?.focus(), [usePassword]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || !value) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.unlockLocked(usePassword ? { password: value } : { pin: value });
      if (result.unlocked && result.key) {
        onUnlocked(result.key);
        return;
      }
      setValue('');
      const left = result.triesLeft ?? 0;
      setError(
        left > 0
          ? `${usePassword ? "That isn't your password" : "That isn't your PIN"}. ${left} ${left === 1 ? 'try' : 'tries'} left, then a 15-minute wait.`
          : 'No tries left: wait 15 minutes, then try again. Your locked chats are safe.',
      );
      input.current?.focus();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.data.setup) setSetup(err.message);
      else if (err instanceof ApiError && err.status === 429)
        setError(`Too many wrong tries: try again in ${Math.ceil((err.retryAfterSeconds ?? 900) / 60)} minutes. Your locked chats are safe.`);
      else if (err instanceof ApiError && err.status !== 401) setError(err.message);
      else if (err instanceof ApiError) onCancel();
      else setError("Couldn't check it: hearth isn't answering. Try again in a moment.");
    } finally {
      setBusy(false);
    }
  }

  const heading = mode === 'lock' ? 'Locked chat locked' : 'Locked chats';
  return createPortal(
    <dialog
      ref={dialog}
      className="private-lock locked-unlock"
      aria-labelledby="locked-unlock-title"
      onCancel={(e) => {
        e.preventDefault();
        if (mode === 'open') onCancel();
      }}
    >
      {setup ? (
        <div className="private-lock-card">
          <h1 id="locked-unlock-title">{heading}</h1>
          <p>{setup}</p>
          <button type="button" autoFocus onClick={onSetup}>
            Open Settings
          </button>
          <button type="button" className="link" onClick={onCancel}>
            {mode === 'lock' ? 'Leave' : 'Cancel'}
          </button>
        </div>
      ) : (
        <form className="private-lock-card" onSubmit={submit}>
          <h1 id="locked-unlock-title">{heading}</h1>
          <p className="muted small">
            {mode === 'lock'
              ? 'It locked when you left the page or stopped using it. It’s saved: your PIN brings it back.'
              : 'Your PIN opens your locked chats on this page until you leave it or stop using it.'}
          </p>
          <label>
            {usePassword ? 'Your password' : 'Your PIN'}
            {usePassword ? (
              <input key="password" ref={input} name="password" type="password" autoComplete="current-password" value={value} onChange={(e) => setValue(e.target.value)} />
            ) : (
              <input
                key="pin"
                ref={input}
                name="pin"
                type="password"
                inputMode="numeric"
                pattern="[0-9]*"
                maxLength={PIN_MAX_DIGITS}
                autoComplete="off"
                value={value}
                onChange={(e) => setValue(e.target.value.replace(/\D/g, ''))}
              />
            )}
          </label>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <button type="submit" disabled={busy || !value}>
            {busy ? 'Checking…' : 'Unlock'}
          </button>
          <div className="private-lock-links">
            <button
              type="button"
              className="link"
              onClick={() => {
                setUsePassword(!usePassword);
                setValue('');
                setError('');
              }}
            >
              {usePassword ? 'Use my PIN' : 'Forgot it? Use my password'}
            </button>
            <button type="button" className="link" onClick={onCancel}>
              {mode === 'lock' ? 'Leave' : 'Cancel'}
            </button>
          </div>
        </form>
      )}
    </dialog>,
    document.body,
  );
}
