// Settings (the gear in the title bar): what each user sets for themselves, how replies are read aloud
// (a voice per language, from either speech engine, and the speed), and, for admins, debug switches and
// the controls that act for everyone (pause every model call, switch the model). Release notes, on the
// title's line, swap the dialog over to what changed in each version, and back. The × at the end of that line
// closes it, and the line stays at the top as the dialog scrolls: on a phone the dialog fills the screen, so the
// backdrop is a sliver to tap and Close is at the bottom of a long page.
import { useEffect, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import { isPin, MAX_UNLOCK_TRIES, PIN_MAX_DIGITS, PIN_MIN_DIGITS } from '../../shared/private-lock.ts';
import { voiceLabel, type SpeechLanguage } from '../../shared/speech.ts';
import { SPEECH_RATE_MARKS, SPEECH_RATE_MAX, SPEECH_RATE_MIN, SPEECH_RATE_STEP, speechRateLabel } from '../../shared/stretch.ts';
import { api, ApiError, type ActiveModel, type ModelPause, type PinResult, type UserSettings } from './api.ts';
import { ModelControls } from './ModelPicker.tsx';
import { ReleaseNotes } from './ReleaseNotes.tsx';
import { SpeakButton, SpeakerIcon } from './SpeakButton.tsx';
import { chooseSpeechRate, chooseVoice, loadVoices, useSpeech } from './speech.ts';

type Props = {
  assistant: string;
  /** The word that lists locked chats in Search chats, named where Settings explains them. */
  lockedWord: string;
  isAdmin: boolean;
  settings: UserSettings;
  onSettings: (patch: { showTimes?: boolean; showSlots?: boolean }) => Promise<void>;
  /** The private-chat lock was turned on, changed or turned off here, and what that means for locked chats. */
  onPrivateLock: (result: PinResult) => void;
  /** Why Settings was opened, shown at the PIN (locked chats need one). */
  notice?: string;
  onClose: () => void;
  pausedUntil: string | null;
  onPause: (pause: ModelPause | null) => void;
  onSwitched: (active: ActiveModel) => void;
};

export function SettingsDialog({ assistant, lockedWord, isAdmin, settings, onSettings, onPrivateLock, notice, onClose, pausedUntil, onPause, onSwitched }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  // A tap or click on the dimmed backdrop closes it, as Escape does: a modal dialog reports those as
  // clicks on itself, outside its box. Only when the press started out there too, so a text selection
  // dragged past the edge doesn't close it.
  const pressedOutside = useRef(false);
  const outside = (e: MouseEvent<HTMLDialogElement>) => {
    const box = dialog.current?.getBoundingClientRect();
    return !!box && e.target === dialog.current && (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom);
  };
  const [error, setError] = useState('');
  // Settings, or the release notes in their place. Settings stay mounted underneath, so a sample playing or a
  // choice being saved carries on.
  const [notes, setNotes] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => dialog.current?.showModal(), []);

  function showNotes(show: boolean) {
    setNotes(show);
    // After the swap renders: from the top (the link that swaps them is up there), focus on the new title.
    requestAnimationFrame(() => {
      if (dialog.current) dialog.current.scrollTop = 0;
      heading.current?.focus();
    });
  }

  const failed = (fallback: string) => (err: unknown) => setError(err instanceof ApiError ? err.message : fallback);

  return (
    <dialog
      ref={dialog}
      className="settings-dialog"
      onClose={onClose}
      onPointerDown={(e) => (pressedOutside.current = outside(e))}
      onClick={(e) => pressedOutside.current && outside(e) && dialog.current?.close()}
      aria-labelledby="settings-title"
    >
      <div className="dialog-head">
        <h2 id="settings-title" ref={heading} tabIndex={-1}>
          {notes ? 'Release notes' : 'Settings'}
        </h2>
        <button type="button" className="link" onClick={() => showNotes(!notes)}>
          {notes ? '‹ Settings' : 'Release notes'}
        </button>
        <button type="button" className="icon dialog-close" aria-label="Close" title="Close" onClick={() => dialog.current?.close()}>
          ×
        </button>
      </div>
      {notes && <ReleaseNotes />}
      <div hidden={notes}>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <ReadingAloud assistant={assistant} onError={setError} />
        <PrivateChatLock
          on={!!settings.privateLock}
          lockedChats={settings.lockedChats ?? 'off'}
          lockedWord={lockedWord}
          notice={notice}
          onChange={onPrivateLock}
        />
        {isAdmin && (
          <section className="settings-section" aria-labelledby="settings-debug">
            <h3 id="settings-debug">Debug</h3>
            <label className="check">
              <input
                type="checkbox"
                checked={settings.showTimes}
                onChange={(e) => {
                  setError('');
                  onSettings({ showTimes: e.target.checked }).catch(failed("Couldn't save that."));
                }}
              />
              Show the time on every message, yours and {assistant}'s
            </label>
            <p className="muted small">Only for you. The model sees the time of each of your messages either way.</p>
            <label className="check">
              <input
                type="checkbox"
                checked={!!settings.showSlots}
                onChange={(e) => {
                  setError('');
                  onSettings({ showSlots: e.target.checked }).catch(failed("Couldn't save that."));
                }}
              />
              Show the model slot under each reply
            </label>
            <p className="muted small">
              Only for you, and only on replies that come in while the page is open: the Ollama slot each model call ran on,
              why it got that slot, how long it waited, and how long the model took to read the prompt (a few hundred ms
              when the chat was still in the slot's cache, seconds when it had to read it all again).
            </p>
          </section>
        )}
        {isAdmin && (
          <section className="settings-section" aria-labelledby="settings-admin">
            <h3 id="settings-admin">For everyone (admin)</h3>
            <ModelControls pausedUntil={pausedUntil} onPause={onPause} onSwitched={onSwitched} />
          </section>
        )}
      </div>
      <div className="dialog-actions">
        <button type="button" className="link" onClick={() => dialog.current?.close()}>
          Close
        </button>
      </div>
    </dialog>
  );
}

/**
 * Private chats: a PIN that locks them (server/private-lock.ts; the page's side is private-lock.ts and
 * PrivateLock.tsx). Setting, changing or turning it off takes the account's password, so whoever is holding an
 * unlocked phone can't set a PIN of their own and use it on a locked chat.
 */
function PrivateChatLock({
  on,
  lockedChats,
  lockedWord,
  notice,
  onChange,
}: {
  on: boolean;
  lockedChats: UserSettings['lockedChats'];
  lockedWord: string;
  notice?: string;
  onChange: (result: PinResult) => void;
}) {
  const [form, setForm] = useState<'set' | 'off' | null>(null);
  const [pin, setPin] = useState('');
  const [again, setAgain] = useState('');
  const [password, setPassword] = useState('');
  // The current PIN, asked for only when the server needs it: the password was reset since locked chats' key was made.
  const [currentPin, setCurrentPin] = useState<string | null>(null);
  // Turning the lock off would delete this many locked chats: asked again, with that said.
  // What turning the lock off would delete, once the server has said (its 409).
  const [deleting, setDeleting] = useState<{ chats: number; memories: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const section = useRef<HTMLElement>(null);
  // Opened for locked chats: the PIN, in view, with why.
  useEffect(() => {
    if (notice) section.current?.scrollIntoView({ block: 'start' });
  }, [notice]);
  const close = () => {
    setForm(null);
    setPin('');
    setAgain('');
    setPassword('');
    setCurrentPin(null);
    setDeleting(null);
    setError('');
  };
  const digits = (set: (value: string) => void) => (e: { target: { value: string } }) => set(e.target.value.replace(/\D/g, ''));

  async function save(e: FormEvent) {
    e.preventDefault();
    setError('');
    if (form === 'set' && !isPin(pin)) return setError(`A PIN is ${PIN_MIN_DIGITS} to ${PIN_MAX_DIGITS} digits.`);
    if (form === 'set' && pin !== again) return setError("The two PINs don't match.");
    if (!password) return setError("Your password too, to show it's you.");
    if (currentPin !== null && !isPin(currentPin)) return setError(`Your current PIN too: ${PIN_MIN_DIGITS} to ${PIN_MAX_DIGITS} digits.`);
    setBusy(true);
    try {
      const result =
        form === 'set' ? await api.setPrivatePin(pin, password, currentPin ?? undefined) : await api.removePrivatePin(password, deleting !== null);
      onChange(result);
      setDone(
        result.privateLock
          ? on
            ? 'PIN changed.'
            : 'PIN set: private chats lock now.'
          : deleting
            ? `The lock is off, and ${lockedDeleted(deleting)} deleted.`
            : 'The lock is off.',
      );
      close();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.data.needsCurrentPin) {
        setCurrentPin((p) => p ?? '');
        setError(err.message);
      } else if (err instanceof ApiError && err.status === 409 && typeof err.data.lockedChats === 'number') {
        setDeleting({ chats: err.data.lockedChats, memories: err.data.lockedMemories === true });
        setError(err.message);
      } else setError(err instanceof ApiError ? err.message : "Couldn't save that.");
    } finally {
      setBusy(false);
    }
  }

  const start = (which: 'set' | 'off') => () => {
    setDone('');
    setForm(which);
  };
  return (
    <section ref={section} className="settings-section" aria-labelledby="private-lock-heading">
      <h3 id="private-lock-heading">{lockedChats === 'off' ? 'Private chats' : 'Private and locked chats'}</h3>
      {notice && (
        <p className="notice small" role="status">
          {notice}
        </p>
      )}
      <p className="muted small">
        {on ? 'Your private chats lock with your PIN' : 'Set a PIN, and a private chat locks'} as soon as you leave the page
        (another app or tab, the home screen, the phone locking) or after 5 minutes untouched, and reading aloud stops. Your PIN,
        or your password, unlocks it; {MAX_UNLOCK_TRIES} wrong tries end the chat.
      </p>
      {lockedChats !== 'off' && (
        <p className="muted small">
          Locked chats are saved, so you can pick them up on any device, but sealed with your PIN: only your PIN (or your
          password) opens them, and they lock the same way. Type “{lockedWord}” in Search chats to find them.
          {lockedChats === 'setup' && on && ' To start using them, change your PIN once (the same PIN is fine).'}
        </p>
      )}
      {done && (
        <p className="small" role="status">
          {done}
        </p>
      )}
      {form ? (
        <form className="private-lock-form" onSubmit={save}>
          {form === 'set' && (
            <>
              <label>
                {on ? 'New PIN' : 'PIN'} ({PIN_MIN_DIGITS} to {PIN_MAX_DIGITS} digits)
                <input type="password" inputMode="numeric" pattern="[0-9]*" maxLength={PIN_MAX_DIGITS} autoComplete="off" value={pin} onChange={digits(setPin)} />
              </label>
              <label>
                The PIN again
                <input type="password" inputMode="numeric" pattern="[0-9]*" maxLength={PIN_MAX_DIGITS} autoComplete="off" value={again} onChange={digits(setAgain)} />
              </label>
            </>
          )}
          <label>
            Your password
            <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
          {currentPin !== null && (
            <label>
              Your current PIN
              <input type="password" inputMode="numeric" pattern="[0-9]*" maxLength={PIN_MAX_DIGITS} autoComplete="off" value={currentPin} onChange={digits(setCurrentPin)} />
            </label>
          )}
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <div className="private-lock-actions">
            <button type="submit" disabled={busy}>
              {form === 'off' ? (deleting ? `Delete ${deleting.chats + (deleting.memories ? 2 : 0) === 1 ? 'it' : 'them'} and turn the lock off` : 'Turn the lock off') : on ? 'Change the PIN' : 'Set the PIN'}
            </button>
            <button type="button" className="link" onClick={close}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <div className="private-lock-actions">
          <button type="button" onClick={start('set')}>
            {on ? 'Change the PIN' : 'Set a PIN'}
          </button>
          {on && (
            <button type="button" className="link" onClick={start('off')}>
              Turn the lock off
            </button>
          )}
        </div>
      )}
    </section>
  );
}

/** How the assistant sounds read aloud: this user's voice for each language, with a sample, and the speed. */
const VOICE_LANGUAGES: { language: SpeechLanguage; label: string; sample: (assistant: string) => string }[] = [
  { language: 'english', label: 'English', sample: (name) => `Hi, I'm ${name}, and this is how I sound in English.` },
  { language: 'french', label: 'French', sample: (name) => `Bonjour ! Je suis ${name}, et voici ma voix en français.` },
];

const POCKET = 'pocket:';

function ReadingAloud({ assistant, onError }: { assistant: string; onError: (message: string) => void }) {
  const speech = useSpeech();
  // Asked again here, in case a speech engine came back since the page loaded.
  useEffect(() => void loadVoices(true), []);
  if (!speech.available) {
    return speech.available === false ? (
      <section className="settings-section">
        <h3>Reading aloud</h3>
        <p className="muted small">Not available right now: no speech engine answered.</p>
      </section>
    ) : null;
  }
  return (
    <section className="settings-section voice" aria-labelledby="voice-heading">
      <h3 id="voice-heading">Reading aloud</h3>
      <p className="muted small">
        How {assistant} sounds when you press <SpeakerIcon /> under a reply or a paragraph, or Hear on a word you tapped.
        Each voice is made for its own language, so French sentences are read in the French voice and the rest in the
        English one. Pocket TTS voices run on the CPU and sound more natural; the speech model's are the ones hearth
        started with.
      </p>
      {VOICE_LANGUAGES.map(({ language, label, sample }) => {
        const voices = speech.voices[language];
        const model = voices.filter((v) => !v.startsWith(POCKET)).sort((a, b) => voiceLabel(a).localeCompare(voiceLabel(b)));
        const pocket = voices.filter((v) => v.startsWith(POCKET));
        const option = (v: string) => (
          <option key={v} value={v}>
            {voiceLabel(v)}
            {v === speech.defaults[language] ? ' (default)' : ''}
          </option>
        );
        return (
          <div className="voice-row" key={language}>
            <label htmlFor={`voice-${language}`} className="voice-language">
              {label}
            </label>
            <select
              id={`voice-${language}`}
              value={speech.chosen[language]}
              onChange={(e) => {
                onError('');
                chooseVoice(language, e.target.value).catch((err) => onError(err instanceof ApiError ? err.message : "Couldn't save the voice."));
              }}
            >
              {pocket.length ? (
                <>
                  <optgroup label="Pocket TTS">{pocket.map(option)}</optgroup>
                  {model.length ? <optgroup label="Speech model">{model.map(option)}</optgroup> : null}
                </>
              ) : (
                model.map(option)
              )}
            </select>
            <SpeakButton id={`voice-sample-${language}`} text={() => sample(assistant)} label={`Hear a sample in ${label}`} language={language}>
              Hear a sample
            </SpeakButton>
            <div className="speed">
              <input
                type="range"
                min={SPEECH_RATE_MIN}
                max={SPEECH_RATE_MAX}
                step={SPEECH_RATE_STEP}
                list="speed-marks"
                value={speech.rates[language]}
                aria-label={`${label} speed`}
                aria-valuetext={speechRateLabel(speech.rates[language])}
                onChange={(e) => {
                  onError('');
                  chooseSpeechRate(language, Number(e.target.value)).catch((err) =>
                    onError(err instanceof ApiError ? err.message : "Couldn't save the speed."),
                  );
                }}
              />
              <output className="speed-value" aria-hidden="true">
                {speechRateLabel(speech.rates[language])}
              </output>
            </div>
          </div>
        );
      })}
      <datalist id="speed-marks">
        {SPEECH_RATE_MARKS.map((mark) => (
          <option key={mark} value={mark} />
        ))}
      </datalist>
      {(speech.voices.english.some((v) => v.startsWith(POCKET)) || speech.voices.french.some((v) => v.startsWith(POCKET))) && (
        <p className="muted small credit">
          Pocket TTS voices:{' '}
          <a href="https://github.com/kyutai-labs/pocket-tts" target="_blank" rel="noreferrer">
            Pocket TTS
          </a>{' '}
          by Kyutai (model CC BY 4.0), speaking with voices made from recorded speech, most from the CSTR VCTK Corpus
          (University of Edinburgh, CC BY 4.0); each voice's source and licence are{' '}
          <a href="https://huggingface.co/kyutai/tts-voices" target="_blank" rel="noreferrer">
            listed by Kyutai
          </a>
          .
        </p>
      )}
      <p className="muted small">
        Each language has its own speed, so French can be slower than English. The voice keeps its pitch at any speed, and
        a change is heard straight away, even in the middle of something being read.
      </p>
    </section>
  );
}

/** "your locked chat is", "your 3 locked chats and their memories are": what turning the lock off deleted. */
function lockedDeleted({ chats, memories }: { chats: number; memories: boolean }): string {
  const chatsText = chats === 1 ? 'locked chat' : `${chats} locked chats`;
  if (!memories) return `your ${chatsText} ${chats === 1 ? 'is' : 'are'}`;
  return chats ? `your ${chatsText} and the memories from them are` : 'the memories from your locked chats are';
}
