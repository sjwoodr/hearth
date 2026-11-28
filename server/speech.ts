// Reading aloud (README "Listen"): a reply, or a word from the lookup popup, spoken in the voices each
// user picks, one for English and one for French, from two engines: the speech model in Ollama
// (HEARTH_SPEECH_MODEL) and Pocket TTS on the CPU (pocket-tts.ts), whose voice ids start `pocket:`. The
// audio streams to the browser as it's made and is never stored; the only thing kept is the user's choice
// of voices.
import type { Hono } from 'hono';
import { MAX_SPEECH_CHARS, SPEECH_LANGUAGES, speechLanguage, type SpeechLanguage } from '../shared/speech.ts';
import type { DB } from './db.ts';
import type { SpeakFn } from './ollama.ts';
import { POCKET_PREFIX, pocketVoices, type PocketTts } from './pocket-tts.ts';
import type { SessionUser } from './sessions.ts';

type Env = { Variables: { user: SessionUser } };

export type SpeechDeps = {
  /** The speech model, if there is one. */
  speak?: SpeakFn;
  /** The speech model's voices, or undefined if it can't speak (none, not pulled, Ollama unreachable). */
  voices: () => Promise<string[] | undefined>;
  /** Each language's voice until a user picks one (HEARTH_SPEECH_VOICE_ENGLISH, _FRENCH). */
  defaultVoices: Voices;
  /** Pocket TTS, if it has a server for either language. */
  pocket?: PocketTts;
};

type Voices = Record<SpeechLanguage, string>;

const VOICES_KEPT_MS = 10 * 60 * 1000;
const NO_VOICES_KEPT_MS = 30 * 1000;

/**
 * `load` asked at most once per 10 minutes (every page load asks for the voices), and a failure
 * retried after 30 seconds, so a speech model pulled later shows up without a restart.
 */
export function cachedVoices(load: () => Promise<string[] | undefined>, now = Date.now): () => Promise<string[] | undefined> {
  let kept: { voices: string[] | undefined; until: number } | undefined;
  let asking: Promise<string[] | undefined> | undefined;
  return async () => {
    if (kept && now() < kept.until) return kept.voices;
    asking ??= load()
      .catch(() => undefined)
      .then((voices) => {
        kept = { voices, until: now() + (voices ? VOICES_KEPT_MS : NO_VOICES_KEPT_MS) };
        asking = undefined;
        return voices;
      });
    return asking;
  };
}

export function savedVoices(db: DB, userId: number): Record<SpeechLanguage, string | null> {
  const row = db.prepare('SELECT english_voice, french_voice FROM users WHERE id = ?').get(userId) as
    | { english_voice: string | null; french_voice: string | null }
    | undefined;
  return { english: row?.english_voice ?? null, french: row?.french_voice ?? null };
}

// Fixed column names, so nothing from a request is ever put into the SQL.
const COLUMN: Record<SpeechLanguage, string> = { english: 'english_voice', french: 'french_voice' };

export function saveVoice(db: DB, userId: number, language: SpeechLanguage, voice: string): void {
  db.prepare(`UPDATE users SET ${COLUMN[language]} = ? WHERE id = ?`).run(voice, userId);
}

const isLanguage = (value: unknown): value is SpeechLanguage => SPEECH_LANGUAGES.some((l) => l === value);

const NOT_AVAILABLE = "Reading aloud isn't available right now: no speech engine answered.";

/** Every voice for each language: the speech model's (any language), then Pocket TTS's where it has a server. */
export type VoiceLists = Record<SpeechLanguage, string[]>;

export function registerSpeechRoutes(api: Hono<Env>, db: DB, deps: SpeechDeps | undefined): void {
  if (!deps) return;
  const { pocket } = deps;
  // undefined when nothing can speak; a language with no voice at all can't be read.
  const voiceLists = async (): Promise<{ model: string[]; lists: VoiceLists } | undefined> => {
    const model = (await deps.voices()) ?? [];
    const of = (language: SpeechLanguage) => [...model, ...(pocket?.languages.includes(language) ? pocketVoices(language) : [])];
    const lists = { english: of('english'), french: of('french') };
    return lists.english.length && lists.french.length ? { model, lists } : undefined;
  };
  // A default that isn't listed falls back to the language's first voice, and a saved voice that's gone
  // (the model swapped, Pocket TTS turned off) to the default.
  const defaultsFor = (lists: VoiceLists): Voices => {
    const usable = (language: SpeechLanguage) => {
      const voice = deps.defaultVoices[language];
      return lists[language].includes(voice) ? voice : lists[language][0]!;
    };
    return { english: usable('english'), french: usable('french') };
  };
  const chosenFor = (userId: number, lists: VoiceLists): Voices => {
    const saved = savedVoices(db, userId);
    const defaults = defaultsFor(lists);
    const usable = (language: SpeechLanguage) => {
      const voice = saved[language];
      return voice && lists[language].includes(voice) ? voice : defaults[language];
    };
    return { english: usable('english'), french: usable('french') };
  };

  api.get('/voices', async (c) => {
    const found = await voiceLists();
    if (!found) return c.json({ error: NOT_AVAILABLE }, 503);
    const { model, lists } = found;
    // `voices` is the speech model's list, for a page loaded before Pocket TTS came in.
    return c.json({ voices: model, byLanguage: lists, chosen: chosenFor(c.get('user').id, lists), defaults: defaultsFor(lists) });
  });

  api.put('/voice', async (c) => {
    const body = await c.req.json().catch(() => null);
    const found = await voiceLists();
    if (!found) return c.json({ error: NOT_AVAILABLE }, 503);
    const language: unknown = body?.language;
    if (!isLanguage(language)) return c.json({ error: 'Pick a voice for English or for French.' }, 400);
    if (typeof body.voice !== 'string' || !found.lists[language].includes(body.voice)) {
      return c.json({ error: 'Pick one of the voices listed.' }, 400);
    }
    saveVoice(db, c.get('user').id, language, body.voice);
    return c.json({ language, voice: body.voice });
  });

  // The text never goes in a log: it is a reply, or a word from one.
  api.post('/speech', async (c) => {
    const body = await c.req.json().catch(() => null);
    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    if (!/[\p{L}\p{N}]/u.test(text) || text.length > MAX_SPEECH_CHARS) {
      return c.json({ error: `Send 1-${MAX_SPEECH_CHARS} characters of text.` }, 400);
    }
    const found = await voiceLists();
    if (!found) return c.json({ error: NOT_AVAILABLE }, 503);
    const user = c.get('user');
    // The client says each piece's language; a page from before that, or none, goes by the text.
    const asked: unknown = body.language;
    const language: SpeechLanguage = isLanguage(asked) ? asked : (speechLanguage(text) ?? 'english');
    // Without a voice, the user's for that language.
    const voice = body.voice === undefined ? chosenFor(user.id, found.lists)[language] : body.voice;
    if (typeof voice !== 'string' || !found.lists[language].includes(voice)) return c.json({ error: 'Pick one of the voices listed.' }, 400);
    try {
      const signal = c.req.raw.signal;
      const audio = voice.startsWith(POCKET_PREFIX)
        ? await pocket!.speak(language, text, voice, { signal })
        : await deps.speak!(text, voice, { userId: user.id, signal });
      return c.body(audio, 200, { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store' });
    } catch (err) {
      if (!c.req.raw.signal.aborted) console.error('speech: reading aloud failed:', err instanceof Error ? err.message : err);
      return c.json({ error: "Couldn't read that aloud." }, 502);
    }
  });
}
