// Pocket TTS (Kyutai, github.com/kyutai-labs/pocket-tts): a second engine for reading aloud, beside the
// speech model in Ollama (README "Listen"). It's 100M parameters on the CPU, ~6× faster than real time
// (int8) on the mini PC, so it takes no Ollama slot and never waits behind a reply. Its server holds one
// language's model per process, so hearth talks to one server per language
// (HEARTH_POCKET_TTS_ENGLISH_URL, HEARTH_POCKET_TTS_FRENCH_URL). Like Ollama's speech, it streams 16-bit
// WAV as it's made (`POST /tts`, form fields `text` and `voice_url`), so the browser plays it the same way.
import type { SpeechLanguage } from '../shared/speech.ts';
import { releaseWhenDone } from './busy.ts';

/** Voice ids for Pocket TTS start with this; the speech model's have no prefix. */
export const POCKET_PREFIX = 'pocket:';

// Its built-in catalog (pocket_tts/utils/utils.py). Any voice speaks with whichever language's model reads
// the text; Estelle is French's own, and the catalog's English voices speak French at a similar pace.
// Only voices whose recordings are CC BY 4.0 or CC0 (deploy/pocket-tts/NOTICE): Cosette (Expresso) and Jean
// (EARS) are left out, as their recordings are CC BY-NC (owner's call: nothing non-commercial in hearth).
export const NON_COMMERCIAL_VOICES = ['cosette', 'jean'];
const CATALOG_ENGLISH = [
  'eve', 'jane', 'fantine', 'mary', 'anna', 'vera', 'alba', 'azelma', 'eponine', 'caro_davy',
  'marius', 'javert', 'charles', 'paul', 'george', 'michael', 'bill_boerst', 'peter_yearsley', 'stuart_bell',
];
const CATALOG: Record<SpeechLanguage, string[]> = { english: CATALOG_ENGLISH, french: ['estelle', ...CATALOG_ENGLISH] };

/** The Pocket TTS voice ids for `language`. */
export const pocketVoices = (language: SpeechLanguage) => CATALOG[language].map((v) => POCKET_PREFIX + v);

export type PocketSpeakFn = (
  language: SpeechLanguage,
  text: string,
  voice: string,
  opts?: { signal?: AbortSignal },
) => Promise<ReadableStream<Uint8Array>>;

export type PocketTts = {
  /** The languages it has a server for. */
  languages: SpeechLanguage[];
  /** `voice` is a Pocket TTS voice id (`pocket:eve`). */
  speak: PocketSpeakFn;
};

/**
 * Pocket TTS on the servers in `urls`, or undefined when there are none. One request at a time per
 * server, held until its last byte: each holds one model, and the next piece of a reply is only asked
 * for once the last has arrived, so this only orders two listeners.
 */
export function pocketTts(urls: Partial<Record<SpeechLanguage, string>>, fetcher: typeof fetch = fetch): PocketTts | undefined {
  const languages = (['english', 'french'] as const).filter((l) => urls[l]);
  if (!languages.length) return undefined;
  const turns = new Map(languages.map((l) => [l, lock()]));
  return {
    languages,
    async speak(language, text, voice, opts = {}) {
      const url = urls[language];
      const name = voice.startsWith(POCKET_PREFIX) ? voice.slice(POCKET_PREFIX.length) : '';
      if (!url || !CATALOG[language].includes(name)) throw new Error(`No Pocket TTS voice ${voice} for ${language}.`);
      const release = await turns.get(language)!();
      try {
        const form = new FormData();
        form.set('text', text);
        form.set('voice_url', name);
        const res = await fetcher(`${url.replace(/\/+$/, '')}/tts`, { method: 'POST', body: form, signal: opts.signal });
        if (!res.ok || !res.body) throw new Error(`Pocket TTS answered ${res.status}.`);
        return releaseWhenDone(res.body, release);
      } catch (err) {
        release();
        throw err;
      }
    },
  };
}

/** Waits for the turn before it; the returned function, called once (more calls do nothing), passes it on. */
function lock(): () => Promise<() => void> {
  let tail = Promise.resolve();
  return () => {
    let pass!: () => void;
    const mine = new Promise<void>((resolve) => (pass = resolve));
    const ready = tail;
    tail = tail.then(() => mine);
    return ready.then(() => {
      let passed = false;
      return () => {
        if (passed) return;
        passed = true;
        pass();
      };
    });
  };
}
