import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent, type DragEvent, type FormEvent, type KeyboardEvent } from 'react';
import {
  api,
  ApiError,
  isLockedAgain,
  type ContextUse,
  type Message,
  type PrivateMessage,
  type Recalled,
  type Remembered,
  type SlotDebug,
  type Source,
  type StreamEvent,
  type SummaryFold,
} from './api.ts';
import { imageFiles, MAX_ATTACHMENTS, shrinkImage } from './images.ts';
import { MessageMarkdown } from './Markdown.tsx';
import { WordLookup } from './WordLookup.tsx';
import { SpeakButton } from './SpeakButton.tsx';
import { DrawingCards, LaterSpotsContext, pictureOf, picturesVersion, watchPictures, type LaterSpots, type PictureKey } from './DrawingCard.tsx';
import { DeleteMessageDialog } from './DeleteMessageDialog.tsx';
import type { Drawing, DrawTier } from '../../shared/drawing.ts';
import { speechText } from '../../shared/speech.ts';
import { plainSymbols } from '../../shared/plain-symbols.ts';
import { DEFAULT_LOCKED_WORD } from '../../shared/locked-word.ts';
import { NO_EXTRACTION_HELP, NO_EXTRACTION_LABEL, NO_EXTRACTION_LOCKED_HELP, parseNoExtraction } from '../../shared/no-extraction.ts';
import { pendingText } from '../../shared/pending-text.ts';
import { EFFORT_LABEL, EFFORTS, higherEffort, isEffort, type Effort } from '../../shared/think-effort.ts';
import { timeGap } from '../../shared/time-gap.ts';
import { saidAt } from '../../shared/chat-span.ts';
import { memoryProgressLine, type MemoryProgress } from '../../shared/memory-progress.ts';

/** No tiers: one shared empty list, so memoised bubbles don't see a new one each render. */
const NO_TIERS: DrawTier[] = [];

type Props = {
  id: number | undefined;
  name: string;
  /** What the user calls their assistant: used where the assistant itself acts (the chat box, a search request). */
  assistant: string;
  /** The word that lists locked chats in Search chats, named in a locked chat's note. */
  lockedWord?: string;
  /** A message to scroll to and highlight once the chat loads (from search). */
  focusMessageId?: number;
  onCreated: (id: number) => void;
  onChanged: () => void;
  onError: (err: unknown) => void;
  /** How full the chat's context is, for the meter in the title bar; null when there's no chat. */
  onContext: (context: ContextUse | null) => void;
  /**
   * A private chat: held in this page only and sent whole with each message; the server saves none
   * of it. `id` is ignored. Leaving the view (or the page) ends it.
   */
  privateChat?: boolean;
  /** A private chat reports whether it has messages, so leaving it can ask first. */
  onPrivateMessages?: (has: boolean) => void;
  /** A private chat kept as a locked one ("Keep it"): its messages, as a private turn sends them. */
  onKeepLocked?: (messages: PrivateMessage[]) => void;
  /**
   * A locked chat (server/locked-chats.ts): saved, sealed with the key this page holds, which goes with every request.
   * `id` is undefined until the first message makes the chat. `id` (the stored chat's) is ignored.
   */
  locked?: { id: number | undefined; key: string };
  /** A locked chat was made by this view's first message. */
  onLockedCreated?: (id: number) => void;
  /** The server no longer takes the key this page holds: ask for the PIN again. */
  onLockedAgain?: () => void;
  /** A locked chat's title, when it's opened or hearth names it. */
  onTitle?: (title: string | null) => void;
  /** When the chat ran (its first and last message, SQLite UTC), for the title bar; null when empty. */
  onSpan?: (span: { first: string; last: string } | null) => void;
  /** Show when each message was sent (Settings, Debug). */
  showTimes?: boolean;
  /** Admins: show the model slot under each reply that streams in (Settings, Debug). */
  showSlots?: boolean;
  /** The tiers this user may draw with (Fast, Hi-Res), on a reply that offered a picture; none: no Draw button. */
  drawTiers?: DrawTier[];
  /** The model that changes pictures, if this user may (`/me`'s drawEdit): its name. */
  drawEdit?: string;
};

/**
 * A message as shown here. `note` is this session's timing line ("Answered in 12.3 seconds");
 * `fast` marks a reply that answered without thinking, to offer re-answering with thinking;
 * `selfCorrected` marks a fast reply that caught itself mid-answer, the strongest case for it;
 * `effort` is how hard a reply thought, to offer thinking harder. All three are known only for
 * replies that arrived on this page (the server doesn't store them).
 * `previews` are images sent from this page, kept in this tab only: the server never stores
 * them, so after a reload a message shows hearth's description of its images instead.
 */
type ViewMessage = Message & {
  note?: string;
  /** Admins' debug view (Show slots): the slot each of its model calls ran on, and Ollama's timings. */
  slotDebug?: SlotDebug;
  fast?: boolean;
  selfCorrected?: boolean;
  effort?: Effort;
  previews?: string[];
};

const seconds = (ms: number) => (ms / 1000).toFixed(1);

/**
 * The debug line under a reply (Settings, Debug, Show slots): the slot each model call ran on and why, any wait,
 * then how long Ollama took to read each prompt (well under a second when the chat was still in the slot's cache).
 */
export function slotLine(debug: SlotDebug): string {
  const where = debug.slots.map((s) => {
    const slot = s.slot === undefined ? "Ollama's pick" : `slot ${s.slot}${s.why ? ` (${s.why})` : ''}`;
    return s.waitedMs >= 100 ? `${slot}, waited ${seconds(s.waitedMs)}s` : slot;
  });
  const reads = debug.stats.map((t) => `read ${t.promptTokens} tokens in ${seconds(t.promptMs)}s`);
  return [where.join(', '), reads.join(', ')].filter(Boolean).join(' · ');
}

let tempId = 0;
const localMessage = (role: Message['role'], content: string, previews: string[] = []): ViewMessage => ({
  id: --tempId,
  role,
  content,
  image_count: previews.length,
  image_note: null,
  sources: null,
  // Now, in the server's format (SQLite UTC), so a break before a message just sent shows at once.
  created_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
  ...(previews.length ? { previews } : {}),
});

/** What the chat says where older messages were folded into the summary; the nth fold gets the nth line. */
const FOLD_LINES = [
  'This chat is going strong! I folded the earliest messages into my notes to make room.',
  "Still going! The early part of our chat now lives in my summary, so I can keep up.",
  "We've covered a lot of ground. I tucked the oldest messages into my notes and carried on.",
  'Making room again: the start of this chat is now a summary I keep in mind.',
];
const foldLine = (n: number) => FOLD_LINES[n % FOLD_LINES.length]!;
const foldDetail = (fold: SummaryFold) =>
  `${fold.folded} message${fold.folded === 1 ? '' : 's'} folded into hearth's summary of this chat. They're still here to read; hearth now works from the summary instead.`;

const DROPPED = 'The connection dropped before the reply finished. Reload to see what was saved.';
const PRIVATE_DROPPED = "The connection dropped before the reply finished. A private reply isn't kept anywhere, so it's lost: Retry to ask again.";

/** A private chat's id: random, made here. Not crypto.randomUUID, which needs HTTPS (hearth runs on plain HTTP on a LAN). */
const newPrivateId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

/** The chat as a private request sends it: no ids or image bytes, and when each was sent, for the model's sense of time. */
const privateHistory = (messages: ViewMessage[]): PrivateMessage[] =>
  messages.map((m) => ({ role: m.role, content: m.content, imageCount: m.image_count, sources: m.sources, at: m.created_at, drawing: m.drawing ?? null }));
/** How often a page that lost its stream checks whether the reply is saved yet. */
const CATCH_UP_POLL_MS = 2000;

// The Think setting is a per-browser preference; storage can be unavailable (private mode).
// Auto lets the server decide per message; On and Off override it.
type ThinkSetting = 'auto' | 'on' | 'off';
const THINK_KEY = 'hearth.think';
const NEXT_SETTING: Record<ThinkSetting, ThinkSetting> = { auto: 'on', on: 'off', off: 'auto' };
const loadThink = (): ThinkSetting => {
  try {
    const v = localStorage.getItem(THINK_KEY);
    // Before Auto existed: '1' was On, and '0' was the old default, which Auto replaces.
    return v === 'on' || v === '1' ? 'on' : v === 'off' ? 'off' : 'auto';
  } catch {
    return 'auto';
  }
};
const saveThink = (setting: ThinkSetting) => {
  try {
    localStorage.setItem(THINK_KEY, setting);
  } catch {}
};
const wire = (s: ThinkSetting) => (s === 'auto' ? 'auto' : s === 'on');

// How hard to think when hearth thinks (On, or Auto deciding to): also per browser.
const EFFORT_KEY = 'hearth.effort';
const loadEffort = (): Effort => {
  try {
    const v = localStorage.getItem(EFFORT_KEY);
    return isEffort(v) ? v : 'medium';
  } catch {
    return 'medium';
  }
};
const saveEffort = (effort: Effort) => {
  try {
    localStorage.setItem(EFFORT_KEY, effort);
  } catch {}
};
const EFFORT_HELP: Record<Effort, string> = {
  medium: 'Thinking effort: Medium. The tested default, enough for checking French; about 10 seconds of thinking at most.',
  high: 'Thinking effort: High. Twice the thinking room, for harder questions; up to about 20 seconds more.',
  max: 'Thinking effort: Max. Four times the room, for the hardest questions; up to about 40 seconds more.',
};
const thinkHelp = (setting: ThinkSetting, assistant: string): string =>
  ({
    auto: `Think: Auto. ${assistant} thinks first when you ask it to check or grade French, answer a quiz, or explain a grammar rule; otherwise it answers fast.`,
    on: 'Think: On. Every reply reasons first: slower (up to about half a minute), more careful.',
    off: 'Think: Off. Every reply is fast, with no reasoning first.',
  })[setting];

export function ConversationView({
  id: storedId,
  name,
  assistant,
  lockedWord = DEFAULT_LOCKED_WORD,
  focusMessageId,
  onCreated,
  onChanged,
  onError,
  onContext,
  privateChat = false,
  onPrivateMessages,
  onKeepLocked,
  locked,
  onLockedCreated,
  onLockedAgain,
  onTitle,
  onSpan,
  showTimes = false,
  showSlots = false,
  drawTiers = NO_TIERS,
  drawEdit,
}: Props) {
  // The chat on the server: a stored chat's id, or a locked chat's (numbered apart, in its own table).
  const id = privateChat ? undefined : locked ? locked.id : storedId;
  // The locked chat's key, for the callbacks below that outlive a render.
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  // Where the page keeps a reply's picture: a locked chat's replies are numbered within the chat, so its id goes too.
  const pictureKeyOf = (messageId: number): PictureKey => (locked ? `locked:${locked.id ?? 'new'}:${messageId}` : messageId);
  // Opens the chat on the server: a stored one, or a locked one with the key.
  const fetchChat = (chatId: number) =>
    locked ? api.lockedOpen(chatId, locked.key) : api.conversation(chatId).then((r) => ({ ...r, title: r.conversation.title }));
  /** A refusal of the locked chats' key: the page asks for the PIN again. True if it was one. */
  const lockedAgain = (err: unknown) => {
    if (!isLockedAgain(err)) return false;
    onLockedAgain?.();
    return true;
  };
  const [messages, setMessages] = useState<ViewMessage[]>([]);
  // A locked chat's progress reading memories (the line at the end of the chat).
  const [memoryRead, setMemoryRead] = useState<MemoryProgress | null>(null);
  // A private chat's id for the server (its reply, stop and search card), for the life of this view.
  const [privateId] = useState(newPrivateId);
  // When the current reply was asked for, and a clock that ticks while it's pending.
  const startedRef = useRef(0);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [now, setNow] = useState(0);
  const [streamText, setStreamText] = useState<string | null>(null);
  const [queued, setQueued] = useState(false);
  const [loading, setLoading] = useState(false);
  const [think, setThink] = useState<ThinkSetting>(loadThink);
  const [effort, setEffort] = useState<Effort>(loadEffort);
  const [thinkingTokens, setThinkingTokens] = useState(0);
  // The cap and effort of the reply in progress, when it thinks.
  const [thinkingBudget, setThinkingBudget] = useState<number | null>(null);
  const [replyEffort, setReplyEffort] = useState<Effort | null>(null);
  // Why Auto chose to think for the reply in progress, if it did.
  const [autoReason, setAutoReason] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  // Images waiting to be sent with the draft, already shrunk, as data URLs.
  const [attachments, setAttachments] = useState<string[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState('');
  // Messages to highlight for a moment, and the one to scroll to: a search hit, or an exchange a reply recalled.
  const [highlight, setHighlight] = useState<{ focus: number; ids: number[] } | undefined>(undefined);
  // When each message on the page was said, for the "Recalled" line's links. Rebuilt only when the
  // messages change, so typing doesn't re-render the replies that carry the line.
  const saidAtById = useMemo(() => new Map(messages.map((m) => [m.id, m.created_at])), [messages]);
  // The picture each offer to change one starts from, while this page has it: the photo the user sent last (kept in
  // this tab only), or the last picture drawn here before that reply. Pictures are never stored, so after a reload
  // there's none, and the card offers only a new one.
  const picturesSeen = useSyncExternalStore(watchPictures, picturesVersion);
  const editSources = useMemo(() => {
    void picturesSeen;
    const found = new Map<number, string>();
    let photo: string | undefined;
    let picture: string | undefined;
    for (const m of messages) {
      if (m.role === 'assistant' && m.drawing?.edit) {
        const source = m.drawing.edit === 'photo' ? photo : picture;
        if (source) found.set(m.id, source);
      }
      if (m.role === 'user' && m.previews?.length) photo = m.previews.at(-1);
      if (m.role === 'assistant' && m.drawing) picture = pictureOf(pictureKeyOf(m.id)) ?? picture;
    }
    return found;
    // pictureKeyOf changes only with the chat, and the messages change with it.
  }, [messages, picturesSeen]);
  const timeOf = useCallback(
    (id: number) => {
      const created = saidAtById.get(id);
      return created ? saidAt(created) : undefined;
    },
    [saidAtById],
  );
  // "Show in chat" on a recalled exchange: the whole exchange lights up, scrolled to the part that matched.
  const jumpTo = useCallback(
    (r: Recalled) => {
      const i = messages.findIndex((m) => m.id === r.start);
      if (i === -1) return;
      const ids = [r.start];
      for (let j = i + 1; j < messages.length && messages[j]!.role === 'assistant'; j++) ids.push(messages[j]!.id);
      setHighlight({ focus: ids.includes(r.best) ? r.best : r.start, ids });
    },
    [messages],
  );
  // A picture card's outcome, kept on its message: a private chat sends it back, so the model knows what it offered.
  // A locked chat keeps it on the server too (the drawing routes keep nothing for one), sealed with the rest.
  // The spot after each message, where a picture card opened by Draw another goes: the newest message's when it opens,
  // at the end of the chat, and it stays after that message from then on (LaterSpots in DrawingCard.tsx).
  const spotEls = useRef(new Map<number, HTMLElement>());
  const spotRefs = useRef(new Map<number, (el: HTMLElement | null) => void>());
  const [spotsVersion, setSpotsVersion] = useState(0);
  const spotRef = useCallback((id: number) => {
    let ref = spotRefs.current.get(id);
    if (!ref) {
      ref = (el) => {
        if ((el ?? undefined) === spotEls.current.get(id)) return;
        if (el) spotEls.current.set(id, el);
        else spotEls.current.delete(id);
        setSpotsVersion((v) => v + 1);
      };
      spotRefs.current.set(id, ref);
    }
    return ref;
  }, []);
  const latestMessages = useRef(messages);
  latestMessages.current = messages;
  const laterSpots = useMemo<LaterSpots>(
    () => ({
      spotFor: (id) => spotEls.current.get(id) ?? null,
      // A stored or locked chat's card follows a saved message (a real id the server can check); a private chat's, any.
      newest: () => {
        const ms = latestMessages.current;
        const m = privateChat ? ms.at(-1) : ms.findLast((x) => x.id > 0);
        return m ? { id: m.id, at: m.created_at } : undefined;
      },
      version: spotsVersion,
    }),
    [spotsVersion, privateChat],
  );
  const onDrawing = useCallback((messageId: number, drawing: Drawing) => {
    setMessages((ms) => ms.map((m) => (m.id === messageId ? { ...m, drawing } : m)));
    const chat = lockedRef.current;
    const chatId = chat?.id ?? createdRef.current;
    if (chat && chatId !== undefined && messageId > 0) api.lockedSetDrawing(chatId, chat.key, messageId, drawing).catch(() => undefined);
  }, []);
  // A web search the model asked for, waiting on the user's answer; and the one running now.
  const [searchRequest, setSearchRequest] = useState<string | null>(null);
  // One of the user's messages they've asked to delete (the × beside it), while the dialog is open.
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const askDelete = useCallback((messageId: number) => setDeletingId(messageId), []);
  const deleting = deletingId === null ? undefined : messages.find((m) => m.id === deletingId);
  const [searchingFor, setSearchingFor] = useState<string | null>(null);
  // The reply being written saved the model's private notes (only that it did, never what they say).
  const [notesSaved, setNotesSaved] = useState(false);
  // Show slots: the reply arriving now, its slot and timings so far.
  const [liveDebug, setLiveDebug] = useState<SlotDebug | null>(null);
  // What the reply being written drew on: earlier exchanges of this chat, and memories.
  const [drewOn, setDrewOn] = useState<{ recalled: Recalled[]; remembered: Remembered[]; for_now?: Remembered[] } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  // Set while the page waits for a reply the server kept writing after the stream dropped.
  const [catchingUp, setCatchingUp] = useState(false);
  // Where older messages were folded into the chat's summary (auto-compact), each shown as a line.
  const [folds, setFolds] = useState<SummaryFold[]>([]);
  // Bumped whenever the view changes chats, so a catch-up for the old one stops.
  const viewRef = useRef(0);
  // Set when this view created the conversation itself, so the id arriving via props
  // doesn't trigger a reload that would wipe the reply still streaming in.
  const createdRef = useRef<number | undefined>(undefined);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  // More than a screen above the newest message (scrolled up, or jumped to a recalled exchange): show "↓ Latest".
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  const toLatest = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottom.current = true;
    el.scrollTop = el.scrollHeight;
    setAwayFromBottom(false);
  };

  useEffect(() => {
    if (id !== undefined && id === createdRef.current) return;
    abortRef.current?.abort();
    viewRef.current++;
    setCatchingUp(false);
    createdRef.current = undefined;
    setStreamText(null);
    setError('');
    setMessages([]);
    setSearchRequest(null);
    setFolds([]);
    setMemoryRead(null);
    stickToBottom.current = focusMessageId === undefined;
    onContext(null);
    if (id === undefined) return;
    let cancelled = false;
    fetchChat(id).then(
      (r) => {
        if (cancelled) return;
        setMessages(r.messages);
        setSearchRequest(r.pendingSearch?.query ?? null);
        onContext(r.context);
        setFolds(r.folds);
        if ('memories' in r) setMemoryRead(r.memories);
        if (locked) onTitle?.(r.title);
        if (focusMessageId !== undefined) setHighlight({ focus: focusMessageId, ids: [focusMessageId] });
        // Opened (or reloaded) while a reply is still being written: wait for it.
        if (r.replying) void catchUp(id);
      },
      (err) => lockedAgain(err) || onError(err),
    );
    return () => {
      cancelled = true;
    };
    // fetchChat and the locked chat's key go with `id`: a view is made for one kind of chat.
  }, [id, focusMessageId, onError, onContext]);

  useEffect(() => () => abortRef.current?.abort(), []);

  // A locked chat's memory line, asked again after a reply and every 20 s while a read is pending and the page shows.
  const refreshMemoryRead = async () => {
    const key = lockedRef.current?.key;
    if (!key || id === undefined) return;
    try {
      setMemoryRead((await api.lockedMemoryProgress(id, key)).memories);
    } catch (err) {
      lockedAgain(err);
    }
  };
  const memoryReading = !!memoryRead?.reading;
  useEffect(() => {
    if (!locked || !memoryReading) return;
    const timer = setInterval(() => {
      if (!document.hidden) void refreshMemoryRead();
    }, 20_000);
    return () => clearInterval(timer);
    // refreshMemoryRead reads the key and id through refs and props that go with this view.
  }, [locked, memoryReading, id]);

  // Leaving a private chat ends it: the server stops its reply and drops a waiting search.
  useEffect(() => {
    if (!privateChat) return;
    return () => void api.endPrivate(privateId).catch(() => undefined);
  }, [privateChat, privateId]);

  const first = messages[0]?.created_at;
  const last = messages.at(-1)?.created_at;
  useEffect(() => onSpan?.(first && last ? { first, last } : null), [first, last, onSpan]);

  const hasMessages = messages.length > 0;
  useEffect(() => {
    if (!privateChat) return;
    onPrivateMessages?.(hasMessages);
    if (!hasMessages) return;
    // Closing or reloading the tab loses it: browsers that allow it ask first.
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [privateChat, hasMessages, onPrivateMessages]);

  useEffect(() => {
    if (startedAt === null) return;
    setNow(performance.now());
    const timer = setInterval(() => setNow(performance.now()), 100);
    return () => clearInterval(timer);
  }, [startedAt]);

  // Follow the reply as it streams, unless the reader has scrolled up. A layout effect, so it runs
  // before the browser paints: as a plain effect, a chat opened on reload showed its top for a frame
  // before jumping to the bottom.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [messages, streamText]);

  // While the view is at the bottom, it stays there when the chat changes size after rendering. A chat
  // opened at the bottom ended ~2,800 px above it once the web font loaded and every message re-wrapped
  // (250 messages, headless Chromium at phone width); code highlighting and images move it the same way.
  useEffect(() => {
    const el = scrollRef.current;
    const thread = el?.firstElementChild;
    if (!el || !thread) return;
    const follow = new ResizeObserver(() => {
      if (stickToBottom.current) el.scrollTop = el.scrollHeight;
    });
    follow.observe(thread);
    return () => follow.disconnect();
  }, []);

  // A message opened from search, or an exchange a reply recalled: bring it into view, and let the highlight fade.
  useEffect(() => {
    if (highlight === undefined) return;
    document.getElementById(`message-${highlight.focus}`)?.scrollIntoView({ block: 'center' });
    const timer = setTimeout(() => setHighlight(undefined), 2500);
    return () => clearTimeout(timer);
  }, [highlight]);

  /**
   * The folds to show after messages[i]: made after it and before the next stored message. This page's
   * own messages have negative ids until it reloads, so a fold is never placed after one of those.
   */
  function foldsAfter(i: number) {
    const m = messages[i]!;
    const next = messages[i + 1]?.id ?? Infinity;
    if (m.id < 0) return [];
    return folds.flatMap((f, n) => (f.afterMessageId >= m.id && (next < 0 || f.afterMessageId < next) ? [{ f, n }] : []));
  }
  const foldNote = ({ f, n }: { f: SummaryFold; n: number }) => (
    <p key={`fold-${n}`} className="fold-note" role="note" title={foldDetail(f)}>
      {foldLine(n)}
    </p>
  );

  const streaming = streamText !== null;
  const busy = streaming || catchingUp;

  /**
   * The stream dropped (a locked phone, a network change) but the server carries on with the reply.
   * Waits until the page is visible again, then checks every couple of seconds until the reply is
   * saved, and shows the chat as stored.
   */
  async function catchUp(conversationId: number) {
    const view = viewRef.current;
    setError('');
    setCatchingUp(true);
    try {
      for (;;) {
        if (document.hidden) await new Promise((r) => document.addEventListener('visibilitychange', r, { once: true }));
        if (viewRef.current !== view) return;
        const r = await fetchChat(conversationId);
        if (viewRef.current !== view) return;
        if (!r.replying) {
          setMessages(r.messages);
          setSearchRequest(r.pendingSearch?.query ?? null);
          onContext(r.context);
          setFolds(r.folds);
          if ('memories' in r) setMemoryRead(r.memories);
          onChanged();
          return;
        }
        await new Promise((r) => setTimeout(r, CATCH_UP_POLL_MS));
      }
    } catch (err) {
      if (viewRef.current !== view) return;
      if (lockedAgain(err)) return;
      if (err instanceof ApiError && err.status === 401) onError(err);
      else setError(DROPPED);
    } finally {
      if (viewRef.current === view) setCatchingUp(false);
    }
  }

  /** Stop asks the server; closing the stream alone would let the reply carry on. */
  async function stop() {
    if (privateChat) {
      await api.privateStop(privateId).catch(() => abortRef.current?.abort());
      return;
    }
    const conversationId = id ?? createdRef.current;
    if (conversationId === undefined) return abortRef.current?.abort();
    try {
      await (locked ? api.lockedStop(conversationId) : api.stop(conversationId));
    } catch {
      abortRef.current?.abort();
    }
  }

  /** Reads one reply stream into the message list. Returns false if it was refused up front. */
  async function readReply(events: AsyncIterable<StreamEvent>, controller: AbortController, conversationId?: number): Promise<boolean> {
    let reply = '';
    // The stream ended early, but the server keeps writing: catch up once this stream is cleaned up.
    let dropped = false;
    // Moves the streamed text into the message list. The text is copied first: setMessages
    // runs its updater later, and by then `reply` has been reset.
    const elapsed = () => seconds(performance.now() - startedRef.current);
    let thought = false;
    let reason: string | undefined;
    let thoughtEffort: Effort | undefined;
    let noted = false;
    let drew: { recalled: Recalled[]; remembered: Remembered[]; for_now?: Remembered[] } | undefined;
    let kept = false;
    // A picture the model offered to draw: its card goes under the reply once it's saved.
    let offered: Drawing | null = null;
    // Show slots: what the server reported for this reply's model calls (only sent to admins who asked).
    let debug: SlotDebug = { slots: [], stats: [] };
    const keepReply = (messageId?: number, note?: string, selfCorrected?: boolean, sources?: Source[]) => {
      const content = reply;
      reply = '';
      const slotDebug = debug.slots.length || debug.stats.length ? debug : undefined;
      debug = { slots: [], stats: [] };
      if (!content.trim()) return;
      const message = {
        ...localMessage('assistant', content),
        note,
        fast: !thought,
        notes_saved: noted,
        recalled: drew?.recalled,
        remembered: drew?.remembered,
        for_now: drew?.for_now,
        no_extraction: kept,
        selfCorrected,
        effort: thoughtEffort,
        sources: sources ?? null,
        drawing: offered,
        slotDebug,
      };
      setMessages((m) => [...m, messageId === undefined ? message : { ...message, id: messageId }]);
    };
    try {
      for await (const event of events) {
        if (event.type === 'start') {
          // The message just sent is saved now: its real id, so it can be deleted (and found) without a reload.
          const saved = event.userMessageId;
          if (saved !== undefined)
            setMessages((ms) => {
              const i = ms.findLastIndex((m) => m.role === 'user' && m.id < 0);
              return i < 0 ? ms : ms.map((m, j) => (j === i ? { ...m, id: saved } : m));
            });
          thought = event.think === true;
          kept = event.noExtraction === true;
          reason = event.reason;
          thoughtEffort = thought ? (event.effort ?? 'medium') : undefined;
          setAutoReason(event.reason ?? null);
          setThinkingBudget(event.budget ?? null);
          setReplyEffort(thoughtEffort ?? null);
        } else if (event.type === 'queued') setQueued(true);
        else if (event.type === 'loading') setLoading(true);
        else if (event.type === 'slot' || event.type === 'stats') {
          const { type, ...info } = event;
          debug = type === 'slot' ? { ...debug, slots: [...debug.slots, info as SlotDebug['slots'][number]] } : { ...debug, stats: [...debug.stats, info as SlotDebug['stats'][number]] };
          setLiveDebug(debug);
        }
        else if (event.type === 'searching') setSearchingFor(event.query);
        else if (event.type === 'notes') {
          noted = true;
          setNotesSaved(true);
        } else if (event.type === 'recall') {
          drew = { recalled: event.recalled, remembered: event.remembered, for_now: event.for_now };
          setDrewOn(drew);
        }
        else if (event.type === 'drawing')
          offered = { prompt: event.prompt, shape: event.shape, state: 'offered', ...(event.edit ? { edit: event.edit, change: event.change ?? event.prompt } : {}) };
        else if (event.type === 'search') {
          // The model wants to search: the reply waits for the user's answer on the card.
          reply = '';
          setStreamText(null);
          setSearchRequest(event.query);
        }
        else if (event.type === 'thinking') {
          setQueued(false);
          setLoading(false);
          setThinkingTokens(event.tokens);
        } else if (event.type === 'delta') {
          setQueued(false);
          setLoading(false);
          reply += event.text;
          setStreamText(reply);
        } else if (event.type === 'done') {
          const how = thought
            ? ` · thought first (${EFFORT_LABEL[thoughtEffort ?? 'medium']}${reason ? `, auto: ${reason}` : ''})`
            : '';
          keepReply(event.messageId, `Answered in ${elapsed()} seconds${how}`, event.selfCorrected, event.sources);
          if (event.context) onContext(event.context);
          if (event.folds) setFolds(event.folds);
          setStreamText(null);
          setStartedAt(null);
          if (locked) void refreshMemoryRead();
        } else if (event.type === 'stopped') {
          keepReply(event.messageId, `Stopped after ${elapsed()} seconds`);
          setStreamText(null);
        } else if (event.type === 'error') {
          keepReply();
          setStreamText(null);
          setError(event.error);
        } else if (event.type === 'title') {
          if (locked) onTitle?.(event.title);
          onChanged();
        }
      }
      // The stream ended without done, stopped or error: the connection dropped mid-reply.
      if (reply) dropped = true;
      return true;
    } catch (err) {
      if (controller.signal.aborted) keepReply(undefined, `Stopped after ${elapsed()} seconds`);
      else if (lockedAgain(err)) return false;
      else if (err instanceof ApiError && err.status !== 401) {
        setError(err.message);
        return false;
      } else if (err instanceof ApiError) onError(err);
      // Network failure mid-stream: the server finishes the reply; fetch it when the page is back.
      else dropped = true;
      return true;
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setQueued(false);
      setLoading(false);
      setThinkingTokens(0);
      setThinkingBudget(null);
      setReplyEffort(null);
      setAutoReason(null);
      setSearchingFor(null);
      setNotesSaved(false);
      setLiveDebug(null);
      setDrewOn(null);
      setStreamText(null);
      setStartedAt(null);
      // After a drop the sidebar refresh would fail too; catching up refreshes it once the reply is in.
      // A private reply can't be caught up on: the server never kept it.
      if (dropped && conversationId === undefined) setError(PRIVATE_DROPPED);
      else if (dropped) void catchUp(conversationId!);
      else if (!privateChat) onChanged();
    }
  }

  function begin(): AbortController {
    setError('');
    stickToBottom.current = true;
    setStreamText('');
    startedRef.current = performance.now();
    setStartedAt(startedRef.current);
    const controller = new AbortController();
    abortRef.current = controller;
    return controller;
  }

  async function attach(files: File[]) {
    if (files.length === 0) return;
    const room = MAX_ATTACHMENTS - attachments.length;
    if (files.length > room) setError(`At most ${MAX_ATTACHMENTS} images per message.`);
    try {
      const shrunk = await Promise.all(files.slice(0, Math.max(room, 0)).map(shrinkImage));
      setAttachments((a) => [...a, ...shrunk].slice(0, MAX_ATTACHMENTS));
    } catch {
      setError("That image couldn't be opened.");
    }
  }

  function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const files = imageFiles(e.clipboardData.files);
    if (files.length === 0) return;
    // Some apps put both the picture and its file name on the clipboard: keep only the picture.
    e.preventDefault();
    void attach(files);
  }

  function onDrop(e: DragEvent<HTMLFormElement>) {
    const files = imageFiles(e.dataTransfer.files);
    if (files.length === 0) return;
    e.preventDefault();
    void attach(files);
  }

  async function submit(e?: FormEvent) {
    e?.preventDefault();
    const text = draft.trim();
    const images = attachments;
    if ((!text && images.length === 0) || busy) return;
    setDraft('');
    setAttachments([]);
    setSearchRequest(null);
    // Shown as the server will store it: without "[no extraction]", labelled instead. A private chat
    // keeps nothing anyway, so there it's only dropped.
    const marked = parseNoExtraction(text);
    const pending = { ...localMessage('user', marked.content, images), no_extraction: marked.noExtraction && !privateChat };
    setMessages((m) => [...m, pending]);
    const controller = begin();
    if (privateChat) {
      const events = api.privateMessage(privateId, privateHistory([...messages, pending]), images, wire(think), effort, controller.signal);
      if (!(await readReply(events, controller))) {
        setMessages((m) => m.filter((msg) => msg !== pending));
        setDraft(text);
        setAttachments(images);
      }
      return;
    }

    let conversationId = id ?? createdRef.current;
    try {
      if (conversationId === undefined) {
        if (locked) {
          const made = await api.lockedCreate(locked.key);
          conversationId = made.id;
          createdRef.current = conversationId;
          onLockedCreated?.(conversationId);
        } else {
          conversationId = (await api.createConversation()).id;
          createdRef.current = conversationId;
          onCreated(conversationId);
        }
      }
    } catch (err) {
      setStreamText(null);
      setMessages((m) => m.filter((msg) => msg !== pending));
      setDraft(text);
      setAttachments(images);
      if (!lockedAgain(err)) onError(err);
      return;
    }
    const events = locked
      ? api.lockedMessage(conversationId, locked.key, text, images, wire(think), effort, controller.signal)
      : api.sendMessage(conversationId, text, images, wire(think), effort, controller.signal);
    if (!(await readReply(events, controller, conversationId))) {
      // Refused before it was saved: take the message back out and restore the draft.
      setMessages((m) => m.filter((msg) => msg !== pending));
      setDraft(text);
      setAttachments(images);
    }
  }

  // Regenerates the answer to the last question, replacing the last reply if there is one.
  // `thinkAt` forces thinking at that effort regardless of the settings (the self-correction offer,
  // and "think harder" after a reply that thought).
  async function retry(thinkAt?: Effort) {
    if (privateChat) {
      if (busy) return;
      const asked = messages.at(-1)?.role === 'assistant' ? messages.slice(0, -1) : messages;
      setMessages(asked);
      setSearchRequest(null);
      const controller = begin();
      // The question's images, if this page still has them, go again.
      const images = asked.at(-1)?.previews ?? [];
      const history = privateHistory(asked);
      const events = thinkAt
        ? api.privateMessage(privateId, history, images, true, thinkAt, controller.signal)
        : api.privateMessage(privateId, history, images, wire(think), effort, controller.signal);
      await readReply(events, controller);
      return;
    }
    const conversationId = id ?? createdRef.current;
    if (conversationId === undefined || busy) return;
    // A locked chat's question gets its images again if this page still has them: they were never kept.
    const question = messages.at(-1)?.role === 'assistant' ? messages.at(-2) : messages.at(-1);
    setMessages((m) => (m.at(-1)?.role === 'assistant' ? m.slice(0, -1) : m));
    setSearchRequest(null);
    const controller = begin();
    const events = locked
      ? api.lockedRetry(conversationId, locked.key, question?.previews ?? [], thinkAt ? true : wire(think), thinkAt ?? effort, controller.signal)
      : thinkAt
        ? api.retry(conversationId, true, thinkAt, controller.signal)
        : api.retry(conversationId, wire(think), effort, controller.signal);
    await readReply(events, controller, conversationId);
  }

  // Deletes a message of theirs, and the reply after it when asked: by the server in a stored chat, from the page in a
  // private one. An error to show in the dialog, or undefined once it's done.
  async function removeMessage(target: ViewMessage, withReply: boolean): Promise<string | undefined> {
    const at = messages.findIndex((m) => m.id === target.id);
    const next = messages[at + 1];
    let gone = [target.id, ...(withReply && next?.role === 'assistant' ? [next.id] : [])];
    if (!privateChat) {
      const conversationId = id ?? createdRef.current;
      if (conversationId === undefined) return "Couldn't find this chat.";
      try {
        gone = (locked ? await api.lockedDeleteMessage(conversationId, locked.key, target.id, withReply) : await api.deleteMessage(conversationId, target.id, withReply)).deleted;
      } catch (err) {
        if (lockedAgain(err)) return undefined;
        return err instanceof ApiError ? err.message : "Couldn't reach hearth to delete it.";
      }
    }
    setMessages((ms) => ms.filter((m) => !gone.includes(m.id)));
    return undefined;
  }

  // The answer to a search card. Only Search sends the query anywhere; the server enforces it.
  async function answerSearch(approve: boolean) {
    if (privateChat) {
      if (busy) return;
      setSearchRequest(null);
      const controller = begin();
      await readReply(api.privateSearch(privateId, approve, controller.signal), controller);
      return;
    }
    const conversationId = id ?? createdRef.current;
    if (conversationId === undefined || busy) return;
    setSearchRequest(null);
    const controller = begin();
    const events = locked ? api.lockedSearch(conversationId, locked.key, approve, controller.signal) : api.answerSearch(conversationId, approve, controller.signal);
    await readReply(events, controller, conversationId);
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    }
  }

  return (
    <div className={`conversation${privateChat ? ' private' : ''}${locked ? ' locked' : ''}`}>
      <div
        className="messages"
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          const below = el.scrollHeight - el.scrollTop - el.clientHeight;
          stickToBottom.current = below < 80;
          setAwayFromBottom(below > el.clientHeight);
        }}
        aria-live="polite"
        aria-busy={busy}
      >
        <div className="thread">
        {privateChat && (
          <p className="private-note" role="note">
            Private chat: not saved and not remembered. {assistant} still knows what it remembers about you, but
            nothing from here is kept. It ends when you leave or reload this page.
            {onKeepLocked && messages.length > 0 && (
              <>
                {' '}
                <button type="button" className="link" disabled={busy} onClick={() => onKeepLocked(privateHistory(messages))}>
                  Keep it as a locked chat
                </button>
              </>
            )}
          </p>
        )}
        {locked && (
          <p className="private-note locked-note" role="note">
            Locked chat: saved so you can pick it up on any device, but sealed with your PIN. It&apos;s never searched. What{' '}
            {assistant} learns here is remembered only in locked chats, sealed the same way, beside what it remembers about
            you. Type “{lockedWord}” in Search chats to find it again.
          </p>
        )}
        {messages.length === 0 && !streaming && <p className="empty">{privateChat || locked ? `Just between us, ${name}.` : `What's on your mind, ${name}?`}</p>}
        <LaterSpotsContext.Provider value={laterSpots}>
        {messages.map((m, i) => {
          // A break in the chat ("3 days later"): the model is told the same about the newest message.
          const gap = i > 0 ? timeGap(messages[i - 1]!.created_at, m.created_at) : '';
          // Folds after this message and before the next one; after the last, they go below its buttons.
          const foldsHere = i < messages.length - 1 ? foldsAfter(i) : [];
          return (
            <Fragment key={m.id}>
              {gap && (
                <p className="time-gap" role="separator">
                  <span>{gap} later</span>
                </p>
              )}
              <MessageBubble
                message={m}
                highlight={!!highlight?.ids.includes(m.id)}
                showTime={showTimes}
                showSlots={showSlots}
                drawTiers={drawTiers}
                drawEdit={drawEdit}
                onDrawing={onDrawing}
                pictureKey={pictureKeyOf(m.id)}
                recordsDrawing={!privateChat && !locked}
                noExtractionHelp={locked ? NO_EXTRACTION_LOCKED_HELP : undefined}
                editSource={editSources.get(m.id)}
                // Their own saved messages (any in a private chat), and not while a reply is being written.
                onDelete={m.role === 'user' && !busy && (privateChat || m.id > 0) ? askDelete : undefined}
                {...(m.drawing ? { assistant } : {})}
                {...(m.recalled?.length ? { timeOf, onJump: jumpTo, assistant } : {})}
              />
              {/* The last reply's own buttons, before its spot: a card opened at the end of the chat goes below them. */}
              {i === messages.length - 1 && !busy && !searchRequest && (
                <div className="retry-row">
                  <button type="button" className="link" onClick={() => retry()}>
                    {messages.at(-1)!.role === 'assistant' ? '↻ Regenerate' : '↻ Retry'}
                  </button>
                  {(messages.at(-1)!.fast || messages.at(-1)!.selfCorrected) && (
                    <button
                      type="button"
                      className="link"
                      title={
                        messages.at(-1)!.selfCorrected
                          ? `This reply corrected itself partway through. Re-answer with thinking on (${EFFORT_LABEL[effort]}).`
                          : `This reply answered without thinking. Re-answer with thinking on (${EFFORT_LABEL[effort]}): slower, and better at checking details.`
                      }
                      onClick={() => retry(effort)}
                    >
                      ↻ Re-answer with thinking
                    </button>
                  )}
                  {(() => {
                    // After a reply that thought: offer the next level up, until Max.
                    const used = messages.at(-1)!.effort;
                    const harder = used && higherEffort(used);
                    return harder ? (
                      <button
                        type="button"
                        className="link"
                        title={`This reply thought at ${EFFORT_LABEL[used]}. Re-answer with more room to think: ${EFFORT_LABEL[harder]}. Slower.`}
                        onClick={() => retry(harder)}
                      >
                        ↻ Think harder ({EFFORT_LABEL[harder]})
                      </button>
                    ) : null;
                  })()}
                </div>
              )}
              <div className="later-pictures" ref={spotRef(m.id)} />
              {foldsHere.map(foldNote)}
            </Fragment>
          );
        })}
        </LaterSpotsContext.Provider>
        {streaming &&
          (streamText ? (
            <>
              <MessageBubble
                message={{
                  role: 'assistant',
                  content: streamText,
                  notes_saved: notesSaved,
                  recalled: drewOn?.recalled,
                  remembered: drewOn?.remembered,
                  for_now: drewOn?.for_now,
                  slotDebug: liveDebug ?? undefined,
                }}
                timeOf={timeOf}
                onJump={jumpTo}
                assistant={assistant}
                showSlots={showSlots}
                streaming
              />
              <p className="reply-note" aria-hidden="true">
                {seconds(now - (startedAt ?? now))}s
              </p>
            </>
          ) : (
            <div className="message assistant pending">
              {pendingText({
                searchingFor,
                queued,
                loading,
                thinkingTokens,
                thinkingBudget,
                effortLabel: replyEffort ? EFFORT_LABEL[replyEffort] : null,
                autoReason,
                waitedMs: now - (startedAt ?? now),
                writingNotes: notesSaved,
              })}
              {/* Hidden from screen readers: a number changing ten times a second would drown them out. */}
              <span className="elapsed" aria-hidden="true">
                {seconds(now - (startedAt ?? now))}s
              </span>
            </div>
          ))}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        {catchingUp && !streaming && (
          <div className="message assistant pending">Still writing… the reply carried on while you were away</div>
        )}
        {!busy && searchRequest && (
          <div className="search-card" role="group" aria-label="Web search request">
            <p>{assistant} wants to search the web for:</p>
            <p className="search-query">{searchRequest}</p>
            <p className="small muted">
              Nothing is searched unless you say so. The query goes to your SearXNG, which asks Google, Bing and other engines.
            </p>
            <div className="search-actions">
              <button type="button" onClick={() => answerSearch(true)}>
                Search
              </button>
              <button type="button" className="link" onClick={() => answerSearch(false)}>
                Answer without searching
              </button>
            </div>
          </div>
        )}
        {messages.length > 0 && foldsAfter(messages.length - 1).map(foldNote)}
        {locked && memoryRead && !streaming && (() => {
          const line = memoryProgressLine(memoryRead, (at) => saidAt(at));
          return line ? <p className="small muted memory-progress" role="status">{line}</p> : null;
        })()}
        </div>
        {awayFromBottom && (
          <div className="to-latest">
            <button type="button" onClick={toLatest} aria-label="Go to the newest message">
              ↓ Latest
            </button>
          </div>
        )}
      </div>
      <WordLookup scroller={scrollRef} />
      {deleting && (
        <DeleteMessageDialog
          excerpt={deleting.content.length > 160 ? `${deleting.content.slice(0, 160)}…` : deleting.content || '(a picture)'}
          replyFollows={messages[messages.findIndex((m) => m.id === deleting.id) + 1]?.role === 'assistant'}
          assistant={assistant}
          privateChat={!!privateChat}
          onDelete={(withReply) => removeMessage(deleting, withReply)}
          onClose={() => setDeletingId(null)}
        />
      )}

      <form className="composer" onSubmit={submit} onDragOver={(e) => e.preventDefault()} onDrop={onDrop}>
        {!privateChat && parseNoExtraction(draft).noExtraction && (
          <p className="composer-hint" role="status">
            {NO_EXTRACTION_LABEL}: {locked ? NO_EXTRACTION_LOCKED_HELP : NO_EXTRACTION_HELP}
          </p>
        )}
        {attachments.length > 0 && (
          <ul className="attachments" aria-label="Images to send">
            {attachments.map((src, i) => (
              <li key={i}>
                <img src={src} alt={`Image ${i + 1} to send`} />
                <button
                  type="button"
                  className="icon"
                  aria-label={`Remove image ${i + 1}`}
                  onClick={() => setAttachments((a) => a.filter((_, j) => j !== i))}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}
        <label className="visually-hidden" htmlFor="composer-input">
          Message
        </label>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            void attach(imageFiles(e.target.files));
            e.target.value = '';
          }}
        />
        <button
          type="button"
          className="attach"
          title="Add images (or paste or drop them here). hearth describes them after replying and keeps only the description."
          aria-label="Add images"
          disabled={attachments.length >= MAX_ATTACHMENTS}
          onClick={() => fileInputRef.current?.click()}
        >
          +
        </button>
        <textarea
          id="composer-input"
          rows={1}
          placeholder={privateChat ? `Message ${assistant} privately` : `Message ${assistant}`}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          autoFocus
        />
        <button
          type="button"
          className={`think-toggle ${think}`}
          title={`${thinkHelp(think, assistant)} Click to change.`}
          aria-label={thinkHelp(think, assistant)}
          onClick={() => {
            const next = NEXT_SETTING[think];
            setThink(next);
            saveThink(next);
          }}
        >
          Think: {think === 'auto' ? 'Auto' : think === 'on' ? 'On' : 'Off'}
        </button>
        {think !== 'off' && (
          <button
            type="button"
            className={`effort-toggle ${effort}`}
            title={`${EFFORT_HELP[effort]} Click to change.`}
            aria-label={EFFORT_HELP[effort]}
            onClick={() => {
              const next = EFFORTS[(EFFORTS.indexOf(effort) + 1) % EFFORTS.length]!;
              setEffort(next);
              saveEffort(next);
            }}
          >
            {EFFORT_LABEL[effort]}
          </button>
        )}
        {busy ? (
          <button type="button" className="stop" onClick={() => void stop()}>
            Stop
          </button>
        ) : (
          <button type="submit" disabled={!draft.trim() && attachments.length === 0}>
            Send
          </button>
        )}
      </form>
    </div>
  );
}

type BubbleProps = {
  message: Pick<ViewMessage, 'role' | 'content'> & Partial<ViewMessage>;
  highlight?: boolean;
  /** The reply still arriving: no Raw button yet. */
  streaming?: boolean;
  /** For the "Recalled" line: when a message of this chat was said (none if it isn't on the page), a jump to an exchange, and the assistant's name. */
  timeOf?: (id: number) => string | undefined;
  onJump?: (r: Recalled) => void;
  assistant?: string;
  /** Show when it was sent (Settings, Debug). */
  showTime?: boolean;
  /** Admins: show a reply's slot line, when it has one (Settings, Debug). */
  showSlots?: boolean;
  /** The tiers this user may draw with on a reply's picture card; none: no Draw button. */
  drawTiers?: DrawTier[];
  drawEdit?: string;
  /** What became of a reply's picture card (drawn, declined), kept on the message so a private chat sends it back. */
  onDrawing?: (messageId: number, drawing: Drawing) => void;
  /** Where the page keeps this reply's picture (its id; a locked chat's says which chat). */
  pictureKey?: PictureKey;
  /** The drawing routes record the card's outcome on this reply (a stored chat's); otherwise the chat keeps it. */
  recordsDrawing?: boolean;
  /** What "Not remembered" means here, if not a stored chat's (a locked chat's). */
  noExtractionHelp?: string;
  /** For a card offering to change a picture: that picture, while this page has it. */
  editSource?: string;
  /** For their own messages: the × beside it, to delete it (and the reply after it), by its id. */
  onDelete?: (messageId: number) => void;
};

/** When a message was sent, in this browser's time zone: "5:15 PM", with the day when it isn't today. */
function sentLabel(sqliteUtc: string): { short: string; full: string } {
  const at = new Date(`${sqliteUtc.replace(' ', 'T')}Z`);
  const time = at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const days = (Date.now() - at.getTime()) / 86_400_000;
  const short =
    at.toDateString() === new Date().toDateString()
      ? time
      : days < 6
        ? `${at.toLocaleDateString([], { weekday: 'short' })} ${time}`
        : `${at.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
  return { short, full: at.toLocaleString([], { dateStyle: 'full', timeStyle: 'medium' }) };
}

// Memoized: every keystroke in the composer re-renders this view, and re-parsing every message's
// Markdown made typing lag in long chats (~36 ms a key at 166 messages). A message re-renders only
// when it, or its highlight, changes.
/** A fenced code block (``` or ~~~) anywhere in the text: the only replies that get Show raw. */
const hasCodeFence = (text: string) => /^ {0,3}(`{3,}|~{3,})/m.test(text);

const MessageBubble = memo(function MessageBubble({
  message,
  highlight,
  streaming = false,
  timeOf,
  onJump,
  assistant,
  showTime = false,
  showSlots = false,
  drawTiers = NO_TIERS,
  drawEdit,
  onDrawing,
  pictureKey,
  recordsDrawing = false,
  noExtractionHelp = NO_EXTRACTION_HELP,
  editSource,
  onDelete,
}: BubbleProps) {
  const { id, role, content } = message;
  // Raw: a reply's text exactly as stored, Markdown and all, to read or copy as sent.
  const [raw, setRaw] = useState(false);
  const className = `message ${role}${highlight ? ' highlight' : ''}`;
  const domId = id !== undefined && id > 0 ? `message-${id}` : undefined;
  // Replies only (your own messages show as you typed them), and only with a code block: on plain
  // prose, raw just shows the same words with asterisks (owner's call).
  const canShowRaw = role === 'assistant' && !streaming && hasCodeFence(content);
  // Any finished reply can be read aloud (its button hides itself when the server can't).
  const canSpeak = role === 'assistant' && !streaming;
  const sent = showTime && message.created_at ? sentLabel(message.created_at) : undefined;
  const slots = showSlots && role === 'assistant' && message.slotDebug ? slotLine(message.slotDebug) : undefined;
  const body = raw ? (
    <pre className="raw">{content}</pre>
  ) : (
    <MessageMarkdown
      text={role === 'user' ? content : plainSymbols(content)}
      typed={role === 'user'}
      // A finished, saved reply also gets a speaker per paragraph; the whole-reply one stays under it.
      speakId={canSpeak && id !== undefined ? `reply-${id}` : undefined}
    />
  );
  const block = (
    <div id={domId} className={className}>
      {role === 'user' && <MessageImages message={message} />}
      {/* That the model saved its private notes here; what they say is never sent to the app. */}
      {role === 'assistant' && message.notes_saved && <p className="notes-saved">Updated its private notes</p>}
      {role === 'assistant' && message.recalled?.length ? <RecalledLine recalled={message.recalled} timeOf={timeOf} onJump={onJump} assistant={assistant} /> : null}
      {role === 'assistant' && message.remembered?.length ? <RememberedLine items={message.remembered} /> : null}
      {role === 'assistant' && message.for_now?.length ? <ForNowLine items={message.for_now} /> : null}
      {message.no_extraction && (
        <p className="not-remembered" title={noExtractionHelp}>
          {NO_EXTRACTION_LABEL}
        </p>
      )}
      {body}
      {role === 'assistant' && message.sources?.length ? <Sources sources={message.sources} /> : null}
      {role === 'assistant' && !streaming && message.drawing ? (
        <DrawingCards
          messageId={recordsDrawing && id !== undefined && id > 0 ? id : undefined}
          pictureKey={pictureKey ?? id}
          drawing={message.drawing}
          drawTiers={drawTiers}
          drawEdit={drawEdit}
          onChange={(drawing) => id !== undefined && onDrawing?.(id, drawing)}
          {...(editSource ? { source: editSource } : {})}
          {...(assistant ? { assistant } : {})}
        />
      ) : null}
    </div>
  );
  return (
    <div className={`bubble ${role}`}>
      {onDelete && id !== undefined ? (
        // Their own message, with the × to delete it on its right.
        <div className="user-line">
          {block}
          <button type="button" className="link delete-message" aria-label="Delete this message" title="Delete this message" onClick={() => onDelete(id)}>
            ×
          </button>
        </div>
      ) : (
        block
      )}
      {(sent || canShowRaw || canSpeak || slots || (role === 'assistant' && message.note)) && (
        <div className="message-meta">
          {sent && (
            <time className="sent-at" dateTime={`${message.created_at!.replace(' ', 'T')}Z`} title={sent.full}>
              {sent.short}
            </time>
          )}
          {message.note && <p className="reply-note">{message.note}</p>}
          {slots && <p className="reply-note slot-note">{slots}</p>}
          {canSpeak && (
            <SpeakButton
              id={id !== undefined ? `reply-${id}` : `reply-${content.slice(0, 80)}`}
              text={() => speechText(content)}
              label="Read this reply aloud"
            />
          )}
          {canShowRaw && (
          <button
            type="button"
            className={`link raw-toggle${raw ? ' on' : ''}`}
            title={raw ? 'Showing the exact text. Show this message rendered' : 'Show the exact text of this message, Markdown and all'}
            onClick={() => setRaw((r) => !r)}
          >
            {/* Names what a tap does, and says so: a bare "Rendered" read as the current state. */}
            {raw ? 'Show rendered' : 'Show raw'}
          </button>
          )}
        </div>
      )}
    </div>
  );
});

const site = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
};

/** The pages a reply drew on, one pill per site (its first page). */
/**
 * "Recalled from earlier in this chat · Sat 3:10 PM · 4:05 PM": the earlier exchanges the reply looked
 * back on (lookback.ts). A time opens what the model was shown of that exchange, with "Show in chat",
 * which lights up the exchange (still on the page) at the part that matched. Replies from before that
 * was kept have nothing to show: their time jumps straight there. Hidden if none is on the page.
 */
function RecalledLine({
  recalled,
  timeOf,
  onJump,
  assistant = 'hearth',
}: {
  recalled: Recalled[];
  timeOf?: (id: number) => string | undefined;
  onJump?: (r: Recalled) => void;
  assistant?: string;
}) {
  const [open, setOpen] = useState<number | null>(null);
  const said = recalled.flatMap((r) => {
    const at = timeOf?.(r.start);
    return at ? [{ r, at }] : [];
  });
  if (said.length === 0) return null;
  const shown = said.find(({ r }) => r.start === open);
  return (
    <div className="recalled">
      <p>
        Recalled from earlier in this chat
        {said.map(({ r, at }) => (
          <Fragment key={r.start}>
            {' · '}
            <button
              type="button"
              className="link"
              aria-expanded={r.said.length ? open === r.start : undefined}
              onClick={() => (r.said.length ? setOpen(open === r.start ? null : r.start) : onJump?.(r))}
              title={r.said.length ? 'What it was shown' : 'Show where this was said'}
            >
              {at}
            </button>
          </Fragment>
        ))}
      </p>
      {shown && (
        <div className="recalled-excerpt">
          {shown.r.said.map((line, i) => (
            <p key={i}>
              <strong>{line.role === 'user' ? 'You' : assistant}:</strong> {line.text}
            </p>
          ))}
          <button type="button" className="link" onClick={() => onJump?.(shown.r)}>
            Show in chat
          </button>
        </div>
      )}
    </div>
  );
}

/** "Remembered 2 things": the memories recalled for this reply, listed when opened. */
function RememberedLine({ items }: { items: Remembered[] }) {
  return (
    <details className="remembered">
      <summary>Remembered {items.length === 1 ? '1 thing' : `${items.length} things`}</summary>
      <ul>
        {items.map((m) => (
          // A locked memory's id is its own: the two kinds number apart.
          <li key={`${m.locked ? 'l' : 'm'}${m.id}`} className={m.locked ? 'locked-memory' : undefined}>
            {m.content}
          </li>
        ))}
      </ul>
    </details>
  );
}

/**
 * "For now: 1" on a chat's first reply: the trip or visit (a "for now" memory) the reply knew about. They
 * ride on every reply, so only the first says so, where a new chat's answer can come from them.
 */
function ForNowLine({ items }: { items: Remembered[] }) {
  return (
    <details className="remembered for-now">
      <summary title="Going on for you right now: included in every chat until its date (Memories, For now)">For now: {items.length}</summary>
      <ul>
        {items.map((m) => (
          <li key={m.id}>{m.content}</li>
        ))}
      </ul>
    </details>
  );
}

function Sources({ sources }: { sources: Source[] }) {
  const bySite = new Map<string, Source>();
  for (const s of sources) if (!bySite.has(site(s.url))) bySite.set(site(s.url), s);
  return (
    <ul className="sources" aria-label="Sources">
      {[...bySite].map(([name, s]) => (
        <li key={name}>
          <a href={s.url} title={s.title} target="_blank" rel="noreferrer noopener">
            {name}
          </a>
        </li>
      ))}
    </ul>
  );
}

/** Images sent from this tab, or else what hearth kept of them: its description. */
function MessageImages({ message }: { message: BubbleProps['message'] }) {
  const count = message.image_count ?? 0;
  if (message.previews?.length) {
    return (
      <div className="message-images">
        {message.previews.map((src, i) => (
          <img key={i} src={src} alt={`Sent image ${i + 1}`} />
        ))}
      </div>
    );
  }
  if (count === 0) return null;
  const images = count === 1 ? 'Image' : `${count} images`;
  if (!message.image_note) return <p className="image-note muted">{images}, not kept and not described</p>;
  return (
    <details className="image-note">
      <summary>{images}, as hearth described {count === 1 ? 'it' : 'them'}</summary>
      {message.image_note}
    </details>
  );
}
