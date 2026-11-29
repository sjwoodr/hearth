// Settings (the gear in the title bar): what each user sets for themselves, how replies are read aloud
// (a voice per language, from either speech engine, and the speed), and, for admins, debug switches and
// the controls that act for everyone (pause every model call, switch the model). Release notes, on the
// title's line, swap the dialog over to what changed in each version, and back. The × at the end of that line
// closes it, and the line stays at the top as the dialog scrolls: on a phone the dialog fills the screen, so the
// backdrop is a sliver to tap and Close is at the bottom of a long page.
import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { voiceLabel, type SpeechLanguage } from '../../shared/speech.ts';
import { SPEECH_RATE_MARKS, SPEECH_RATE_MAX, SPEECH_RATE_MIN, SPEECH_RATE_STEP, speechRateLabel } from '../../shared/stretch.ts';
import { ApiError, type ActiveModel, type ModelPause, type UserSettings } from './api.ts';
import { ModelControls } from './ModelPicker.tsx';
import { ReleaseNotes } from './ReleaseNotes.tsx';
import { SpeakButton, SpeakerIcon } from './SpeakButton.tsx';
import { chooseSpeechRate, chooseVoice, loadVoices, useSpeech } from './speech.ts';

type Props = {
  assistant: string;
  isAdmin: boolean;
  settings: UserSettings;
  onSettings: (patch: { showTimes: boolean }) => Promise<void>;
  onClose: () => void;
  pausedUntil: string | null;
  onPause: (pause: ModelPause | null) => void;
  onSwitched: (active: ActiveModel) => void;
};

export function SettingsDialog({ assistant, isAdmin, settings, onSettings, onClose, pausedUntil, onPause, onSwitched }: Props) {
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
