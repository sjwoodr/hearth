import type { SpeechLanguage } from '../../shared/speech.ts';
import type { MemoryProgress } from '../../shared/memory-progress.ts';
import type { Drawing, DrawingRole, DrawTier, EditSource, Shape, Tier } from '../../shared/drawing.ts';
import type { Effort } from '../../shared/think-effort.ts';

export class ApiError extends Error {
  status: number;
  retryAfterSeconds?: number;
  /** The rest of the answer, for refusals that say more (a locked chat locked again, a PIN that needs the current one). */
  data: Record<string, unknown>;
  constructor(status: number, message: string, retryAfterSeconds?: number, data: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
    this.data = data;
  }
}

/** A refusal saying the locked chats' key the page holds is no good any more (server/chat.ts): ask for the PIN again. */
export const isLockedAgain = (err: unknown) => err instanceof ApiError && err.status === 403 && err.data.locked === true;

/** The model every answer says is in use (X-Hearth-Model): an admin can switch it for everyone. */
export type ModelHeader = { model: string; isDefault: boolean };
const modelListeners = new Set<(m: ModelHeader) => void>();
/** Calls `listener` with the model each response reports; returns the unsubscribe. */
export function onModelHeader(listener: (m: ModelHeader) => void): () => void {
  modelListeners.add(listener);
  return () => modelListeners.delete(listener);
}

/** An admin's pause on every model call (X-Hearth-Paused on every answer): when it ends, or null for none. */
const pauseListeners = new Set<(until: string | null) => void>();
/** Calls `listener` with the pause each response reports; returns the unsubscribe. */
export function onPauseHeader(listener: (until: string | null) => void): () => void {
  pauseListeners.add(listener);
  return () => pauseListeners.delete(listener);
}

/** The build this page is, and the server's from X-Hearth-Version on every answer: `sha-<short>`, or `dev`. */
export const PAGE_VERSION = __HEARTH_VERSION__;
const versionListeners = new Set<(version: string) => void>();
/** Calls `listener` with the server build each response reports; returns the unsubscribe. */
export function onServerVersion(listener: (version: string) => void): () => void {
  versionListeners.add(listener);
  return () => versionListeners.delete(listener);
}

async function send(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
  // Non-GET requests are always JSON. With no Content-Type, Hono's csrf() treats the request
  // as a form post and checks Origin, which fails for any LAN name other than HEARTH_ORIGIN.
  const isRead = method === 'GET';
  const res = await fetch(path, {
    method,
    headers: isRead ? undefined : { 'Content-Type': 'application/json' },
    body: isRead ? undefined : JSON.stringify(body ?? {}),
    signal,
  });
  const model = res.headers.get('X-Hearth-Model');
  if (model) for (const listener of modelListeners) listener({ model, isDefault: res.headers.get('X-Hearth-Model-Default') === '1' });
  // Only signed-in answers carry it ("0" when there's no pause); the rest say nothing either way.
  const paused = res.headers.get('X-Hearth-Paused');
  if (paused !== null) for (const listener of pauseListeners) listener(paused === '0' ? null : paused);
  const version = res.headers.get('X-Hearth-Version');
  if (version) for (const listener of versionListeners) listener(version);
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new ApiError(res.status, data.error ?? `Request failed (${res.status})`, data.retryAfterSeconds, data);
  }
  return res;
}

const request = async <T,>(method: string, path: string, body?: unknown): Promise<T> =>
  (await send(method, path, body)).json() as Promise<T>;

/** `name` is the display name, or the username when none is set. An admin can switch the model. */
export type WordMeaning = { translation: string; note: string };
/**
 * Reading aloud: the voices for each language (the speech model's, then Pocket TTS's `pocket:` ones), and
 * this user's and the server's choice for each. `voices` is the speech model's alone.
 */
export type Voices = {
  voices: string[];
  byLanguage?: Record<SpeechLanguage, string[]>;
  chosen: Record<SpeechLanguage, string>;
  defaults: Record<SpeechLanguage, string>;
};
/**
 * This user's own settings (server/user-settings.ts); `privateLock`: a PIN is set, so private chats lock; `lockedChats`:
 * whether locked chats are off on this server, need the PIN set (again), or are ready.
 */
export type UserSettings = {
  speechRates: Record<SpeechLanguage, number>;
  showTimes: boolean;
  /** Admins' debug view: the model's slot under each reply that streams in. */
  showSlots?: boolean;
  privateLock?: boolean;
  lockedChats?: LockedStatus;
};
export type LockedStatus = 'off' | 'setup' | 'ready';
/** A try at unlocking a private chat (server/private-lock.ts): a wrong one says how many are left. */
export type UnlockResult = { unlocked: boolean; triesLeft?: number };
/** A try at unlocking locked chats: their key when it's right. */
export type LockedUnlockResult = UnlockResult & { key?: string };
/** A locked chat in the list (typing "locked" in Search chats): its title only when the page holds the key. */
export type LockedChatItem = { id: number; title?: string | null; created_at: string; updated_at: string };
/** What the PIN routes answer: whether a PIN is set, and what that means for locked chats. */
export type PinResult = { privateLock: boolean; lockedChats?: LockedStatus };
/** A change to them: any of the languages' speeds, show times, or show slots. */
export type SettingsChange = { speechRates?: Partial<Record<SpeechLanguage, number>>; showTimes?: boolean; showSlots?: boolean };
export type Me = {
  username: string;
  name: string;
  role?: 'user' | 'admin';
  isAdmin?: boolean;
  /** What this user calls their assistant (their persona's name, else the server's default). */
  assistantName?: string;
  /** The word that lists locked chats when typed alone in Search chats (shared/locked-word.ts). */
  lockedWord?: string;
  settings?: UserSettings;
  /** Whether their Draw button works: a server draws pictures and at least one tier is theirs. */
  canDraw?: boolean;
  /** The tiers their card offers (Fast, Hi-Res), each with its model's name; none when they can't draw. */
  drawTiers?: DrawTier[];
  /** The model that changes a picture (the card's Change it), when they may: its name. */
  drawEdit?: string;
};
/** A chat model Ollama has; `capabilities` from Ollama (vision, thinking, tools). */
/** `aliases`: other tags of the same weights, shown once. */
export type ModelInfo = { name: string; size: number; parameterSize?: string; quantization?: string; capabilities: string[]; aliases?: string[] };
export type ActiveModel = { model: string; default: string; isDefault: boolean; since?: string; by?: string; lastUsed?: string };
/**
 * What an admin sets for drawing (server/drawing.ts): the catalog to pick from (`edits`: it can change a picture), and
 * the model and users of each tier and of Changes (the model behind the card's Change it).
 */
export type DrawingTiers = {
  catalog: { id: string; label: string; review: boolean; edits?: boolean }[];
  tiers: Record<DrawingRole, { model: string | null; users: 'admins' | 'everyone' }>;
};
export type DrawingTierChange = Partial<Record<DrawingRole, { model?: string | null; users?: 'admins' | 'everyone' }>>;
/** An admin's pause on every model call: until when, since when and who (ISO times). */
export type ModelPause = { until: string; since: string; by: string };
export type Conversation = { id: number; title: string | null; created_at: string; updated_at: string };
export type Source = { title: string; url: string };
/** A chat's unsummarized history (estimated tokens) against where it gets folded into the summary. */
export type ContextUse = { used: number; foldAt: number };
/** A pass that folded older messages into the chat's summary; the chat shows a line after `afterMessageId`. */
export type SummaryFold = { afterMessageId: number; folded: number };
/**
 * `image_count` images came with the message; `image_note` is hearth's description of them, once
 * written. `sources`: the pages a reply drew on, when it followed a web search.
 */
export type Message = {
  id: number;
  role: 'user' | 'assistant';
  content: string;
  image_count: number;
  image_note: string | null;
  sources: Source[] | null;
  /** The model saved its private notes while writing this reply. What they say never reaches the app. */
  notes_saved?: boolean;
  /** Sent with "[no extraction]", or the reply to one: kept out of memories, summary, titles and search. */
  no_extraction?: boolean;
  /** A reply's "Recalled" line: each earlier exchange of the chat it looked back on, and what it was shown of it. */
  recalled?: Recalled[];
  /** A reply's "Remembered" line: the memories recalled for it, as they read now. */
  remembered?: Remembered[];
  /** A chat's first reply: the "for now" memories that rode on it (they ride on every reply), as they read now. */
  for_now?: Remembered[];
  /** A reply that offered to draw a picture: the description, and what became of the card. The picture is never stored. */
  drawing?: Drawing | null;
  created_at: string;
};

/** A memory a reply drew on; `locked`: one of their locked memories, learned in a locked chat (its id is its own). */
export type Remembered = { id: number; content: string; locked?: true };
/** A locked memory as the Locked memories view lists it (server/locked-memories.ts). */
export type LockedMemory = {
  id: number;
  subject: 'user' | 'assistant';
  content: string;
  created_at: string;
  updated_at: string;
  /** The locked chat it was learned in, if any. */
  chat: number | null;
  until: string | null;
};
/**
 * An earlier exchange a reply looked back on: its first message, the message that matched best, and
 * what the model was shown of it (empty for replies from before that was kept).
 */
export type Recalled = { start: number; best: number; said: { role: 'user' | 'assistant'; text: string }[] };

/** A private chat's message as sent back with each new one. */
export type PrivateMessage = {
  role: 'user' | 'assistant';
  content: string;
  imageCount?: number;
  sources?: Source[] | null;
  at?: string;
  /** A reply that offered a picture, and what became of its card: the model reads it in later turns. */
  drawing?: Drawing | null;
};

export type SearchHit = {
  conversationId: number;
  title: string | null;
  messageId: number;
  role: 'user' | 'assistant';
  /** Matches are wrapped in \u0002 … \u0003. */
  snippet: string;
  created_at: string;
};

export type MemoryKind = 'profile' | 'fact';
/** Who a memory is about: the user, or their assistant (what they established about it in chats). */
export type MemorySubject = 'user' | 'assistant';
export type Memory = {
  id: number;
  kind: MemoryKind;
  subject: MemorySubject;
  content: string;
  source_conversation_id: number | null;
  created_at: string;
  updated_at: string;
  /** A "for now" memory's last day (YYYY-MM-DD; shared/for-now.ts), or null for a lasting one. */
  until: string | null;
  /** The last day of an ended "for now" memory waiting under "Ended" (keep, edit or forget), or null. */
  ended_on: string | null;
};

/** Who the user's assistant is: the name it answers to ('' for the server's `defaultName`) and their description of it. */
export type Persona = {
  name: string;
  about: string;
  updated_at: string | null;
  defaultName: string;
  history: { id: number; name: string; about: string; saved_at: string }[];
  /** hearth's own instructions with this assistant's name filled in: shown, never edited here. */
  instructions: string;
};

export type StreamEvent =
  /** `effort` and `budget`: how hard a thinking reply may think, and its cap in reasoning tokens. */
  | {
      type: 'start';
      userMessageId?: number;
      /** The message being answered was sent with "[no extraction]": so is this reply. */
      noExtraction?: boolean;
      model?: string;
      think?: boolean;
      effort?: Effort;
      budget?: number;
      reason?: string;
    }
  | { type: 'queued' }
  /** Ollama had unloaded the model; this reply waits while it loads (~15 s). */
  | { type: 'loading' }
  | { type: 'thinking'; tokens: number }
  | { type: 'title'; title: string }
  | { type: 'delta'; text: string }
  | { type: 'searching'; query: string }
  /** The model saved its private notes for this chat; carries nothing else, by design. */
  | { type: 'notes' }
  /** What the reply drew on: earlier exchanges of this chat it looked back on, and memories recalled for it. */
  | { type: 'recall'; recalled: Recalled[]; remembered: Remembered[]; for_now?: Remembered[] }
  /** The model asked to search for `query`; the reply waits for answerSearch. */
  | { type: 'search'; query: string }
  /** The model offered to draw a picture: the reply carries a card with its description (and, to change one, which and how). */
  | { type: 'drawing'; prompt: string; shape: Shape; edit?: EditSource; change?: string }
  /** No `messageId` in a private chat: nothing was saved. */
  | { type: 'done'; messageId?: number; selfCorrected?: boolean; sources?: Source[]; context?: ContextUse; folds?: SummaryFold[] }
  | { type: 'stopped'; messageId?: number }
  | { type: 'error'; error: string }
  /** Admins with Show slots on (server/busy.ts): the slot a model call got, why, and how long it waited. */
  | ({ type: 'slot' } & SlotInfo)
  /** Admins with Show slots on: Ollama's timings for one model call (a cached prompt reads fast). */
  | ({ type: 'stats' } & ReplyStats);

/** The slot a model call ran on (none when Ollama picks), why it got that one, and its wait. */
export type SlotInfo = { slot?: number; why?: 'yours' | 'free' | 'moved' | 'lapsed' | 'overflow' | 'aside' | 'background'; waitedMs: number };
/** Ollama's numbers for one model call: the prompt it read and what it wrote. */
export type ReplyStats = { promptTokens: number; promptMs: number; outputTokens: number; outputMs: number };
/** A reply's debug view: each of its model calls, in order. */
export type SlotDebug = { slots: SlotInfo[]; stats: ReplyStats[] };

/** Where a picture being drawn has got to (the image server's job, server/drawing.ts). */
export type DrawProgress =
  | { stage: 'queued'; position?: number }
  | { stage: 'loading' }
  | { stage: 'preparing' }
  | { stage: 'drawing'; step: number; steps: number }
  | { stage: 'finishing' };
/** One picture being drawn (api.draw): its seed and size, how it's getting on, then the PNG (base64) or why not. */
export type DrawEvent =
  // A kept run's (one that names a `run`) also says what's drawn, for a page that comes back to it knowing only its id.
  | { type: 'start'; seed: number; width: number; height: number; prompt?: string; shape?: Shape; tier?: Tier; comment?: boolean }
  // The main image server is off, so the slower backup is drawing it.
  | { type: 'backup' }
  | ({ type: 'progress' } & DrawProgress)
  | { type: 'working' }
  | { type: 'done'; image: string; seed: number; width: number; height: number; tier?: Tier; loras?: string[]; edited?: boolean; extra?: number }
  // After the picture: the model's comment as it writes it (when the card asked), then what it saw and said, in full.
  | { type: 'comment'; text: string }
  | { type: 'seen'; seen?: string; comment?: string }
  | { type: 'error'; error: string }
  // The last line of a picture's stream: nothing more is coming (a stream cut before it dropped).
  | { type: 'end' };

/** Yields a reply's stream events as they arrive. */
async function* readEvents<T = StreamEvent>(res: Response): AsyncGenerator<T> {
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    let newline: number;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.trim()) yield JSON.parse(line) as T;
    }
  }
}

export const api = {
  me: () => request<Me>('GET', '/api/me'),
  login: (username: string, password: string) => request<Me>('POST', '/api/login', { username, password }),
  logout: () => request<{ ok: true }>('POST', '/api/logout'),
  conversations: () => request<Conversation[]>('GET', '/api/conversations'),
  createConversation: () => request<Conversation>('POST', '/api/conversations'),
  conversation: (id: number) =>
    request<{ conversation: Conversation; messages: Message[]; pendingSearch: { query: string } | null; replying: boolean; context: ContextUse; folds: SummaryFold[] }>(
      'GET',
      `/api/conversations/${id}`,
    ),
  /** `auto`: the title is hearth's suggestion, kept as it was, so hearth may retitle the chat later. */
  renameConversation: (id: number, title: string, auto = false) => request('PATCH', `/api/conversations/${id}`, { title, auto }),
  /** Deletes one of the user's messages, and the reply right after it with `withReply`; the ids deleted. */
  deleteMessage: (conversationId: number, messageId: number, withReply: boolean) =>
    request<{ deleted: number[] }>('DELETE', `/api/conversations/${conversationId}/messages/${messageId}${withReply ? '?withReply=1' : ''}`),
  /** A model-written title for the whole chat, for the rename box, other than `avoid`; nothing is saved. */
  suggestTitle: async (id: number, avoid: string[], signal: AbortSignal) =>
    (await send('POST', `/api/conversations/${id}/title-suggestion`, { avoid }, signal)).json() as Promise<{ title: string }>,
  deleteConversation: (id: number) => request('DELETE', `/api/conversations/${id}`),
  /**
   * `images`: data URLs, sent once and never stored. `think`: true always thinks, false never,
   * "auto" lets the server decide per message. `effort`: how hard to think when it does.
   */
  sendMessage: async function* (
    conversationId: number,
    content: string,
    images: string[],
    think: boolean | 'auto',
    effort: Effort,
    signal: AbortSignal,
  ) {
    yield* readEvents(await send('POST', `/api/conversations/${conversationId}/messages`, { content, images, think, effort }, signal));
  },
  retry: async function* (conversationId: number, think: boolean | 'auto', effort: Effort, signal: AbortSignal) {
    yield* readEvents(await send('POST', `/api/conversations/${conversationId}/retry`, { think, effort }, signal));
  },
  /** Stops the reply being written in that chat. Closing the connection doesn't: the reply carries on. */
  stop: (conversationId: number) => request<{ stopped: boolean }>('POST', `/api/conversations/${conversationId}/stop`),
  /** The user's answer to a search card: only `approve: true` runs the search. */
  answerSearch: async function* (conversationId: number, approve: boolean, signal: AbortSignal) {
    yield* readEvents(await send('POST', `/api/conversations/${conversationId}/search`, { approve }, signal));
  },
  /**
   * A private chat: the whole chat goes with each message, since the server keeps none of it.
   * `images` belong to the last message (sent again for a retry); earlier ones are gone.
   */
  privateMessage: async function* (
    chatId: string,
    messages: PrivateMessage[],
    images: string[],
    think: boolean | 'auto',
    effort: Effort,
    signal: AbortSignal,
  ) {
    yield* readEvents(await send('POST', `/api/private/${chatId}/messages`, { messages, images, think, effort }, signal));
  },
  privateSearch: async function* (chatId: string, approve: boolean, signal: AbortSignal) {
    yield* readEvents(await send('POST', `/api/private/${chatId}/search`, { approve }, signal));
  },
  privateStop: (chatId: string) => request<{ stopped: boolean }>('POST', `/api/private/${chatId}/stop`),
  /** Ends a private chat on the server: stops its reply and drops a waiting search. */
  endPrivate: (chatId: string) => request('DELETE', `/api/private/${chatId}`),
  search: (q: string) => request<SearchHit[]>('GET', `/api/search?q=${encodeURIComponent(q)}`),
  memories: () => request<Memory[]>('GET', '/api/memories'),
  addMemory: (kind: MemoryKind, content: string, subject: MemorySubject = 'user', until: string | null = null) =>
    request<Memory>('POST', '/api/memories', { kind, content, subject, until }),
  updateMemory: (
    id: number,
    change: { kind?: MemoryKind; content?: string; subject?: MemorySubject; until?: string | null; ended_on?: null },
  ) =>
    request<Memory>('PATCH', `/api/memories/${id}`, change),
  persona: () => request<Persona>('GET', '/api/persona'),
  savePersona: (name: string, about: string) => request<Persona>('PUT', '/api/persona', { name, about }),
  restorePersona: (id: number) => request<Persona>('POST', '/api/persona/restore', { id }),
  forgetPersonaVersion: (id: number) => request<Persona>('DELETE', `/api/persona/history/${id}`),
  deleteMemory: (id: number) => request('DELETE', `/api/memories/${id}`),
  /** Admin only: the chat models Ollama has, and the one in use. */
  models: () => request<{ active: ActiveModel; models: ModelInfo[]; pause: ModelPause | null }>('GET', '/api/models'),
  setModel: (model: string) => request<{ active: ActiveModel }>('PUT', '/api/model', { model }),
  resetModel: () => request<{ active: ActiveModel }>('DELETE', '/api/model'),
  /** Admin only: pause every model call for `minutes` (hearth's models are unloaded), or end the pause. */
  pauseModels: (minutes: number) => request<{ pause: ModelPause }>('PUT', '/api/model/pause', { minutes }),
  resumeModels: () => request<{ pause: null }>('DELETE', '/api/model/pause'),
  /** Admin only: the card's tiers and the catalog (404 with no image server); a change applies to everyone. */
  drawingTiers: () => request<DrawingTiers>('GET', '/api/drawing/tiers'),
  setDrawingTiers: (change: DrawingTierChange) => request<DrawingTiers>('PUT', '/api/drawing/tiers', change),
  /** What a tapped word or selected phrase means in its sentence. */
  lookupWord: (text: string, sentence: string) => request<WordMeaning>('POST', '/api/word', { text, sentence }),
  /** The speech model's voices and this user's; fails (503, or 404 when it's off) if nothing can read aloud. */
  voices: () => request<Voices>('GET', '/api/voices'),
  setVoice: (language: SpeechLanguage, voice: string) => request<{ language: SpeechLanguage; voice: string }>('PUT', '/api/voice', { language, voice }),
  /** `text` read aloud: a 16-bit PCM WAV, streamed as the model makes it (its length fields are placeholders). */
  speech: (text: string, voice: string, language: SpeechLanguage, signal: AbortSignal) => send('POST', '/api/speech', { text, voice, language }, signal),
  saveSettings: (patch: SettingsChange) => request<UserSettings>('PUT', '/api/settings', patch),
  /** `currentPin`: needed only when the server asks (an admin reset the password since the locked chats' key was made). */
  setPrivatePin: (pin: string, password: string, currentPin?: string) =>
    request<PinResult>('PUT', '/api/private-lock', { pin, password, ...(currentPin ? { currentPin } : {}) }),
  /** `deleteLockedChats`: turn it off even though locked chats need it, deleting them. */
  removePrivatePin: (password: string, deleteLockedChats = false) =>
    request<PinResult>('DELETE', '/api/private-lock', { password, ...(deleteLockedChats ? { deleteLockedChats } : {}) }),
  unlockPrivate: (secret: { pin: string } | { password: string }) => request<UnlockResult>('POST', '/api/private-lock/unlock', secret),

  // Locked chats (server/locked-chats.ts): every request but stop carries the key, in the body, never in the URL.
  unlockLocked: (secret: { pin: string } | { password: string }) => request<LockedUnlockResult>('POST', '/api/locked/unlock', secret),
  lockedList: (key: string | null) => request<LockedChatItem[]>('POST', '/api/locked/list', key ? { key } : {}),
  /** A new locked chat: empty, or from a private chat's messages. */
  lockedCreate: (key: string, messages?: PrivateMessage[]) =>
    request<{ id: number; title: string | null }>('POST', '/api/locked', { key, ...(messages ? { messages } : {}) }),
  lockedOpen: (id: number, key: string) =>
    request<{
      id: number;
      title: string | null;
      messages: Message[];
      pendingSearch: { query: string } | null;
      replying: boolean;
      context: ContextUse;
      folds: SummaryFold[];
      memories: MemoryProgress | null;
    }>('POST', `/api/locked/${id}/open`, { key }),
  /** How far a locked chat has been read for memories. */
  lockedMemoryProgress: (id: number, key: string) =>
    request<{ memories: MemoryProgress | null }>('POST', `/api/locked/${id}/memory-progress`, { key }),
  lockedMessage: async function* (id: number, key: string, content: string, images: string[], think: boolean | 'auto', effort: Effort, signal: AbortSignal) {
    yield* readEvents(await send('POST', `/api/locked/${id}/messages`, { key, content, images, think, effort }, signal));
  },
  /** `images`: the question's, sent again if this page still has them (they were never kept). */
  lockedRetry: async function* (id: number, key: string, images: string[], think: boolean | 'auto', effort: Effort, signal: AbortSignal) {
    yield* readEvents(await send('POST', `/api/locked/${id}/retry`, { key, images, think, effort }, signal));
  },
  lockedSearch: async function* (id: number, key: string, approve: boolean, signal: AbortSignal) {
    yield* readEvents(await send('POST', `/api/locked/${id}/search`, { key, approve }, signal));
  },
  lockedStop: (id: number) => request<{ stopped: boolean }>('POST', `/api/locked/${id}/stop`),
  lockedSetDrawing: (id: number, key: string, messageId: number, drawing: Drawing) =>
    request<{ ok: true }>('POST', `/api/locked/${id}/drawing`, { key, messageId, drawing }),
  lockedDeleteMessage: (id: number, key: string, messageId: number, withReply: boolean) =>
    request<{ deleted: number[] }>('POST', `/api/locked/${id}/delete-message`, { key, messageId, withReply }),
  lockedDelete: (id: number, key: string) => request<{ ok: true }>('POST', `/api/locked/${id}/delete`, { key }),
  /** A title they gave a locked chat, sealed with it; nothing retitles it after that. */
  lockedRename: (id: number, key: string, title: string) => request<{ ok: true }>('POST', `/api/locked/${id}/title`, { key, title }),
  /** Their locked memories, newest-changed first: learned in locked chats, recalled only there. */
  lockedMemories: (key: string) => request<{ memories: LockedMemory[] }>('POST', '/api/locked-memories', { key }),
  lockedMemoryEdit: (id: number, key: string, content: string) =>
    request<{ memories: LockedMemory[] }>('POST', `/api/locked-memories/${id}`, { key, content }),
  lockedMemoryForget: (id: number, key: string) => request<{ memories: LockedMemory[] }>('POST', `/api/locked-memories/${id}/forget`, { key }),
  /** A model-written title for a locked chat, for its rename box, other than `avoid`; nothing is saved. */
  lockedSuggestTitle: async (id: number, key: string, avoid: string[], signal: AbortSignal) =>
    (await send('POST', `/api/locked/${id}/title-suggestion`, { key, avoid }, signal)).json() as Promise<{ title: string }>,
  /** Draws a picture from `prompt`; with `messageId` the reply's card records it (and its seed), never the picture. */
  /** `source` and `change`: change that picture (base64 PNG or JPEG) with Fast's model instead of drawing the description. `loras`: the tier's LoRAs ticked on the card. */
  async *draw(
    body: { prompt: string; shape: Shape; tier?: Tier; messageId?: number; seed?: number; source?: string; change?: string; comment?: boolean; loras?: string[]; extra?: number | 'new'; after?: number; run?: string },
    signal?: AbortSignal,
  ) {
    yield* readEvents<DrawEvent>(await send('POST', '/api/drawing', body, signal));
  },
  /** A picture's events again from `from` on, after the connection dropped (`run`: the id its draw named). 404 once it's gone. */
  async *drawResume(run: string, from: number, signal?: AbortSignal) {
    yield* readEvents<DrawEvent>(await send('POST', '/api/drawing/resume', { run, from }, signal));
  },
  /** Stop on a picture whose draw named a run: closing the request no longer cancels it. */
  drawStop: (run: string) => request<{ ok: true }>('POST', '/api/drawing/stop', { run }),
  /** "No thanks" on a reply's card. */
  declineDrawing: (messageId: number) => request<{ ok: true }>('POST', '/api/drawing/decline', { messageId }),
};
