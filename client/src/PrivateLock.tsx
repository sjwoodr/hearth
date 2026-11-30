// The lock screen over a locked private chat (server/private-lock.ts has the why, client/src/private-lock.ts the
// when). A modal dialog in the body, outside #root, which the stylesheet hides while locked: everything else on the
// page is out of sight and out of reach, Escape doesn't close it, and only the PIN (or the account's password)
// brings the chat back. The last wrong try, or a server already refusing tries, ends the private chat instead.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { PIN_MAX_DIGITS } from '../../shared/private-lock.ts';
import { api, ApiError } from './api.ts';

type Props = { onUnlocked: () => void; onEnded: () => void };

export function PrivateLock({ onUnlocked, onEnded }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [usePassword, setUsePassword] = useState(false);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Why the chat ended, once it has: the page then only offers OK.
  const [ended, setEnded] = useState('');

  useEffect(() => dialog.current?.showModal(), []);
  useEffect(() => input.current?.focus(), [usePassword]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || !value) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.unlockPrivate(usePassword ? { password: value } : { pin: value });
      if (result.unlocked) {
        onUnlocked();
        return;
      }
      setValue('');
      const left = result.triesLeft ?? 0;
      if (left <= 0) setEnded('That was the last wrong try, so this private chat has ended.');
      else setError(`${usePassword ? "That isn't your password" : "That isn't your PIN"}. ${left} ${left === 1 ? 'try' : 'tries'} left before this chat ends.`);
      input.current?.focus();
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) setEnded('Too many wrong tries, so this private chat has ended.');
      else if (err instanceof ApiError && err.status === 401) setEnded("You've been signed out, so this private chat has ended.");
      else setError("Couldn't check it: hearth isn't answering. Try again in a moment.");
    } finally {
      setBusy(false);
    }
  }

  return createPortal(
    <dialog ref={dialog} className="private-lock" aria-labelledby="private-lock-title" onCancel={(e) => e.preventDefault()}>
      {ended ? (
        <div className="private-lock-card">
          <h1 id="private-lock-title">Private chat ended</h1>
          <p>{ended} Nothing of it was kept.</p>
          <button type="button" autoFocus onClick={onEnded}>
            OK
          </button>
        </div>
      ) : (
        <form className="private-lock-card" onSubmit={submit}>
          <h1 id="private-lock-title">Private chat locked</h1>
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
            <button type="button" className="link" onClick={onEnded}>
              End this chat
            </button>
          </div>
        </form>
      )}
    </dialog>,
    document.body,
  );
}
