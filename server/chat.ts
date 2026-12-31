import { job, replies, replyFirstTokenSeconds, replySeconds, searches as searchCount, thinkingTokens } from './metrics.ts';
import type { Context, Hono } from 'hono';
import { stream } from 'hono/streaming';
import { ActiveReplies } from './active-replies.ts';
import { getNotes, notesForPrompt, notesFromCall, NOTES_INSTRUCTIONS, PrivateNotes, SAVE_NOTES_TOOL, savedInTurn, saveNotes } from './chat-notes.ts';
import {
  DRAW_PICTURE_TOOL,
  DRAWING_INSTRUCTIONS,
  DRAWING_OFF,
  DRAWING_SHOWN,
  drawingFromCall,
  drawingInTurn,
  withDrawing,
  laterPictures,
  afterPictures,
  editNote,
  readDrawing,
  type DrawingRequest,
  type DrawingService,
} from './drawing.ts';
import { isSeed, isTier } from '../shared/drawing.ts';
import {
  emptyLockedBody,
  keptDrewOn,
  lockedContextUse,
  lockedMessagesForPage,
  lockedTitleLines,
  sqliteNow,
  withMessage,
  type LockedBody,
  type LockedStore,
} from './locked-chats.ts';
import { estimateTokens, fitHistory } from './context.ts';
import { EARLIER_WORDS_TOKENS, earlierWords } from './earlier-words.ts';
import { pauseNote, sentAt, timeNote } from './pause.ts';
import { comingUpNote } from './coming-up.ts';
import { assistantNameFor } from './persona.ts';
import { titleLines } from './retitle.ts';
import { contextUse, listFolds } from './summarize.ts';
import {
  addMessage,
  createConversation,
  deleteConversation,
  deleteMessage,
  isNoExtraction,
  getContextState,
  getConversation,
  listConversations,
  listMessages,
  renameConversation,
  setAutoTitle,
  titleFrom,
} from './conversations.ts';
import { isPreempted } from './busy.ts';
import { userSettings } from './user-settings.ts';
import { describeWaitingImages, parseImages, PendingImages, withImageText } from './images.ts';
import { plainSymbols } from '../shared/plain-symbols.ts';
import { SELF_CORRECTION, shouldThink, type ReplyDecision } from './think-router.ts';
import type { ModelChoice } from './active-model.ts';
import type { ModelPause } from './model-pause.ts';
import type { ModelInfo } from './ollama.ts';
import { isEffort, type Effort } from '../shared/think-effort.ts';
import type { DB } from './db.ts';
import { MAX_MEMORY_CHARS, type LockedFact, type MemorySections } from './memories.ts';
import { cleanMemoryText, forPage, lockedFacts, memoryProgress, rewritten } from './locked-memories.ts';
import type { ChatFn, ChatMessage, EmbedFn, ReplyStats, ToolCall } from './ollama.ts';
import type { SlotInfo } from './busy.ts';
import { parsePrivateHistory, PRIVATE_CHAT_ID, PrivateSearches, privateTimes } from './private-chat.ts';
import { parseNoExtraction } from '../shared/no-extraction.ts';
import { searchMessages } from './search.ts';
import type { SessionUser } from './sessions.ts';
import {
  declinedTurn,
  MAX_SEARCHES_PER_TURN,
  PendingSearches,
  withTodaysDate,
  type ImageRef,
  type PendingSearch,
  SEARCH_RESERVE,
  searchInstructions,
  searchQuery,
  searchTurn,
  WEB_SEARCH_TOOL,
  type SearchFn,
  type Source,
  type Turn,
  DREW_ON_NOTHING,
  type DrewOn,
} from './web-search.ts';
import { LOOKED_BACK_NOTHING, type LookedBack } from './lookback.ts';

export type ChatDeps = {
  db: DB;
  chat: ChatFn;
  /** The same job with thinking on, used when the client asks for it (the Think toggle). */
  thinkingChat?: ChatFn;
  /** The system prompt with `{{name}}` filled: each user's assistant can have its own name (persona.ts). */
  systemPrompt: (name: string) => string;
  /** The name an assistant answers to when its user hasn't given it one (HEARTH_ASSISTANT_NAME). */
  assistantName?: string;
  /** Tokens of the context window a prompt may fill (HEARTH_CONTEXT_BUDGET), the reply's room included. */
  contextBudget: number;
  /**
   * Tokens of the user's own messages from a long chat's folded part sent beside its summary (earlier-words.ts,
   * HEARTH_EARLIER_WORDS_TOKENS), on top of `contextBudget`; 0 for none. Default EARLIER_WORDS_TOKENS.
   */
  earlierWordsTokens?: number;
  /**
   * Memory for this user and message: a stable part for the system prompt, and facts recalled for this message.
   * `locked`: their locked memories, for a reply in a locked chat (locked-memories.ts).
   */
  memoryContext: (user: SessionUser, message: string, locked?: LockedFact[]) => Promise<MemorySections>;
  /** A long chat's earlier exchanges that match this message, from the part folded into its summary (lookback.ts); '' for none. */
  lookBack?: (user: SessionUser, conversationId: number, message: string) => Promise<LookedBack>;
  /** Each Think effort's cap on reasoning tokens; without them the thinking model uses its own default. */
  thinkingBudgets?: Record<Effort, number>;
  /** A model-written title for a chat's first exchange. */
  titleFor?: (userMessage: string, reply: string) => Promise<string | undefined>;
  /** A title for a whole chat on request, from the user's messages (retitle.ts `writeTitle`). */
  suggestTitle?: (userMessages: string[], signal?: AbortSignal, avoid?: string[]) => Promise<string | undefined>;
  /** Runs a describe request (images.ts) in the background and returns the description. */
  describeImages?: (messages: ChatMessage[]) => Promise<string>;
  /** Called after each saved reply, for background work such as summarizing long chats. */
  afterReply?: (conversationId: number) => void;
  /** The search engine behind the web_search tool; without it the model is never offered the tool. */
  webSearch?: SearchFn;
  /** The current time, for the date in the system prompt (tests pin it). */
  now?: () => Date;
  /** Whether the reply's model (the thinking one when `think`) is in Ollama's memory; undefined: can't tell. */
  modelLoaded?: (think: boolean) => Promise<boolean | undefined>;
  /** The model in use (an admin can switch it); replies record their use so an idle switch can revert. */
  modelChoice?: ModelChoice;
  /** What a model can do (Ollama's capabilities: vision, thinking, tools); undefined: can't tell. */
  modelCatalog?: { list(): Promise<ModelInfo[]>; capabilities(name: string): Promise<string[] | undefined> };
  /** An admin's pause on every model call (model-pause.ts): routes that call a model refuse while it lasts. */
  modelPause?: ModelPause;
  /** The image server behind draw_picture (drawing.ts); without it the model is never offered the tool. */
  drawing?: DrawingService;
  /** Locked chats (locked-chats.ts): sealed, saved chats; off when the store has no server secret. */
  locked?: LockedStore;
  /** Folds a long locked chat into its summary after a reply, with a copy of the key that came with it. */
  lockedSummaries?: (userId: number, chatId: number, key: Buffer) => void;
  /** Reads a locked chat for locked memories a little after a reply, with a copy of the key (locked-memories.ts). */
  lockedMemories?: ((userId: number, chatId: number, key: Buffer) => void) & { pending?: (userId: number, chatId: number) => boolean };
  /** Embeddings, for a locked memory changed on the page (its vectors); without it, recall embeds it each time. */
  embed?: EmbedFn;
};

/**
 * Sends `loading` when the model isn't in memory and the reply has shown nothing yet. The check runs
 * alongside the reply, never before it, so a loaded model costs nothing.
 */
function noticeLoading(loaded: Promise<boolean | undefined> | undefined, quiet: () => boolean, send: (event: object) => void) {
  void loaded?.then((isLoaded) => {
    if (isLoaded === false && quiet()) send({ type: 'loading' });
  });
}

// Context tokens held back for the reply itself.
const REPLY_RESERVE = 1024;
/** Times one reply may save notes and carry on: a plan, then a correction, then it must answer. */
const MAX_NOTE_ROUNDS = 2;
/** Context held back when thinking: the reasoning budget, plus roughly as much again when it's handed back as notes. */
export const thinkingReserve = (budget: number) => 2 * budget + 64;
const MAX_MESSAGE_CHARS = 16_000;
const MAX_TITLE_CHARS = 120;
/** A title the user gave a chat, trimmed, if it's 1 to MAX_TITLE_CHARS characters. */
const typedTitle = (value: unknown): string | undefined => {
  const title = typeof value === 'string' ? value.trim() : '';
  return title && title.length <= MAX_TITLE_CHARS ? title : undefined;
};
const badTitle = { error: `Title must be 1-${MAX_TITLE_CHARS} characters.` };
/** Earlier suggestions a Suggest request may ask the model to avoid (the newest are kept). */
const MAX_AVOID = 5;

type Env = { Variables: { user: SessionUser } };

/** Pages a reply drew on, as the model sees them in later turns. */
const withSources = (content: string, sources: Source[] | null) =>
  sources?.length ? `${content}\n\n[Sources: ${sources.map((s) => s.url).join(', ')}]` : content;

type ReplyOpts = {
  /** The stored message being answered (private chats have none). */
  userMessageId?: number;
  /** The chat's first message hearth may title it from: none if this one isn't it. */
  firstMessage?: string;
  /** The message being answered started with "[no extraction]": so is the reply (shared/no-extraction.ts). */
  noExtraction?: boolean;
  decision: ReplyDecision;
  /** Searches already asked for while answering this message. */
  searches?: number;
  /** Set when the user approved a search: the reply first waits for it (the turn promise). */
  searching?: string;
  /** False when the current model can't call tools, so web search isn't offered. */
  search?: boolean;
  /** True when the model can call tools, so it gets save_notes for its private notes (chat-notes.ts). */
  notes?: boolean;
  /** True when this user may draw and the model can call tools, so it gets draw_picture (drawing.ts). */
  drawing?: boolean;
  /** The model answering, for the client's notice when it changed. */
  model?: string;
};



const parseId = (value: string) => {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : undefined;
};

/**
 * The client's Think setting: true (always), false (never) or "auto", where the rules in
 * think-router.ts decide from the message and the reply before it. `effort` is how hard to think when
 * it does (On, or Auto deciding to); anything unknown is Medium.
 */
function decideThinking(
  setting: unknown,
  effortSetting: unknown,
  message: string,
  previousReply: string | undefined,
  hasImages: boolean,
): ReplyDecision {
  const effort = isEffort(effortSetting) ? effortSetting : 'medium';
  if (setting === true) return { think: true, auto: false, effort };
  if (setting === 'auto') return { ...shouldThink(message, previousReply, hasImages), auto: true, effort };
  return { think: false, auto: false };
}

// A waiting search is saved to the database, so its prompt loses any image bytes; each image
// message keeps a reference to the message it came from instead (`imageSource`, set by buildPrompt).
function withoutImages(prompt: ChatMessage[], imageSource: WeakMap<ChatMessage, number>) {
  const images: ImageRef[] = [];
  const stripped = prompt.map((message, index): ChatMessage => {
    if (!message.images?.length) return message;
    const { images: bytes, ...rest } = message;
    const messageId = imageSource.get(message);
    if (messageId === undefined) return { ...rest, content: withImageText(rest.content, bytes.length, null) };
    images.push({ index, messageId, count: bytes.length });
    return rest;
  });
  return { prompt: stripped, images };
}

// Puts a waiting search's images back for the model: the bytes if still in memory, else (after a
// restart, say) the description the background job wrote, or a note that they're gone.
function withImagesBack(
  pending: PendingSearch,
  held: { pendingImages: PendingImages; imageSource: WeakMap<ChatMessage, number>; notes: () => Map<number, string | null> },
): ChatMessage[] {
  if (pending.images.length === 0) return pending.prompt;
  const notes = held.notes();
  return pending.prompt.map((message, index) => {
    const ref = pending.images.find((r) => r.index === index);
    if (!ref) return message;
    const inMemory = held.pendingImages.get(ref.messageId);
    if (inMemory) {
      const restored: ChatMessage = { ...message, images: inMemory.images };
      held.imageSource.set(restored, ref.messageId);
      return restored;
    }
    return { ...message, content: withImageText(message.content, ref.count, notes.get(ref.messageId) ?? null) };
  });
}

export function registerChatRoutes(api: Hono<Env>, deps: ChatDeps): void {
  const { db, chat, systemPrompt, contextBudget, memoryContext } = deps;
  const earlierWordsTokens = deps.earlierWordsTokens ?? EARLIER_WORDS_TOKENS;
  const notFound = { error: 'Chat not found.' };
  const pendingImages = new PendingImages();
  const pendingSearches = new PendingSearches(db, deps.now);
  const privateSearches = new PrivateSearches(deps.now);
  const privateNotes = new PrivateNotes(deps.now);
  // Which message each image-carrying prompt message came from. A waiting search is saved without
  // image bytes (images are never stored), so this is how they're put back when it runs.
  const imageSource = new WeakMap<ChatMessage, number>();
  const replying = new ActiveReplies();
  const busy = { error: 'A reply is still being written in this chat. Wait for it, or stop it.' };

  api.get('/conversations', (c) => c.json(listConversations(db, c.get('user').id)));

  api.get('/search', (c) => c.json(searchMessages(db, c.get('user').id, (c.req.query('q') ?? '').slice(0, 200))));

  api.post('/conversations', (c) => c.json(createConversation(db, c.get('user').id), 201));

  api.get('/conversations/:id', (c) => {
    const userId = c.get('user').id;
    const id = parseId(c.req.param('id'));
    const conversation = id ? getConversation(db, userId, id) : undefined;
    if (!conversation) return c.json(notFound, 404);
    const search = pendingSearches.get(conversation.id, userId);
    return c.json({
      conversation,
      messages: listMessages(db, userId, conversation.id),
      pendingSearch: search ? { query: search.query } : null,
      replying: replying.running(conversation.id, userId),
      context: contextUse(db, conversation.id, contextBudget),
      folds: listFolds(db, conversation.id),
    });
  });

  api.patch('/conversations/:id', async (c) => {
    const body = await c.req.json().catch(() => null);
    const title = typedTitle(body?.title);
    if (!title) return c.json(badTitle, 400);
    const id = parseId(c.req.param('id'));
    // `auto`: the user kept hearth's suggestion unedited, so hearth may retitle the chat again later.
    if (!id || !renameConversation(db, c.get('user').id, id, title, body?.auto === true)) return c.json(notFound, 404);
    return c.json({ ok: true });
  });

  // A title written on request (Suggest, in the rename box): the retitler's prompt without its "does
  // the current one fit?" check, since asking means it doesn't. Nothing is saved here: the user sees
  // it in the box and saves it or not. Background priority, as for the word popup: a reply preempts it.
  api.post('/conversations/:id/title-suggestion', async (c) => {
    const id = parseId(c.req.param('id'));
    if (!id || !getConversation(db, c.get('user').id, id)) return c.json(notFound, 404);
    const body = await c.req.json().catch(() => null);
    return suggestion(c, () => titleLines(db, id), body?.avoid);
  });

  /**
   * Suggest's answer, for a stored or a locked chat: a title for what the user said (`said`, read only once the
   * model is there to ask), other than the titles the box already showed (`avoid`).
   */
  async function suggestion(c: Context<Env>, said: () => string[], avoid: unknown): Promise<Response> {
    if (!deps.suggestTitle) return c.json({ error: "Suggestions aren't available." }, 503);
    const lines = said();
    if (lines.length === 0) return c.json({ error: 'Nothing to name yet: say something first.' }, 409);
    // Titles this box already showed, so another press gives another; a few, short ones only.
    const shown = (Array.isArray(avoid) ? (avoid as unknown[]) : [])
      .filter((t): t is string => typeof t === 'string' && t.trim().length > 0 && t.length <= MAX_TITLE_CHARS)
      .map((t) => t.replace(/\s+/g, ' ').trim())
      .slice(-MAX_AVOID);
    const failed = { error: "Couldn't come up with a title. Try again." };
    try {
      const title = await deps.suggestTitle(lines, c.req.raw.signal, shown);
      return title ? c.json({ title }) : c.json(failed, 502);
    } catch (err) {
      if (isPreempted(err)) return c.json({ error: 'Busy with a reply. Try again in a moment.' }, 503);
      return c.json(failed, 502);
    }
  }

  api.delete('/conversations/:id', (c) => {
    const id = parseId(c.req.param('id'));
    if (!id || !deleteConversation(db, c.get('user').id, id)) return c.json(notFound, 404);
    replying.stop(id, c.get('user').id);
    pendingImages.forget(id);
    pendingSearches.forget(id);
    return c.json({ ok: true });
  });

  // One of the user's messages deleted (the × beside it), and the reply right after it when asked (the dialog's box,
  // ticked to start with). Gone from the chat and from what the model reads next; search's index and look-back's pieces
  // go with it (a trigger, and cascades), as does a search card waiting on it, and its images still in memory. Not
  // while a reply is being written. The summary isn't rewritten (a message already folded into it stays summarized),
  // and memories learned from it stay on the Memories page.
  api.delete('/conversations/:id/messages/:messageId', (c) => {
    const user = c.get('user');
    const id = parseId(c.req.param('id'));
    const messageId = parseId(c.req.param('messageId'));
    const conversation = id ? getConversation(db, user.id, id) : undefined;
    if (!conversation || !messageId) return c.json(notFound, 404);
    if (replying.running(conversation.id, user.id)) return c.json(busy, 409);
    type Row = { id: number; role: string };
    const message = db.prepare('SELECT id, role FROM messages WHERE id = ? AND conversation_id = ?').get(messageId, conversation.id) as Row | undefined;
    if (message?.role !== 'user') return c.json({ error: 'Message not found.' }, 404);
    const ids = [message.id];
    if (c.req.query('withReply') === '1') {
      const next = db.prepare('SELECT id, role FROM messages WHERE conversation_id = ? AND id > ? ORDER BY id LIMIT 1').get(conversation.id, message.id) as Row | undefined;
      if (next?.role === 'assistant') ids.push(next.id);
    }
    db.prepare(`DELETE FROM messages WHERE conversation_id = ? AND id IN (${ids.map(() => '?').join(', ')})`).run(conversation.id, ...ids);
    ids.forEach((m) => pendingImages.dropMessage(m));
    return c.json({ deleted: ids });
  });

  const budgetFor = (decision: ReplyDecision) => deps.thinkingBudgets?.[decision.effort ?? 'medium'];

  // The prompt for a reply to the chat's latest message. Ordered so the start stays the same from
  // turn to turn (personality, always-remembered memories, the running summary, older history),
  // which lets Ollama reuse its cache and read only what's new. The facts recalled for this message
  // change every time, so they ride on the newest message, in the prompt only; the stored message
  // is left as written. Images go to the model while they're still in memory: until described, and
  // after that only until the next message (so a retry still sees them). Then the description stands in.
  // What the model in use can do. Unknown capabilities (no catalog, Ollama unreachable) allow everything.
  type ModelNow = { name?: string; caps?: string[] };
  async function modelNow(): Promise<ModelNow> {
    const name = deps.modelChoice?.current();
    return { name, caps: name && deps.modelCatalog ? await deps.modelCatalog.capabilities(name) : undefined };
  }
  const can = (m: ModelNow, capability: string) => !m.caps || m.caps.includes(capability);
  const searchFor = (m: ModelNow) => !!deps.webSearch && can(m, 'tools');
  // Notes never leave the machine, so unlike search they need no setting, only a model that calls tools.
  const notesFor = (m: ModelNow) => can(m, 'tools');
  // Offered whether or not the image server is on, so the prompt's start doesn't change when it comes and
  // goes: a call while it's off gets DRAWING_OFF, and the model says so. Private chats too: the browser
  // keeps the offer and its outcome with the rest of the chat.
  const drawingFor = (m: ModelNow, user: SessionUser) => !!deps.drawing?.allowed(user) && can(m, 'tools');
  const thinkingFor = (m: ModelNow, decision: ReplyDecision): ReplyDecision => (can(m, 'thinking') ? decision : { think: false, auto: false });

  async function buildPrompt(
    user: SessionUser,
    conversationId: number,
    latest: string,
    decision?: ReplyDecision,
    search = !!deps.webSearch,
    notesOn = false,
    drawingOn = false,
  ): Promise<Turn> {
    const state = getContextState(db, conversationId);
    const all = listMessages(db, user.id, conversationId);
    const messages = all.filter((m) => m.id > state.summary_through_message_id);
    // Their messages start with when they were sent (`sentAt`), worked out from the whole chat so a
    // stamp never changes once written; the replies don't, so the model has no stamps of its own to copy.
    const stamps = new Map(all.map((m, i) => [m.id, m.role === 'user' ? `${sentAt(m.created_at, all[i - 1]?.created_at)} ` : '']));
    // Pictures drawn from a card further up (Draw another) while they kept talking, on their next message.
    const later = laterPictures(user.name, all, messages);
    const history: ChatMessage[] = messages.flatMap((m, i) => {
      const stamp = afterPictures(stamps.get(m.id) ?? '', later.get(i));
      const pending = m.image_count > 0 ? pendingImages.get(m.id) : undefined;
      if (pending) {
        const message: ChatMessage = { role: m.role, content: stamp + m.content, images: pending.images };
        imageSource.set(message, m.id);
        return [message];
      }
      // A reply that offered a picture reads as the call, the card's outcome, then what it wrote.
      return withDrawing({ role: m.role, content: stamp + withSources(withImageText(m.content, m.image_count, m.image_note), m.sources) }, m.drawing);
    });
    // Measured from the message before it even when that one is folded into the summary.
    const [before, newest] = all.slice(-2);
    const pause = before && newest?.role === 'user' ? pauseNote(before.created_at, newest.created_at) : '';
    const notes = notesOn ? getNotes(db, user.id, conversationId) : '';
    // Only a chat with a summary has folded messages to look back on.
    const lookBack = state.summary && deps.lookBack ? deps.lookBack(user, conversationId, latest) : undefined;
    // Their own words from the folded part, as the summary leaves out what was said under [no extraction].
    const words = state.summary
      ? earlierWords(
          user.name,
          all
            .filter((m) => m.id <= state.summary_through_message_id && m.role === 'user' && !m.no_extraction)
            .map((m) => ({ stamp: stamps.get(m.id) ?? '', content: m.content, images: m.image_count })),
          earlierWordsTokens,
        )
      : '';
    return assemble(user, history, latest, decision, search, { summary: state.summary, earlierWords: words, pause, notesOn, notes, lookBack, drawingOn });
  }

  // The rest of a prompt, for stored and private chats alike: memory, recall on the newest message,
  // search instructions, and as much history as fits.
  async function assemble(
    user: SessionUser,
    history: ChatMessage[],
    latest: string,
    decision: ReplyDecision | undefined,
    search: boolean,
    extra: {
      summary?: string | null;
      /** The user's own messages from the folded part (earlier-words.ts), beside the summary; on top of the budget. */
      earlierWords?: string;
      pause?: string;
      notesOn?: boolean;
      notes?: string;
      lookBack?: Promise<LookedBack>;
      drawingOn?: boolean;
      /** Their locked memories, in a locked chat. */
      lockedFacts?: LockedFact[];
    } = {},
  ): Promise<Turn> {
    const [{ stable, recalled, remembered, forNow }, lookedBack] = await Promise.all([
      extra.lockedFacts ? memoryContext(user, latest, extra.lockedFacts) : memoryContext(user, latest),
      extra.lookBack ?? LOOKED_BACK_NOTHING,
    ]);
    const last = history.at(-1);
    // The time of day where a greeting would otherwise guess it: the chat's first message, or the first after a break.
    const opening = !extra.summary && history.filter((m) => m.role === 'user').length === 1;
    const time = opening || extra.pause ? timeNote(user.name, deps.now?.() ?? new Date()) : '';
    // "I have to get ready in 30 minutes" isn't goodbye (coming-up.ts).
    const away = [extra.pause, time, comingUpNote(user.name, latest), extra.drawingOn ? editNote(user.name, history) : ''].filter(Boolean).join('\n');
    const notes = [recalled, lookedBack.text, away, notesForPrompt(extra.notes ?? '')].filter(Boolean).join('\n\n');
    if (notes && last?.role === 'user') {
      const withRecall = { ...last, content: `${notes}\n\n[${user.name}'s message]\n${last.content}` };
      const source = imageSource.get(last);
      if (source !== undefined) imageSource.set(withRecall, source);
      history[history.length - 1] = withRecall;
    }
    const earlier = extra.summary ? `## Earlier in this conversation\n\n${extra.summary}` : '';
    const tool = search ? searchInstructions(deps.now?.() ?? new Date()) : '';
    // The notes' and drawing's instructions go wherever their tool is offered, so they don't change between turns.
    const name = assistantNameFor(db, user.id, deps.assistantName ?? 'hearth');
    const tools = [tool, extra.notesOn ? NOTES_INSTRUCTIONS : '', extra.drawingOn ? DRAWING_INSTRUCTIONS : ''];
    // Their earlier words change only when a fold moves the marker, like the summary, so they go after it.
    const words = extra.earlierWords ?? '';
    const before = [systemPrompt(name), ...tools, stable, earlier].filter(Boolean).join('\n\n');
    const system = words ? `${before}\n\n${words}` : before;
    const budget = decision?.think ? budgetFor(decision) : undefined;
    // Their earlier words are paid for on top of the budget, exactly what they add to the system prompt's estimate,
    // so the history kept is the same as without them (estimating them alone would count its +4 once too often).
    const wordsCost = estimateTokens(system) - estimateTokens(before);
    const reserve = REPLY_RESERVE + (budget ? thinkingReserve(budget) : 0) + (search ? SEARCH_RESERVE : 0) - wordsCost;
    // What it drew on goes with the prompt, for the lines under the reply. The "for now" memories ride on
    // every reply, so their line goes only on a chat's first, where a new chat's answer can come from them.
    const drewOn: DrewOn = { recalled: lookedBack.recalled, remembered, ...(opening && forNow.length ? { for_now: forNow } : {}) };
    return { prompt: fitHistory(system, history, contextBudget - reserve), drewOn };
  }

  // Where a reply ends up. A stored chat saves it and runs the work after it (title, image
  // descriptions, summary); a private chat (private-chat.ts) keeps nothing, so it needs none of that.
  type ReplyTarget = {
    /** The key for ActiveReplies: a stored chat's id, or a private chat's key. */
    key: number | string;
    /** How log lines name the chat: never its content. */
    label: string;
    /** Saves a finished reply, or what was written before a stop or failure; its id, if it was saved. */
    save: (reply: string, sources: Source[], partial: boolean, notesSaved: boolean, drewOn: DrewOn, drawing?: DrawingRequest) => number | undefined;
    /** Holds the model's search request until the user answers the card. */
    holdSearch: (search: Omit<PendingSearch, 'askedAt'>) => void;
    /** Keeps the model's notes for this chat: the database for a stored chat, server memory for a private one. */
    saveNotes: (notes: string) => void;
    /** More for the `done` event. */
    doneExtras?: () => object;
    /** Work after a finished reply. */
    after?: (send: (event: object) => Promise<unknown>, prompt: ChatMessage[], reply: string, stopped: boolean) => Promise<void>;
    /** Stops the reply when its connection closes, because nobody could come back for it. */
    endsWithConnection?: boolean;
  };

  function storedTarget(user: SessionUser, conversationId: number, opts: { userMessageId: number; firstMessage?: string }): ReplyTarget {
    return {
      key: conversationId,
      label: `chat ${conversationId}`,
      save: (reply, sources, partial, notesSaved, drewOn, drawing) => {
        // Not into a chat deleted mid-reply, which is what stopped it.
        if (partial && !getConversation(db, user.id, conversationId)) return undefined;
        // The reply to a "[no extraction]" message is kept out too: it usually repeats what was said.
        return addMessage(db, conversationId, 'assistant', reply, {
          sources,
          notesSaved,
          noExtraction: isNoExtraction(db, opts.userMessageId),
          drewOn,
          ...(drawing ? { drawing: { ...drawing, state: 'offered' as const } } : {}),
        });
      },
      holdSearch: (search) => {
        const saved = withoutImages(search.prompt, imageSource);
        pendingSearches.set(conversationId, { ...search, prompt: saved.prompt, images: saved.images });
      },
      saveNotes: (notes) => void saveNotes(db, user.id, conversationId, notes),
      doneExtras: () => ({
        // Before any fold this reply sets off, so it can read past 100% until the summary is written.
        context: contextUse(db, conversationId, contextBudget),
        // A fold the worker made since the page loaded shows up with the next reply.
        folds: listFolds(db, conversationId),
      }),
      after: async (send, prompt, reply, stopped) => {
        if (opts.firstMessage && deps.titleFor && !stopped) {
          try {
            const title = await deps.titleFor(opts.firstMessage, reply);
            if (title && setAutoTitle(db, conversationId, title)) await send({ type: 'title', title });
            job('title', 'ok');
          } catch (err) {
            job('title', isPreempted(err) ? 'preempted' : 'failed');
            // The first-message title stays; a failed or preempted title isn't worth an error.
            if (!isPreempted(err)) console.error(`title: chat ${conversationId} failed:`, err instanceof Error ? err.message : err);
          }
        }
        if (deps.describeImages) {
          const turn = { conversationId, answeredId: opts.userMessageId, prompt, reply };
          describeWaitingImages(db, pendingImages, deps.describeImages, turn);
        }
        deps.afterReply?.(conversationId);
      },
    };
  }

  // Streams a reply as NDJSON: start, optional searching, queued and loading, delta..., then done or error,
  // and after a chat's first reply, title. If the model asks to search instead, it ends with search
  // (the query for the card) and the reply continues from the search route once the user answers.
  function streamReply(c: Context<Env>, target: ReplyTarget, turnReady: Turn | Promise<Turn>, opts: ReplyOpts) {
    const user = c.get('user');
    const searches = opts.searches ?? 0;
    // Past the limit the tool is withheld, so the model has to answer with what it found.
    const offered = [
      ...(deps.webSearch && opts.search !== false && searches < MAX_SEARCHES_PER_TURN ? [WEB_SEARCH_TOOL] : []),
      ...(opts.notes ? [SAVE_NOTES_TOOL] : []),
      ...(opts.drawing && deps.drawing ? [DRAW_PICTURE_TOOL] : []),
    ];
    const tools = offered.length ? offered : undefined;
    c.header('Content-Type', 'application/x-ndjson; charset=utf-8');
    c.header('Cache-Control', 'no-cache');
    // Not tied to the connection: a reply runs to the end even if the browser goes away, and only
    // POST /stop (or deleting the chat) stops it. `release` marks it finished for GET and the busy check.
    const controller = new AbortController();
    const release = replying.start(target.key, user.id, controller);
    return stream(c, async (s) => {
      if (target.endsWithConnection) s.onAbort(() => controller.abort());
      const startedAt = performance.now();
      try {
        // One queue for every write: thinking progress arrives from a callback while text streams. A
        // failed write means the client has gone; the reply carries on and is saved all the same.
        let writes: Promise<unknown> = Promise.resolve();
        const send = (event: object) =>
          (writes = writes.then(() => s.write(`${JSON.stringify(event)}\n`)).catch(() => undefined));
        const think = opts.decision.think && !!deps.thinkingChat;
        const generate = think ? deps.thinkingChat! : chat;
        const effort = think ? (opts.decision.effort ?? 'medium') : undefined;
        const thinkingBudget = think ? budgetFor(opts.decision) : undefined;
        let lastReported = 0;
        let thoughtTokens = 0;
        // Anything from the model (a word, a thought) or the end of the reply: a loading notice would be stale.
        let heard = false;
        const onThinking = (tokens: number) => {
          heard = true;
          thoughtTokens = tokens;
          // Enough to show progress without an event per token.
          if (tokens === 1 || tokens - lastReported >= 10) {
            lastReported = tokens;
            void send({ type: 'thinking', tokens });
          }
        };
        // The last count, which progress every 10 tokens would otherwise miss (191 of a 200 cap).
        const onThinkingEnd = (tokens: number, cut: boolean) => {
          thinkingTokens.observe({ effort: effort ?? 'medium', ended: cut ? 'cut' : 'finished' }, tokens);
          if (tokens > 0 && tokens !== lastReported) void send({ type: 'thinking', tokens });
        };

        deps.modelChoice?.touch();
        await send({
          type: 'start',
          ...(opts.userMessageId !== undefined ? { userMessageId: opts.userMessageId } : {}),
          ...(opts.noExtraction ? { noExtraction: true } : {}),
          ...(opts.model ? { model: opts.model } : {}),
          think,
          // How hard, and the cap, so the client can show progress against it.
          ...(effort ? { effort } : {}),
          ...(thinkingBudget ? { budget: thinkingBudget } : {}),
          // Why Auto chose to think, so the client can say so.
          ...(think && opts.decision.auto && opts.decision.reason ? { reason: opts.decision.reason } : {}),
        });
        if (opts.searching) await send({ type: 'searching', query: opts.searching });
        const { prompt, sources = [], drewOn = DREW_ON_NOTHING } = await turnReady;
        // What it drew on, for the lines under the reply: "Recalled" (earlier in this chat) and "Remembered".
        if (drewOn.recalled.length || drewOn.remembered.length || drewOn.for_now?.length) await send({ type: 'recall', ...drewOn });
        // That notes were saved, never what they say: the chat shows "Updated its private notes".
        let notesSaved = savedInTurn(prompt);
        if (notesSaved) await send({ type: 'notes' });
        // A card this reply already showed (before a search card paused it) comes back with it.
        let drawing = drawingInTurn(prompt);
        if (drawing) await send({ type: 'drawing', ...drawing });
        noticeLoading(deps.modelLoaded?.(think), () => !heard, send);
        let reply = '';
        let call: { raw: ToolCall; query: string } | undefined;
        let noted: { raw: ToolCall; notes: string }[] = [];
        let drawn: { raw: ToolCall; request: DrawingRequest }[] = [];
        const unusable: ToolCall[] = [];
        const onToolCall = (raw: ToolCall) => {
          const notes = notesFromCall(raw);
          if (notes !== undefined) return void noted.push({ raw, notes });
          const request = opts.drawing ? drawingFromCall(raw) : undefined;
          if (request) return void drawn.push({ raw, request });
          const query = searchQuery(raw);
          if (query && !call) call = { raw, query };
          else if (!query) unusable.push(raw);
        };
        try {
          // The scheduler (in deps.chat) makes room by preempting background work, or, when every slot
          // holds a reply, queues this one and says so. Ceiling: other Ollama clients are invisible.
          const onQueued = () => void send({ type: 'queued' });
          // An admin's debug view (Settings, Debug): the slot each model call got and Ollama's timings, as
          // events of their own. Only for them, and only when it's on, so nobody else's stream changes.
          const debug = user.role === 'admin' && userSettings(db, user.id).showSlots;
          const slotEvents = debug
            ? {
                onSlot: (info: SlotInfo) => void send({ type: 'slot', ...info }),
                onStats: (stats: ReplyStats) => void send({ type: 'stats', ...stats }),
              }
            : {};
          const callOpts = { onThinking, onThinkingEnd, thinkingBudget, tools, onToolCall, userId: user.id, onQueued, ...slotEvents };
          const labels = { think: String(think), effort: effort ?? 'none' };
          const sinceStart = () => (performance.now() - startedAt) / 1000;
          // Saving notes doesn't end the reply: they're kept at once (no card: they never leave the
          // machine), the model gets "Saved." as the tool's answer and carries on from there. Nor does
          // offering a picture: the card goes under the reply, and the model is told so and carries on.
          let turnPrompt = prompt;
          let heldPrompt: ChatMessage[] = prompt;
          for (let round = 0; ; round++) {
            let said = '';
            for await (const text of generate(turnPrompt, controller.signal, callOpts)) {
              heard = true;
              if (!reply) replyFirstTokenSeconds.observe(labels, sinceStart());
              // What it wrote after saving starts a new paragraph, not the end of the last one's line.
              const piece = !said && reply && !/\s$/.test(reply) ? `\n\n${text}` : text;
              said += text;
              reply += piece;
              // Queued, not awaited: a client that reads slowly (or stops, with the connection still up)
              // mustn't hold a model slot that other replies are waiting for. The text buffers here
              // instead; awaiting `done` below flushes it.
              void send({ type: 'delta', text: piece });
            }
            if (!noted.length && !drawn.length) {
              if (call) heldPrompt = [...turnPrompt, { role: 'assistant', content: said, tool_calls: [call.raw] }];
              break;
            }
            if (noted.length) {
              target.saveNotes(noted.at(-1)!.notes);
              if (!notesSaved) void send({ type: 'notes' });
              notesSaved = true;
            }
            // One card per reply: a second call replaces the first. Off, nothing is shown and the model says so.
            const shown = drawn.length ? await deps.drawing!.available(user) : false;
            if (drawn.length && shown) {
              drawing = drawn.at(-1)!.request;
              void send({ type: 'drawing', ...drawing });
            }
            // A search asked for in the same breath rides on the same assistant turn, answered later by the card.
            turnPrompt = [
              ...turnPrompt,
              { role: 'assistant', content: said, tool_calls: [...noted.map((n) => n.raw), ...drawn.map((d) => d.raw), ...(call ? [call.raw] : [])] },
              ...noted.map((): ChatMessage => ({ role: 'tool', tool_name: 'save_notes', content: 'Saved.' })),
              ...drawn.map((): ChatMessage => ({ role: 'tool', tool_name: 'draw_picture', content: shown ? DRAWING_SHOWN : DRAWING_OFF })),
            ];
            noted = [];
            drawn = [];
            if (call) heldPrompt = turnPrompt;
            if (call || round >= MAX_NOTE_ROUNDS) break;
          }
          heard = true; // over, even with no words (a search request, or nothing)
          if (call) {
            // Nothing is searched here. The request waits for the user's tap on the card.
            target.holdSearch({
              userId: user.id,
              userMessageId: opts.userMessageId ?? 0,
              query: call.query,
              prompt: heldPrompt,
              images: [],
              decision: opts.decision,
              firstMessage: opts.firstMessage,
              searches: searches + 1,
              sources,
              drewOn,
            });
            release();
            searchCount.inc({ outcome: 'asked' });
            replies.inc({ ...labels, outcome: 'search' });
            replySeconds.observe(labels, sinceStart());
            await send({ type: 'search', query: call.query });
            return;
          }
          if (!reply.trim()) {
            // Rare and not yet reproduced: log enough to tell an unusable tool call from a thinking
            // cut that left the model with nothing to say.
            console.error(
              `empty reply: ${target.label}, think ${think} (${thoughtTokens} reasoning tokens), ` +
                `searches ${searches}, prompt ends with ${prompt.at(-1)?.role}, unusable tool calls ${JSON.stringify(unusable)}`,
            );
            throw new Error('The model returned an empty reply. Retry usually works.');
          }
          reply = plainSymbols(reply);
          const messageId = target.save(reply, sources, false, notesSaved, drewOn, drawing);
          release(); // saved: before `done`, whose write can wait on a client that's gone quiet
          replies.inc({ ...labels, outcome: 'done' });
          replySeconds.observe(labels, sinceStart());
          await send({
            type: 'done',
            ...(messageId !== undefined ? { messageId } : {}),
            ...target.doneExtras?.(),
            ...(sources.length ? { sources } : {}),
            // A fast reply that caught itself mid-answer ("wait, no, that's wrong") is worth re-asking with thinking.
            ...(!think && SELF_CORRECTION.test(reply) ? { selfCorrected: true } : {}),
          });
        } catch (err) {
          heard = true;
          replies.inc({ think: String(think), effort: effort ?? 'none', outcome: controller.signal.aborted ? 'stopped' : 'error' });
          // Stopped or failed mid-reply: keep what was generated so the chat reads as it happened.
          const messageId = reply.trim() ? target.save(plainSymbols(reply), sources, true, notesSaved, drewOn, drawing) : undefined;
          release();
          if (controller.signal.aborted) await send({ type: 'stopped', ...(messageId ? { messageId } : {}) });
          else await send({ type: 'error', error: err instanceof Error ? err.message : 'Generation failed.' });
          return;
        }

        await target.after?.(send, prompt, reply, controller.signal.aborted);
      } finally {
        release(); // a backstop: every path above releases once the reply is saved or has failed
      }
    });
  }

  api.post('/conversations/:id/messages', async (c) => {
    const user = c.get('user');
    const id = parseId(c.req.param('id'));
    const conversation = id ? getConversation(db, user.id, id) : undefined;
    if (!conversation) return c.json(notFound, 404);
    if (replying.running(conversation.id, user.id)) return c.json(busy, 409);

    const body = await c.req.json().catch(() => null);
    // "[no extraction]" first keeps this message and its reply out of memories, summary, titles and
    // search. The marker itself is dropped: neither the model nor the stored chat sees it.
    const { content, noExtraction } = parseNoExtraction(typeof body?.content === 'string' ? body.content.trim() : '');
    const parsed = parseImages(body?.images);
    if ('error' in parsed) return c.json({ error: parsed.error }, 400);
    const { images } = parsed;
    if (!content && images.length === 0) return c.json({ error: 'Message is empty.' }, 400);
    if (content.length > MAX_MESSAGE_CHARS) {
      return c.json({ error: `Message is too long (max ${MAX_MESSAGE_CHARS} characters).` }, 400);
    }

    const model = await modelNow();
    if (images.length > 0 && !can(model, 'vision')) {
      return c.json({ error: `The current model (${model.name}) can't read images. Send the message without them, or ask an admin to switch back.` }, 400);
    }

    const earlier = listMessages(db, user.id, conversation.id);
    // hearth titles a chat from its first message, skipping any kept out of extraction: a chat that
    // opens with one gets its title from the next.
    const titleFromThis = !noExtraction && !earlier.some((m) => m.role === 'user' && !m.no_extraction);
    const previousReply = earlier.findLast((m) => m.role === 'assistant')?.content;
    const decision = thinkingFor(model, decideThinking(body?.think, body?.effort, content, previousReply, images.length > 0));
    const search = searchFor(model);
    pendingImages.moveOn(conversation.id);
    // A search card left unanswered is dropped: the user moved on.
    pendingSearches.forget(conversation.id);
    const userMessageId = addMessage(db, conversation.id, 'user', content, { imageCount: images.length, noExtraction });
    if (images.length > 0) pendingImages.add(userMessageId, conversation.id, images);
    // An image alone has no words for a title yet; the model's title after the reply will name it.
    const firstMessage = content || (images.length === 1 ? '(image)' : `(${images.length} images)`);
    if (!conversation.title && !noExtraction) setAutoTitle(db, conversation.id, titleFrom(firstMessage));
    const notes = notesFor(model);
    const drawing = drawingFor(model, user);
    const turn = await buildPrompt(user, conversation.id, content, decision, search, notes, drawing);
    const target = storedTarget(user, conversation.id, { userMessageId, firstMessage: titleFromThis ? firstMessage : undefined });
    return streamReply(c, target, turn, {
      userMessageId,
      firstMessage: titleFromThis ? firstMessage : undefined,
      noExtraction,
      decision,
      search,
      notes,
      drawing,
      model: model.name,
    });
  });

  // Regenerates the reply to the latest user message, replacing the last reply if there is one
  // (a failed, stopped or unwanted answer).
  api.post('/conversations/:id/retry', async (c) => {
    const body = await c.req.json().catch(() => null);
    const user = c.get('user');
    const id = parseId(c.req.param('id'));
    const conversation = id ? getConversation(db, user.id, id) : undefined;
    if (!conversation) return c.json(notFound, 404);
    if (replying.running(conversation.id, user.id)) return c.json(busy, 409);

    const messages = listMessages(db, user.id, conversation.id);
    const last = messages.at(-1);
    const question = last?.role === 'assistant' ? messages.at(-2) : last;
    if (!question || question.role !== 'user') return c.json({ error: 'There is no message to retry.' }, 400);
    if (last!.role === 'assistant') deleteMessage(db, conversation.id, last!.id);
    pendingSearches.forget(conversation.id);

    const before = messages.slice(0, messages.indexOf(question));
    const model = await modelNow();
    const decision = thinkingFor(
      model,
      decideThinking(
        body?.think,
        body?.effort,
        question.content,
        before.findLast((m) => m.role === 'assistant')?.content,
        question.image_count > 0,
      ),
    );
    const search = searchFor(model);
    const notes = notesFor(model);
    const drawing = drawingFor(model, user);
    const turn = await buildPrompt(user, conversation.id, question.content, decision, search, notes, drawing);
    const titleFromThis = !question.no_extraction && !before.some((m) => m.role === 'user' && !m.no_extraction);
    const firstMessage = titleFromThis ? question.content : undefined;
    return streamReply(c, storedTarget(user, conversation.id, { userMessageId: question.id, firstMessage }), turn, {
      userMessageId: question.id,
      firstMessage,
      noExtraction: question.no_extraction,
      decision,
      search,
      notes,
      drawing,
      model: model.name,
    });
  });

  // Stop is its own request: a closed connection (a locked phone) lets the reply finish.
  api.post('/conversations/:id/stop', (c) => {
    const id = parseId(c.req.param('id'));
    return c.json({ stopped: !!id && replying.stop(id, c.get('user').id) });
  });

  // The user's answer to a search card. This is the only place a web search ever runs: the model
  // can ask, but only an approval here sends the query out. Declining tells the model to answer
  // without it.
  api.post('/conversations/:id/search', async (c) => {
    const body = await c.req.json().catch(() => null);
    const user = c.get('user');
    const id = parseId(c.req.param('id'));
    const conversation = id ? getConversation(db, user.id, id) : undefined;
    if (!conversation) return c.json(notFound, 404);
    if (replying.running(conversation.id, user.id)) return c.json(busy, 409);
    if (typeof body?.approve !== 'boolean') return c.json({ error: 'Say whether to search (approve: true or false).' }, 400);
    const waiting = pendingSearches.take(conversation.id, user.id);
    // Gone if a newer message or a retry replaced it, or it waited longer than a day.
    if (!waiting) {
      return c.json({ error: 'That search request is gone (it expired, or the chat moved on). Tap Retry to ask again.' }, 409);
    }

    const notes = () => new Map(listMessages(db, user.id, conversation.id).map((m) => [m.id, m.image_note]));
    const restored = withImagesBack(waiting, { pendingImages, imageSource, notes });
    const prompt = withTodaysDate(restored, waiting.askedAt, deps.now?.() ?? new Date());
    const pending = { ...waiting, prompt };
    const approved = body.approve === true && !!deps.webSearch;
    searchCount.inc({ outcome: approved ? 'approved' : 'declined' });
    const turn = approved ? searchTurn(pending, deps.webSearch!, conversation.id) : declinedTurn(pending);
    // The model may have been switched while the card waited.
    const model = await modelNow();
    const target = storedTarget(user, conversation.id, { userMessageId: pending.userMessageId, firstMessage: pending.firstMessage });
    return streamReply(c, target, turn, {
      userMessageId: pending.userMessageId,
      firstMessage: pending.firstMessage,
      noExtraction: isNoExtraction(db, pending.userMessageId),
      decision: thinkingFor(model, pending.decision),
      searches: pending.searches,
      search: searchFor(model),
      notes: notesFor(model),
      drawing: drawingFor(model, user),
      model: model.name,
      ...(approved ? { searching: pending.query } : {}),
    });
  });

  // Private chats (private-chat.ts): the browser sends the whole chat with each message, and nothing
  // here writes to the database. Recall still reads the user's memories; nothing new is learned.
  const privateKey = (userId: number, chatId: string) => `private:${userId}:${chatId}`;
  const privateChat = (c: Context<Env>) => {
    const chatId = c.req.param('chatId') ?? '';
    return PRIVATE_CHAT_ID.test(chatId) ? privateKey(c.get('user').id, chatId) : undefined;
  };
  const privateTarget = (key: string): ReplyTarget => ({
    key,
    label: 'a private chat',
    save: () => undefined,
    holdSearch: (search) => privateSearches.set(key, search),
    saveNotes: (notes) => privateNotes.set(key, notes),
    // Nobody can come back for a private reply (it isn't saved), so a closed tab stops it.
    endsWithConnection: true,
  });

  api.post('/private/:chatId/messages', async (c) => {
    const user = c.get('user');
    const key = privateChat(c);
    if (!key) return c.json(notFound, 404);
    if (replying.running(key, user.id)) return c.json(busy, 409);
    const body = await c.req.json().catch(() => null);
    const parsed = parsePrivateHistory(body?.messages, MAX_MESSAGE_CHARS);
    if ('error' in parsed) return c.json({ error: parsed.error }, 400);
    const parsedImages = parseImages(body?.images);
    if ('error' in parsedImages) return c.json({ error: parsedImages.error }, 400);
    const { images } = parsedImages;
    // Nothing here is stored or learned from anyway; the model just shouldn't see the marker.
    const messages = parsed.messages.map((m) => (m.role === 'user' ? { ...m, content: parseNoExtraction(m.content).content } : m));
    const latest = messages.at(-1)!;
    if (!latest.content.trim() && images.length === 0) return c.json({ error: 'Message is empty.' }, 400);

    const model = await modelNow();
    if (images.length > 0 && !can(model, 'vision')) {
      return c.json({ error: `The current model (${model.name}) can't read images. Send the message without them, or ask an admin to switch back.` }, 400);
    }
    const previousReply = messages.findLast((m) => m.role === 'assistant')?.content;
    const decision = thinkingFor(model, decideThinking(body?.think, body?.effort, latest.content, previousReply, images.length > 0));
    const search = searchFor(model);
    privateSearches.forget(key);
    // The browser's times stamp the user's messages and note a break, as the database's do for stored chats.
    const times = privateTimes(messages, deps.now?.() ?? new Date());
    const later = laterPictures(user.name, messages, messages);
    const stamp = (i: number) => afterPictures(times && messages[i]!.role === 'user' ? `${sentAt(times[i]!, times[i - 1])} ` : '', later.get(i));
    // Images go with the message they came with (sent again for a retry); earlier ones are gone. The browser
    // holds replies as streamed, so they're cleaned here as a stored chat's are on saving (no copied stamp).
    const history: ChatMessage[] = messages.flatMap((m, i) =>
      i === messages.length - 1 && images.length
        ? [{ role: m.role, content: stamp(i) + m.content, images }]
        : withDrawing(
            { role: m.role, content: stamp(i) + withSources(withImageText(m.role === 'assistant' ? plainSymbols(m.content) : m.content, m.imageCount, null), m.sources) },
            m.drawing,
          ),
    );
    const pause = times && times.length > 1 ? pauseNote(times.at(-2)!, times.at(-1)!) : '';
    const notesOn = notesFor(model);
    const drawing = drawingFor(model, user);
    const turn = await assemble(user, history, latest.content, decision, search, { notesOn, notes: notesOn ? privateNotes.get(key) : '', pause, drawingOn: drawing });
    return streamReply(c, privateTarget(key), turn, { decision, search, notes: notesOn, drawing, model: model.name });
  });

  api.post('/private/:chatId/stop', (c) => {
    const key = privateChat(c);
    return c.json({ stopped: !!key && replying.stop(key, c.get('user').id) });
  });

  // Ending a private chat: stops its reply and drops a waiting search card.
  api.delete('/private/:chatId', (c) => {
    const key = privateChat(c);
    if (!key) return c.json(notFound, 404);
    replying.stop(key, c.get('user').id);
    privateSearches.forget(key);
    privateNotes.forget(key);
    return c.json({ ok: true });
  });

  api.post('/private/:chatId/search', async (c) => {
    const body = await c.req.json().catch(() => null);
    const user = c.get('user');
    const key = privateChat(c);
    if (!key) return c.json(notFound, 404);
    if (replying.running(key, user.id)) return c.json(busy, 409);
    if (typeof body?.approve !== 'boolean') return c.json({ error: 'Say whether to search (approve: true or false).' }, 400);
    const waiting = privateSearches.take(key, user.id);
    if (!waiting) {
      return c.json({ error: 'That search request is gone (it expired, or hearth restarted). Tap Retry to ask again.' }, 409);
    }
    const pending = { ...waiting, prompt: withTodaysDate(waiting.prompt, waiting.askedAt, deps.now?.() ?? new Date()) };
    const approved = body.approve === true && !!deps.webSearch;
    searchCount.inc({ outcome: approved ? 'approved' : 'declined' });
    const turn = approved ? searchTurn(pending, deps.webSearch!, 'a private chat') : declinedTurn(pending);
    const model = await modelNow();
    return streamReply(c, privateTarget(key), turn, {
      decision: thinkingFor(model, pending.decision),
      searches: pending.searches,
      search: searchFor(model),
      notes: notesFor(model),
      drawing: drawingFor(model, user),
      model: model.name,
      ...(approved ? { searching: pending.query } : {}),
    });
  });
  // Locked chats (locked-chats.ts): saved, but sealed with a key that only the page holds, sent in each request's
  // body and checked against the user's own. A turn is built like a private chat's (images on their own turn only,
  // nothing described or learned, the search card in memory), from the history the server keeps.
  const locked = deps.locked;
  const lockedSearches = new PrivateSearches(deps.now);
  const lockedKeyOf = (userId: number, chatId: number) => `locked:${userId}:${chatId}`;
  // 403, not 401 (the page would sign out): the page forgets the key and asks for the PIN again.
  const lockedAgain = { error: 'Locked chats are locked again: unlock them with your PIN.', locked: true };
  const nowDate = () => deps.now?.() ?? new Date();

  /** The request's body, the user, and their key from the body; or the response refusing it. */
  async function unlocked(c: Context<Env>): Promise<{ body: Record<string, unknown>; user: SessionUser; key: Buffer } | Response> {
    if (!locked?.enabled) return c.json(notFound, 404);
    const body = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    const user = c.get('user');
    const key = locked.keyFor(user.id, body.key);
    return key ? { body, user, key } : c.json(lockedAgain, 403);
  }
  /** The chat in the path, opened with the key; or a 404. */
  function lockedChat(c: Context<Env>, user: SessionUser, key: Buffer): { id: number; chat: LockedBody } | Response {
    const id = parseId(c.req.param('id') ?? '');
    const chat = id ? locked!.read(user.id, id, key) : undefined;
    return id && chat ? { id, chat } : c.json(notFound, 404);
  }

  // A locked chat's prompt: as a stored chat's (summary, stamps, a break), from its sealed history.
  async function lockedPrompt(
    user: SessionUser,
    key: Buffer,
    chat: LockedBody,
    latest: string,
    images: string[],
    decision: ReplyDecision,
    search: boolean,
    notesOn: boolean,
    drawingOn: boolean,
  ): Promise<Turn> {
    const all = chat.messages;
    const shown = all.filter((m) => m.id > chat.summaryThrough);
    const stamps = new Map(all.map((m, i) => [m.id, m.role === 'user' ? `${sentAt(m.created_at, all[i - 1]?.created_at)} ` : '']));
    const last = shown.at(-1);
    const later = laterPictures(user.name, all, shown);
    const history: ChatMessage[] = shown.flatMap((m, i) => {
      const stamp = afterPictures(stamps.get(m.id) ?? '', later.get(i));
      // Images go to the model on their own turn (sent again for a retry); never kept, never described.
      if (m === last && m.role === 'user' && images.length) return [{ role: m.role, content: stamp + m.content, images }];
      return withDrawing({ role: m.role, content: stamp + withSources(withImageText(m.content, m.image_count, null), m.sources) }, m.drawing ?? null);
    });
    const [before, newest] = all.slice(-2);
    const pause = before && newest?.role === 'user' ? pauseNote(before.created_at, newest.created_at) : '';
    // Their own words from the folded part, as a stored chat's: built in the request, from the opened chat.
    const words = chat.summary
      ? earlierWords(
          user.name,
          all.filter((m) => m.id <= chat.summaryThrough && m.role === 'user').map((m) => ({ stamp: stamps.get(m.id) ?? '', content: m.content, images: m.image_count })),
          earlierWordsTokens,
        )
      : '';
    // Their locked memories, recalled beside the normal ones: only here, in a request that brought the key.
    let lockedFactsNow: LockedFact[] = [];
    try {
      lockedFactsNow = lockedFacts(locked!.memories(user.id, key));
    } catch (err) {
      console.error('locked memories: not read for this reply:', err instanceof Error ? err.message : err);
    }
    return assemble(user, history, latest, decision, search, {
      summary: chat.summary,
      earlierWords: words,
      pause,
      notesOn,
      notes: notesOn ? chat.notes : '',
      drawingOn,
      lockedFacts: lockedFactsNow,
    });
  }

  function lockedTarget(user: SessionUser, chatId: number, key: Buffer, opts: { firstMessage?: string; noExtraction?: boolean }): ReplyTarget {
    const k = lockedKeyOf(user.id, chatId);
    return {
      key: k,
      label: `locked chat ${chatId}`,
      // Into the chat as it is now (a chat deleted mid-reply takes nothing).
      save: (reply, sources, _partial, notesSaved, drewOn, drawing) => {
        let id: number | undefined;
        locked!.update(user.id, chatId, key, (chat) => {
          const added = withMessage(chat, {
            role: 'assistant',
            content: reply,
            image_count: 0,
            sources: sources.length ? sources : null,
            created_at: sqliteNow(nowDate()),
            ...(notesSaved ? { notes_saved: true } : {}),
            // A reply to "[no extraction]" is left out of locked memories with it.
            ...(opts.noExtraction ? { no_extraction: true } : {}),
            ...keptDrewOn(drewOn),
            ...(drawing ? { drawing: { ...drawing, state: 'offered' as const } } : {}),
          });
          id = added.id;
          return added.body;
        });
        return id;
      },
      holdSearch: (search) => lockedSearches.set(k, search),
      // Sealed with the rest of the chat, and never sent to the page.
      saveNotes: (notes) => void locked!.update(user.id, chatId, key, (chat) => ({ ...chat, notes })),
      doneExtras: () => {
        const chat = locked!.read(user.id, chatId, key);
        return chat ? { context: lockedContextUse(chat, contextBudget), folds: chat.folds } : {};
      },
      // While the key is still here: the model's title for a first exchange, then the summary if the chat is long.
      after: async (send, _prompt, reply, stopped) => {
        const first = opts.firstMessage;
        if (first && deps.titleFor && !stopped) {
          try {
            const title = await deps.titleFor(first, reply);
            const named = title && locked!.update(user.id, chatId, key, (chat) => (chat.title === titleFrom(first) ? { ...chat, title } : undefined));
            if (named) await send({ type: 'title', title });
            job('title', 'ok');
          } catch (err) {
            job('title', isPreempted(err) ? 'preempted' : 'failed');
            if (!isPreempted(err)) console.error(`title: locked chat ${chatId} failed:`, err instanceof Error ? err.message : err);
          }
        }
        deps.lockedSummaries?.(user.id, chatId, key);
        // And a little later, what's worth remembering, among their locked memories.
        deps.lockedMemories?.(user.id, chatId, key);
      },
    };
  }

  // Their locked chats, newest first: with the key, their titles too.
  api.post('/locked/list', async (c) => {
    if (!locked?.enabled) return c.json(notFound, 404);
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const user = c.get('user');
    if (body?.key === undefined) return c.json(locked.list(user.id));
    const key = locked.keyFor(user.id, body.key);
    return key ? c.json(locked.list(user.id, key)) : c.json(lockedAgain, 403);
  });

  // A new locked chat, empty or from a private chat's messages (the page's transcript, checked as a private turn's is).
  api.post('/locked', async (c) => {
    const u = await unlocked(c);
    if (u instanceof Response) return u;
    let chat = emptyLockedBody();
    if (u.body.messages !== undefined) {
      const parsed = parsePrivateHistory(u.body.messages, MAX_MESSAGE_CHARS, { endsWithUser: false });
      if ('error' in parsed) return c.json({ error: parsed.error }, 400);
      const times = privateTimes(parsed.messages, nowDate());
      const at = sqliteNow(nowDate());
      // "[no extraction]" keeps a message, and the reply after it, out of locked memories.
      let flagged = false;
      parsed.messages.forEach((m, i) => {
        const marked = m.role === 'user' ? parseNoExtraction(m.content) : undefined;
        if (marked) flagged = marked.noExtraction;
        chat = withMessage(chat, {
          role: m.role,
          content: marked ? marked.content : plainSymbols(m.content),
          image_count: m.imageCount,
          sources: m.sources,
          created_at: times?.[i] ?? at,
          ...(flagged ? { no_extraction: true } : {}),
          ...(m.drawing ? { drawing: m.drawing } : {}),
        }).body;
      });
      const first = chat.messages.find((m) => m.role === 'user' && m.content.trim());
      chat.title = first ? titleFrom(first.content) : null;
    }
    return c.json({ id: locked!.create(u.user.id, u.key, chat), title: chat.title }, 201);
  });

  api.post('/locked/:id/open', async (c) => {
    const u = await unlocked(c);
    if (u instanceof Response) return u;
    const found = lockedChat(c, u.user, u.key);
    if (found instanceof Response) return found;
    const { id, chat } = found;
    const k = lockedKeyOf(u.user.id, id);
    const query = lockedSearches.peek(k, u.user.id);
    return c.json({
      id,
      title: chat.title,
      messages: lockedMessagesForPage(db, u.user.id, chat, locked!.memories(u.user.id, u.key)),
      folds: chat.folds,
      context: lockedContextUse(chat, contextBudget),
      replying: replying.running(k, u.user.id),
      pendingSearch: query ? { query } : null,
      memories: progressOf(u.user.id, id, chat),
    });
  });

  // How far it's been read for memories; the page asks again while a read is waiting or under way.
  const progressOf = (userId: number, id: number, chat: LockedBody) =>
    deps.lockedMemories ? memoryProgress(chat, !!deps.lockedMemories.pending?.(userId, id)) : null;
  api.post('/locked/:id/memory-progress', async (c) => {
    const u = await unlocked(c);
    if (u instanceof Response) return u;
    const found = lockedChat(c, u.user, u.key);
    if (found instanceof Response) return found;
    return c.json({ memories: progressOf(u.user.id, found.id, found.chat) });
  });

  api.post('/locked/:id/messages', async (c) => {
    const u = await unlocked(c);
    if (u instanceof Response) return u;
    const { user, key, body } = u;
    const found = lockedChat(c, user, key);
    if (found instanceof Response) return found;
    const { id, chat } = found;
    const k = lockedKeyOf(user.id, id);
    if (replying.running(k, user.id)) return c.json(busy, 409);
    // "[no extraction]": left out of locked memories, with its reply; the model doesn't see the marker.
    const { content, noExtraction } = parseNoExtraction(typeof body.content === 'string' ? body.content.trim() : '');
    const parsed = parseImages(body.images);
    if ('error' in parsed) return c.json({ error: parsed.error }, 400);
    const { images } = parsed;
    if (!content && images.length === 0) return c.json({ error: 'Message is empty.' }, 400);
    if (content.length > MAX_MESSAGE_CHARS) return c.json({ error: `Message is too long (max ${MAX_MESSAGE_CHARS} characters).` }, 400);
    const model = await modelNow();
    if (images.length > 0 && !can(model, 'vision')) {
      return c.json({ error: `The current model (${model.name}) can't read images. Send the message without them, or ask an admin to switch back.` }, 400);
    }
    const previousReply = chat.messages.findLast((m) => m.role === 'assistant')?.content;
    const decision = thinkingFor(model, decideThinking(body.think, body.effort, content, previousReply, images.length > 0));
    const search = searchFor(model);
    lockedSearches.forget(k);
    const firstMessage = !chat.messages.some((m) => m.role === 'user') ? content || (images.length === 1 ? '(image)' : `(${images.length} images)`) : undefined;
    let userMessageId = 0;
    const saved = locked!.update(user.id, id, key, (now) => {
      const added = withMessage(now, {
        role: 'user',
        content,
        image_count: images.length,
        sources: null,
        created_at: sqliteNow(nowDate()),
        ...(noExtraction ? { no_extraction: true } : {}),
      });
      userMessageId = added.id;
      // A chat with nothing said yet has a title only if they gave it one: that one stays.
      return firstMessage ? { ...added.body, title: now.title ?? titleFrom(firstMessage) } : added.body;
    });
    if (!saved) return c.json(notFound, 404);
    const notes = notesFor(model);
    const drawing = drawingFor(model, user);
    const turn = await lockedPrompt(user, key, saved, content, images, decision, search, notes, drawing);
    return streamReply(c, lockedTarget(user, id, key, { firstMessage, noExtraction }), turn, {
      userMessageId,
      firstMessage,
      decision,
      search,
      notes,
      drawing,
      model: model.name,
      noExtraction,
    });
  });

  // A new answer to the latest message, replacing the last reply if there is one. The page sends the question's
  // images again if it still has them: they were never kept.
  api.post('/locked/:id/retry', async (c) => {
    const u = await unlocked(c);
    if (u instanceof Response) return u;
    const { user, key, body } = u;
    const found = lockedChat(c, user, key);
    if (found instanceof Response) return found;
    const { id, chat } = found;
    const k = lockedKeyOf(user.id, id);
    if (replying.running(k, user.id)) return c.json(busy, 409);
    const last = chat.messages.at(-1);
    const question = last?.role === 'assistant' ? chat.messages.at(-2) : last;
    if (!question || question.role !== 'user') return c.json({ error: 'There is no message to retry.' }, 400);
    const parsed = parseImages(body.images);
    if ('error' in parsed) return c.json({ error: parsed.error }, 400);
    const { images } = parsed;
    const model = await modelNow();
    if (images.length > 0 && !can(model, 'vision')) {
      return c.json({ error: `The current model (${model.name}) can't read images. Send the message without them, or ask an admin to switch back.` }, 400);
    }
    const trimmed = last!.role === 'assistant' ? locked!.update(user.id, id, key, (now) => ({ ...now, messages: now.messages.filter((m) => m.id !== last!.id) })) : chat;
    if (!trimmed) return c.json(notFound, 404);
    lockedSearches.forget(k);
    const before = trimmed.messages.filter((m) => m.id < question.id);
    const decision = thinkingFor(
      model,
      decideThinking(body.think, body.effort, question.content, before.findLast((m) => m.role === 'assistant')?.content, images.length > 0 || question.image_count > 0),
    );
    const search = searchFor(model);
    const notes = notesFor(model);
    const drawing = drawingFor(model, user);
    const firstMessage = before.some((m) => m.role === 'user') ? undefined : question.content;
    const turn = await lockedPrompt(user, key, trimmed, question.content, images, decision, search, notes, drawing);
    const noExtraction = !!question.no_extraction;
    return streamReply(c, lockedTarget(user, id, key, { firstMessage, noExtraction }), turn, {
      userMessageId: question.id,
      firstMessage,
      decision,
      search,
      notes,
      drawing,
      model: model.name,
      noExtraction,
    });
  });

  // Stopping needs no key: it only ends a reply already running for this user's chat.
  api.post('/locked/:id/stop', (c) => {
    const id = parseId(c.req.param('id'));
    return c.json({ stopped: !!id && replying.stop(lockedKeyOf(c.get('user').id, id), c.get('user').id) });
  });

  api.post('/locked/:id/search', async (c) => {
    const u = await unlocked(c);
    if (u instanceof Response) return u;
    const { user, key, body } = u;
    const found = lockedChat(c, user, key);
    if (found instanceof Response) return found;
    const { id } = found;
    const k = lockedKeyOf(user.id, id);
    if (replying.running(k, user.id)) return c.json(busy, 409);
    if (typeof body.approve !== 'boolean') return c.json({ error: 'Say whether to search (approve: true or false).' }, 400);
    const waiting = lockedSearches.take(k, user.id);
    if (!waiting) {
      return c.json({ error: 'That search request is gone (it expired, or hearth restarted). Tap Retry to ask again.' }, 409);
    }
    const pending = { ...waiting, prompt: withTodaysDate(waiting.prompt, waiting.askedAt, nowDate()) };
    const approved = body.approve === true && !!deps.webSearch;
    searchCount.inc({ outcome: approved ? 'approved' : 'declined' });
    const turn = approved ? searchTurn(pending, deps.webSearch!, `locked chat ${id}`) : declinedTurn(pending);
    const model = await modelNow();
    const noExtraction = !!found.chat.messages.find((m) => m.id === pending.userMessageId)?.no_extraction;
    return streamReply(c, lockedTarget(user, id, key, { firstMessage: pending.firstMessage, noExtraction }), turn, {
      userMessageId: pending.userMessageId,
      firstMessage: pending.firstMessage,
      decision: thinkingFor(model, pending.decision),
      searches: pending.searches,
      search: searchFor(model),
      notes: notesFor(model),
      drawing: drawingFor(model, user),
      model: model.name,
      noExtraction,
      ...(approved ? { searching: pending.query } : {}),
    });
  });

  // What became of a reply's picture card, from the page (the drawing routes keep nothing for a locked chat): checked
  // as a private chat's is, plus its seed and tier, so Draw it again works after a reload.
  api.post('/locked/:id/drawing', async (c) => {
    const u = await unlocked(c);
    if (u instanceof Response) return u;
    const { user, key, body } = u;
    const found = lockedChat(c, user, key);
    if (found instanceof Response) return found;
    const read = readDrawing(body.drawing);
    if (!read) return c.json({ error: "That isn't a picture card." }, 400);
    const sent = body.drawing as { seed?: unknown; tier?: unknown };
    const drawing = { ...read, ...(isSeed(sent.seed) ? { seed: sent.seed } : {}), ...(isTier(sent.tier) ? { tier: sent.tier } : {}) };
    const messageId = body.messageId;
    const kept = locked!.update(user.id, found.id, key, (chat) =>
      chat.messages.some((m) => m.id === messageId && m.role === 'assistant' && m.drawing)
        ? { ...chat, messages: chat.messages.map((m) => (m.id === messageId ? { ...m, drawing } : m)) }
        : undefined,
    );
    return kept ? c.json({ ok: true }) : c.json(notFound, 404);
  });

  // Deletes one of their messages, and the reply after it when asked.
  api.post('/locked/:id/delete-message', async (c) => {
    const u = await unlocked(c);
    if (u instanceof Response) return u;
    const { user, key, body } = u;
    const found = lockedChat(c, user, key);
    if (found instanceof Response) return found;
    if (replying.running(lockedKeyOf(user.id, found.id), user.id)) return c.json(busy, 409);
    const deleted: number[] = [];
    locked!.update(user.id, found.id, key, (chat) => {
      const at = chat.messages.findIndex((m) => m.id === body.messageId && m.role === 'user');
      if (at === -1) return undefined;
      const next = chat.messages[at + 1];
      deleted.push(chat.messages[at]!.id, ...(body.withReply === true && next?.role === 'assistant' ? [next.id] : []));
      return { ...chat, messages: chat.messages.filter((m) => !deleted.includes(m.id)) };
    });
    return deleted.length ? c.json({ deleted }) : c.json(notFound, 404);
  });

  // A title they gave it (the ✎ in the locked list), sealed with the rest. It stays theirs: the model's title after the
  // first reply only replaces the one taken from the first message, and nothing retitles a locked chat later (the
  // worker never has the key).
  api.post('/locked/:id/title', async (c) => {
    const u = await unlocked(c);
    if (u instanceof Response) return u;
    const title = typedTitle(u.body.title);
    if (!title) return c.json(badTitle, 400);
    const id = parseId(c.req.param('id') ?? '');
    const renamed = id && locked!.update(u.user.id, id, u.key, (chat) => ({ ...chat, title }));
    return renamed ? c.json({ ok: true }) : c.json(notFound, 404);
  });

  // Suggest in that rename box: as a stored chat's, from their side of the chat, read with the key. Nothing is saved.
  api.post('/locked/:id/title-suggestion', async (c) => {
    const u = await unlocked(c);
    if (u instanceof Response) return u;
    const found = lockedChat(c, u.user, u.key);
    if (found instanceof Response) return found;
    return suggestion(c, () => lockedTitleLines(found.chat), u.body.avoid);
  });

  // Their locked memories (locked-memories.ts), listed, changed and forgotten only with the key, like the chats. A path
  // of its own, apart from /locked/:id.
  api.post('/locked-memories', async (c) => {
    const u = await unlocked(c);
    if (u instanceof Response) return u;
    return c.json({ memories: forPage(locked!.memories(u.user.id, u.key)) });
  });

  api.post('/locked-memories/:id', async (c) => {
    const u = await unlocked(c);
    if (u instanceof Response) return u;
    const id = parseId(c.req.param('id') ?? '');
    const content = cleanMemoryText(u.body.content);
    if (!content) return c.json({ error: `A memory is one line of text, at most ${MAX_MEMORY_CHARS} characters.` }, 400);
    const now = locked!.memories(u.user.id, u.key).memories.find((m) => m.id === id);
    if (!now) return c.json(notFound, 404);
    // New vectors first (best effort, outside the write), then into the set as it is by then.
    const changed = await rewritten(now, content, deps.embed, nowDate());
    const saved = locked!.updateMemories(u.user.id, u.key, (set) =>
      set.memories.some((m) => m.id === id) ? { ...set, memories: set.memories.map((m) => (m.id === id ? changed : m)) } : undefined,
    );
    return saved ? c.json({ memories: forPage(saved) }) : c.json(notFound, 404);
  });

  api.post('/locked-memories/:id/forget', async (c) => {
    const u = await unlocked(c);
    if (u instanceof Response) return u;
    const id = parseId(c.req.param('id') ?? '');
    const saved = locked!.updateMemories(u.user.id, u.key, (set) =>
      set.memories.some((m) => m.id === id) ? { ...set, memories: set.memories.filter((m) => m.id !== id) } : undefined,
    );
    return saved ? c.json({ memories: forPage(saved) }) : c.json(notFound, 404);
  });

  // Deleting a whole locked chat takes the key too: someone holding the unlocked phone can't clear them out.
  api.post('/locked/:id/delete', async (c) => {
    const u = await unlocked(c);
    if (u instanceof Response) return u;
    const id = parseId(c.req.param('id') ?? '');
    if (!id || !locked!.remove(u.user.id, id)) return c.json(notFound, 404);
    const k = lockedKeyOf(u.user.id, id);
    replying.stop(k, u.user.id);
    lockedSearches.forget(k);
    return c.json({ ok: true });
  });
}
