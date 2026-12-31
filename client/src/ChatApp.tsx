import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  ApiError,
  isLockedAgain,
  onModelHeader,
  onPauseHeader,
  onServerVersion,
  PAGE_VERSION,
  type ContextUse,
  type Conversation,
  type LockedChatItem,
  type Me,
  type PrivateMessage,
  type ModelHeader,
  type SearchHit,
  type UserSettings,
} from './api.ts';
import { chatSpan, saidAt } from '../../shared/chat-span.ts';
import { DEFAULT_LOCKED_WORD, isLockedWord } from '../../shared/locked-word.ts';
import { ContextMeter } from './ContextMeter.tsx';
import { ConversationView } from './ConversationView.tsx';
import { MemoriesView } from './MemoriesView.tsx';
import { pauseEnd } from './ModelPicker.tsx';
import { SettingsDialog } from './SettingsDialog.tsx';
import { PrivateLock } from './PrivateLock.tsx';
import { LockedUnlock } from './LockedUnlock.tsx';
import { LockedMemoriesView } from './LockedMemoriesView.tsx';
import { hideNow, showAgain, watchForLock } from './private-lock.ts';
import { setSpeechRates, stopSpeaking } from './speech.ts';
import { RenameChat } from './RenameChat.tsx';
import { PAGE_RELEASE, shortBuild } from './ReleaseNotes.tsx';

const readHash = (): number | undefined => {
  const match = /^#\/c\/(\d+)$/.exec(location.hash);
  return match ? Number(match[1]) : undefined;
};
// Either tab of the Memories page (MemoriesView keeps its tab in the hash).
const onMemoriesPage = () => location.hash === '#/memories' || location.hash === '#/memories/assistant';
const onPrivatePage = () => location.hash === '#/private';
const LEAVE_PRIVATE = "Leave this private chat? It isn't saved anywhere, so it will be gone.";
/**
 * The locked chat in the hash (#/locked/<id>, or #/locked/new for one not started yet), their locked memories
 * (#/locked/memories), or null. The memories are among the locked chats: they need the key, and go with it.
 */
const readLocked = (): number | 'new' | 'memories' | null => {
  const match = /^#\/locked\/(\d+|new|memories)$/.exec(location.hash);
  return match ? (match[1] === 'new' || match[1] === 'memories' ? match[1] : Number(match[1])) : null;
};
/** The address a reload from a locked chat comes back to: their newest normal chat opens once the list is here. */
const LATEST_HASH = '#/latest';
/**
 * Reloads hearth. From a private chat it comes back to a new normal chat instead of starting an empty private chat
 * (owner's call, 2026-12-30); from a locked chat, to their newest normal chat instead of asking for the PIN again
 * (owner's call, 2026-12-31: a locked chat that locks does the same): the chat leaves the address first.
 */
function reloadApp() {
  if (onPrivatePage()) history.replaceState(null, '', location.pathname + location.search);
  else if (readLocked() !== null) history.replaceState(null, '', location.pathname + location.search + LATEST_HASH);
  location.reload();
}

/** A search snippet with its \u0002…\u0003 matches as <mark>, never as HTML. */
function Snippet({ text }: { text: string }) {
  return (
    <>
      {text.split('\u0002').map((part, i) => {
        if (i === 0) return part;
        const [match, rest] = part.split('\u0003');
        return (
          <span key={i}>
            <mark>{match}</mark>
            {rest}
          </span>
        );
      })}
    </>
  );
}

export function ChatApp({ me, onSignedOut }: { me: Me; onSignedOut: () => void }) {
  // The assistant's name where it acts in a chat ("Message Gemma"); the Memories page updates it on a rename.
  const [assistantName, setAssistantName] = useState(me.assistantName || 'hearth');
  // This user's own settings (Settings dialog); the speed lives with the player, which reads it per press.
  const [settings, setSettings] = useState<UserSettings>(me.settings ?? { speechRates: { english: 1, french: 1 }, showTimes: false });
  useEffect(() => {
    // A server from before there was a speed per language sends none: normal speed.
    if (me.settings?.speechRates) setSpeechRates(me.settings.speechRates);
  }, [me.settings?.speechRates]);
  const saveSettings = async (patch: { showTimes?: boolean; showSlots?: boolean }) => {
    const before = settings;
    setSettings((s) => ({ ...s, ...patch }));
    try {
      setSettings(await api.saveSettings(patch));
    } catch (err) {
      setSettings(before);
      throw err;
    }
  };
  const [conversations, setConversations] = useState<Conversation[]>([]);
  // The list has arrived at least once (an empty list and one not loaded yet look alike).
  const [listLoaded, setListLoaded] = useState(false);
  // Leaving a locked chat: their newest normal chat opens once the list is here.
  const [wantLatest, setWantLatest] = useState(() => location.hash === LATEST_HASH);
  useEffect(() => {
    if (location.hash === LATEST_HASH) history.replaceState(null, '', location.pathname + location.search);
  }, []);
  const [activeId, setActiveId] = useState(readHash);
  const [showMemories, setShowMemories] = useState(onMemoriesPage);
  // A private chat in progress: a fresh number per private chat, so starting another starts clean.
  const [privateChat, setPrivateChat] = useState<number | null>(() => (onPrivatePage() ? 1 : null));
  const privateHasMessages = useRef(false);
  // The same, as state, so the lock below starts watching once the first message is there.
  const [privateHasAny, setPrivateHasAny] = useState(false);
  // The private chat is behind the lock screen (PrivateLock.tsx).
  const [locked, setLocked] = useState(false);
  // A locked chat open (server/locked-chats.ts): its id, 'new' before its first message, or null.
  const [lockedChat, setLockedChat] = useState(readLocked);
  // The key to this user's locked chats, from their PIN: held in this page only, and only while it's in use (it goes
  // when the page is hidden or idle, as a private chat locks). Never stored anywhere in the browser.
  const [lockedKey, setLockedKey] = useState<string | null>(null);
  const dropLockedKey = useCallback(() => setLockedKey(null), []);
  const [lockedTitle, setLockedTitle] = useState<string | null>(null);
  // Asking for the PIN before opening or starting a locked chat: what to do with the key.
  const [askingPin, setAskingPin] = useState<{ then: (key: string) => void } | null>(null);
  // Their locked chats, while "locked" is in Search chats; and a count bumped to fetch them again.
  const [lockedItems, setLockedItems] = useState<LockedChatItem[] | null>(null);
  const [lockedListVersion, setLockedListVersion] = useState(0);
  // Settings opened to the PIN, with why (locked chats need one).
  const [settingsNotice, setSettingsNotice] = useState('');
  const [newMenuOpen, setNewMenuOpen] = useState(false);
  const [focusMessageId, setFocusMessageId] = useState<number | undefined>(undefined);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  // The chat whose title is being edited in the list (RenameChat), and the locked chat in the locked list.
  const [renaming, setRenaming] = useState<number | null>(null);
  const [renamingLocked, setRenamingLocked] = useState<number | null>(null);
  const [error, setError] = useState('');
  // The model in use, from the X-Hearth-Model header on every answer. An admin's switch shows up on
  // this browser's next request with a notice, unless this browser made it.
  const [model, setModel] = useState<ModelHeader | undefined>(undefined);
  const [modelNotice, setModelNotice] = useState('');
  // The Settings dialog: open at the top, or at the model controls (the sidebar's Change).
  const [settingsOpen, setSettingsOpen] = useState(false);
  // An admin's pause on every model call (X-Hearth-Paused on every answer): when it ends, or null.
  const [pausedUntil, setPausedUntil] = useState<string | null>(null);
  // The open chat's context use, reported by ConversationView.
  const [context, setContext] = useState<ContextUse | null>(null);
  // When the open chat ran, from its first and last message (reported by ConversationView).
  const [span, setSpan] = useState<{ first: string; last: string } | null>(null);
  const seenModel = useRef<string | undefined>(undefined);
  // The server's build, from X-Hearth-Version on every answer. A change after this page loaded means a
  // deploy rolled out under it, so offer a reload. A mismatch from the start only shows on hover: the
  // api and web roll out minutes apart, and a reload then could land the old page again.
  const [serverVersion, setServerVersion] = useState<string | undefined>(undefined);
  const [updated, setUpdated] = useState(false);
  const firstServerVersion = useRef<string | undefined>(undefined);

  useEffect(
    () =>
      onModelHeader((m) => {
        setModel((prev) => (prev?.model === m.model && prev.isDefault === m.isDefault ? prev : m));
        const before = seenModel.current;
        seenModel.current = m.model;
        if (before === undefined || before === m.model) return;
        setModelNotice(
          m.isDefault
            ? `Back to ${m.model}, the default model.`
            : `The model is now ${m.model} (changed by an admin). The next reply may take about 15 s while it loads.`,
        );
      }),
    [],
  );

  useEffect(() => onPauseHeader(setPausedUntil), []);
  // A pause ends by itself on the server; take the banner down then too, without waiting for a request.
  useEffect(() => {
    if (!pausedUntil) return;
    const timer = setTimeout(() => setPausedUntil(null), Math.max(Date.parse(pausedUntil) - Date.now(), 0) + 1000);
    return () => clearTimeout(timer);
  }, [pausedUntil]);

  useEffect(
    () =>
      onServerVersion((version) => {
        setServerVersion(version);
        firstServerVersion.current ??= version;
        if (version !== firstServerVersion.current) setUpdated(true);
      }),
    [],
  );

  // A tab or Home Screen app in the background makes no requests: ask once when it's back in view, so a
  // deploy shows up before the next message rather than after it.
  useEffect(() => {
    const check = () => {
      if (document.visibilityState === 'visible') api.me().catch(() => {});
    };
    document.addEventListener('visibilitychange', check);
    return () => document.removeEventListener('visibilitychange', check);
  }, []);

  const handleError = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onSignedOut();
      else setError(err instanceof Error ? err.message : String(err));
    },
    [onSignedOut],
  );

  const refresh = useCallback(() => {
    api.conversations().then((list) => {
      setConversations(list);
      setListLoaded(true);
    }, handleError);
    setLockedListVersion((v) => v + 1);
  }, [handleError]);

  useEffect(refresh, [refresh]);

  const lockedOn = !!settings.lockedChats && settings.lockedChats !== 'off';
  const lockedSearch = lockedOn && isLockedWord(query, me.lockedWord);
  // Search as you type, a moment after the last keystroke. "locked" lists locked chats instead (below).
  useEffect(() => {
    const q = query.trim();
    if (!q || lockedSearch) {
      setHits(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      api.search(q).then((r) => !cancelled && setHits(r), handleError);
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, lockedSearch, handleError]);

  // The locked chats, for "locked" in Search chats: with their titles while this page holds the key.
  useEffect(() => {
    // A rename box open in that list closes with the list, and when the key goes (the titles hide again).
    if (!lockedSearch || !lockedKey) setRenamingLocked(null);
    if (!lockedSearch) {
      setLockedItems(null);
      return;
    }
    let cancelled = false;
    api.lockedList(lockedKey).then(
      (items) => !cancelled && setLockedItems(items),
      (err) => {
        if (cancelled) return;
        if (isLockedAgain(err)) setLockedKey(null);
        else handleError(err);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [lockedSearch, lockedKey, lockedListVersion, handleError]);

  // The key goes as soon as they leave the locked chats: no locked chat open and "locked" not in Search chats (owner's
  // report, 2026-12-04: after New chat, "locked" listed the titles again and opened a chat without the PIN). It runs when
  // that changes, never when the key arrives, so a key fetched on the way in (keeping a private chat as a locked one,
  // before its chat opens) stays.
  const inLockedChats = lockedChat !== null || lockedSearch;
  useEffect(() => {
    if (!inLockedChats) setLockedKey(null);
  }, [inLockedChats]);

  useEffect(() => {
    const onHash = () => {
      setActiveId(readHash());
      setShowMemories(onMemoriesPage());
      setPrivateChat((p) => (onPrivatePage() ? (p ?? 1) : null));
      setLockedChat(readLocked());
    };
    window.addEventListener('hashchange', onHash);
    window.addEventListener('popstate', onHash);
    return () => {
      window.removeEventListener('hashchange', onHash);
      window.removeEventListener('popstate', onHash);
    };
  }, []);

  /** True when it's fine to leave the current view: not a private chat with messages, or the user agreed. */
  const mayLeave = () => privateChat === null || !privateHasMessages.current || window.confirm(LEAVE_PRIVATE);
  const leavePrivate = () => {
    privateHasMessages.current = false;
    setPrivateHasAny(false);
    setPrivateChat(null);
  };

  const leaveLocked = () => {
    setLockedChat(null);
    setLockedTitle(null);
  };

  /** Opens a stored chat, or a new one; false when the user chose to stay (a private chat with messages). */
  const open = (id: number | undefined, messageId?: number) => {
    setNewMenuOpen(false);
    if (!mayLeave()) return false;
    leavePrivate();
    leaveLocked();
    history.pushState(null, '', id ? `#/c/${id}` : location.pathname);
    setActiveId(id);
    setFocusMessageId(messageId);
    setShowMemories(false);
    setSidebarOpen(false);
    setError('');
    return true;
  };

  // Leaving for anything but a locked chat takes "locked" out of Search chats, or the locked chats' list would stay in
  // the sidebar beside a normal chat (owner's report, 2026-12-04).
  const leaveLockedSearch = () => {
    if (lockedSearch) setQuery('');
  };

  /** New chat, from the sidebar. */
  const newChat = () => {
    if (open(undefined)) leaveLockedSearch();
  };

  const openPrivate = () => {
    setNewMenuOpen(false);
    if (!mayLeave()) return;
    leaveLockedSearch();
    privateHasMessages.current = false;
    setPrivateHasAny(false);
    leaveLocked();
    history.pushState(null, '', '#/private');
    setPrivateChat((p) => (p ?? 0) + 1);
    setActiveId(undefined);
    setShowMemories(false);
    setSidebarOpen(false);
    setError('');
  };

  const openMemories = () => {
    if (!mayLeave()) return;
    leaveLockedSearch();
    leavePrivate();
    leaveLocked();
    if (!onMemoriesPage()) history.pushState(null, '', '#/memories');
    setActiveId(undefined);
    setShowMemories(true);
    setSidebarOpen(false);
    setError('');
  };

  /** Settings, at the PIN, saying why: locked chats need one (set again once, if it was set before they existed). */
  const openPinSettings = () => {
    setNewMenuOpen(false);
    setAskingPin(null);
    setSettingsNotice(
      settings.privateLock
        ? 'Locked chats need your PIN set once more: choose Change the PIN and enter it (the same one is fine).'
        : 'Locked chats open with a PIN: set one here first.',
    );
    setSettingsOpen(true);
  };

  /** Runs `then` with the locked chats' key, asking for the PIN first if this page doesn't hold it. */
  const withLockedKey = (then: (key: string) => void) => {
    if (settings.lockedChats !== 'ready') return openPinSettings();
    if (lockedKey) return then(lockedKey);
    setAskingPin({ then });
  };

  /** Opens a locked chat, a new one ('new': made by its first message), or their locked memories. */
  const openLocked = (target: number | 'new' | 'memories') => {
    setNewMenuOpen(false);
    withLockedKey(() => {
      if (!mayLeave()) return;
      leavePrivate();
      history.pushState(null, '', `#/locked/${target}`);
      setLockedChat(target);
      setLockedTitle(null);
      setActiveId(undefined);
      setShowMemories(false);
      setSidebarOpen(false);
      setError('');
    });
  };

  /** "Keep it as a locked chat" in a private chat: saved, sealed, and opened in its place. */
  const keepLocked = (messages: PrivateMessage[]) =>
    withLockedKey(async (key) => {
      try {
        const made = await api.lockedCreate(key, messages);
        // Kept now, so leaving the private chat loses nothing: no need to ask.
        privateHasMessages.current = false;
        setPrivateHasAny(false);
        setPrivateChat(null);
        history.pushState(null, '', `#/locked/${made.id}`);
        setLockedChat(made.id);
        setLockedTitle(made.title);
        setLockedListVersion((v) => v + 1);
      } catch (err) {
        if (isLockedAgain(err)) setLockedKey(null);
        else handleError(err);
      }
    });

  async function removeLocked(item: LockedChatItem) {
    withLockedKey(async (key) => {
      if (!window.confirm(`Delete the locked chat "${item.title ?? 'Locked chat'}"? This can't be undone.`)) return;
      try {
        await api.lockedDelete(item.id, key);
        if (item.id === lockedChat) open(undefined);
        setLockedListVersion((v) => v + 1);
      } catch (err) {
        if (isLockedAgain(err)) setLockedKey(null);
        else handleError(err);
      }
    });
  }

  async function remove(c: Conversation) {
    if (!window.confirm(`Delete "${c.title ?? 'New chat'}"? This can't be undone.`)) return;
    await api.deleteConversation(c.id).catch(handleError);
    if (c.id === activeId) open(undefined);
    refresh();
  }

  const onPrivateMessages = useCallback((has: boolean) => {
    privateHasMessages.current = has;
    setPrivateHasAny(has);
  }, []);

  // The private-chat lock (server/private-lock.ts): with a PIN set, a private chat with messages goes behind the lock
  // screen the moment the page is hidden, or after 5 minutes untouched, and reading aloud stops.
  const lockArmed = privateChat !== null && !!settings.privateLock && privateHasAny && !locked;
  useEffect(() => {
    if (!lockArmed) return;
    return watchForLock(() => {
      hideNow();
      stopSpeaking();
      // A dialog left open in the app (Settings, a confirmation) would sit over the chat once it's unlocked.
      for (const open of document.querySelectorAll<HTMLDialogElement>('#root dialog[open]')) open.close();
      setLocked(true);
    });
  }, [lockArmed]);
  // Leaving the private chat some other way (Back), or being signed out, takes the lock with it.
  useEffect(() => {
    if (privateChat === null && locked) {
      setLocked(false);
      showAgain();
    }
  }, [privateChat, locked]);
  useEffect(() => showAgain, []);

  // A locked chat without the key (it locked: the page was hidden or idle, or the server refused the key; or the page
  // came back to one by Back or a refresh) leaves for their newest normal chat (a new one if they have none), with
  // "locked" out of Search chats: nothing of the locked chats stays in view, and finding one again in Search chats asks
  // for the PIN (owner's calls: 2026-12-30, it was a lock screen in the chat's place; 2026-12-31, the newest normal
  // chat rather than a new one). The URL is replaced, so Back doesn't come back to it.
  const leaveLockedChat = () => {
    history.replaceState(null, '', location.pathname + location.search);
    leaveLocked();
    setQuery((q) => (isLockedWord(q, me.lockedWord) ? '' : q));
    setActiveId(undefined);
    setFocusMessageId(undefined);
    setSidebarOpen(false);
    setError('');
    setWantLatest(true);
  };
  // Opened once the list is here (at once, unless the page has just loaded), and only if they haven't gone elsewhere
  // meanwhile.
  useEffect(() => {
    if (!wantLatest || !listLoaded) return;
    setWantLatest(false);
    const latest = conversations[0];
    if (!latest || activeId !== undefined || lockedChat !== null || privateChat !== null || showMemories) return;
    history.replaceState(null, '', `#/c/${latest.id}`);
    setActiveId(latest.id);
  }, [wantLatest, listLoaded, conversations, activeId, lockedChat, privateChat, showMemories]);
  const leaveLockedChatRef = useRef(leaveLockedChat);
  leaveLockedChatRef.current = leaveLockedChat;
  useEffect(() => {
    if (lockedChat !== null && !lockedKey && !showMemories) leaveLockedChatRef.current();
  }, [lockedChat, lockedKey, showMemories]);

  // The locked chats' key goes when the page is hidden or idle, as a private chat locks. In a locked chat the page
  // leaves it for a new chat (above, in the same update, so the transcript is never drawn again); elsewhere the page
  // only forgets the key, and the list of locked chats loses its titles. Hidden at once, shown again once it has
  // redrawn without them, unless a private chat's lock is taking over the screen.
  const inLockedChat = useRef(false);
  inLockedChat.current = lockedChat !== null && !showMemories;
  const privateLockComing = useRef(false);
  privateLockComing.current = lockArmed;
  useEffect(() => {
    if (!lockedKey) return;
    return watchForLock(() => {
      hideNow();
      stopSpeaking();
      for (const open of document.querySelectorAll<HTMLDialogElement>('#root dialog[open]')) open.close();
      setLockedKey(null);
      if (inLockedChat.current) leaveLockedChatRef.current();
      if (!privateLockComing.current) requestAnimationFrame(() => showAgain());
    });
  }, [lockedKey]);
  const unlockedLocked = (key: string) => {
    showAgain();
    setLockedKey(key);
  };
  const unlock = () => {
    showAgain();
    setLocked(false);
  };
  const endLockedChat = () => {
    showAgain();
    setLocked(false);
    privateHasMessages.current = false; // so leaving doesn't ask whether to
    open(undefined);
  };

  const active = conversations.find((c) => c.id === activeId);
  const spanText = span ? chatSpan(span.first, span.last) : '';

  // In a private or locked chat, reloading is the way out (reloadApp: a new chat, or the newest normal one from a locked
  // chat), and the ↻ always shows.
  const leavesChat = !showMemories && (privateChat !== null || lockedChat !== null);
  const reloadLabel = !leavesChat
    ? 'Reload hearth'
    : privateChat !== null
      ? 'Reload and start a new chat'
      : 'Reload and open your latest chat';

  return (
    <div className={`chat-app${sidebarOpen ? ' sidebar-open' : ''}`}>
      <aside className="sidebar" aria-label="Chats">
        <div className="sidebar-head">
          <h1 className="brand">
            {/* Tapping the name reloads (the open chat is in the URL hash, so it stays open): the only
                way to reload in the Home Screen app, which has no browser toolbar. */}
            <button type="button" title="Reload hearth" onClick={reloadApp}>
              {/* Decorative next to the name: the favicon's small-size version of the app icon. */}
              <img src="/favicon.svg" alt="" width="28" height="28" />
              hearth
            </button>
          </h1>
          {/* New chat, with a menu (▾) for a private one. */}
          <div className="new-chat" onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setNewMenuOpen(false)}>
            <button type="button" onClick={newChat}>
              New chat
            </button>
            <button
              type="button"
              className="new-chat-more"
              aria-label="More ways to start a chat"
              aria-haspopup="menu"
              aria-expanded={newMenuOpen}
              onClick={() => setNewMenuOpen((o) => !o)}
            >
              ▾
            </button>
            {newMenuOpen && (
              <div className="new-chat-menu" role="menu">
                <button type="button" role="menuitem" onClick={newChat}>
                  New chat
                </button>
                <button type="button" role="menuitem" onClick={openPrivate}>
                  New private chat
                  <span className="small muted">Not saved, not remembered</span>
                </button>
                {lockedOn && (
                  <button type="button" role="menuitem" onClick={() => openLocked('new')}>
                    New locked chat
                    <span className="small muted">Saved for any device, opens with your PIN</span>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
        <div className="search">
          <label className="visually-hidden" htmlFor="chat-search">
            Search chats
          </label>
          <input
            id="chat-search"
            type="search"
            placeholder="Search chats"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && setQuery('')}
          />
        </div>
        <nav>
          {lockedItems !== null ? (
            <LockedList
              items={lockedItems}
              lockedKey={lockedKey}
              current={typeof lockedChat === 'number' ? lockedChat : undefined}
              renaming={renamingLocked}
              onOpen={(id) => openLocked(id)}
              memoriesOpen={lockedChat === 'memories'}
              onMemories={() => openLocked('memories')}
              onUnlock={() => withLockedKey(() => undefined)}
              onRename={setRenamingLocked}
              onRenamed={(id, title) => {
                setRenamingLocked(null);
                if (id === lockedChat) setLockedTitle(title);
                setLockedListVersion((v) => v + 1);
              }}
              onLockedAgain={() => setLockedKey(null)}
              onDelete={removeLocked}
            />
          ) : hits !== null ? (
            hits.length === 0 ? (
              <p className="muted">No matches.</p>
            ) : (
              <ul className="hits">
                {hits.map((h) => (
                  <li key={h.messageId}>
                    <a
                      href={`#/c/${h.conversationId}`}
                      onClick={(e) => {
                        e.preventDefault();
                        open(h.conversationId, h.messageId);
                      }}
                    >
                      <span className="hit-title">{h.title ?? 'New chat'}</span>
                      <span className="hit-snippet">
                        <Snippet text={h.snippet} />
                      </span>
                    </a>
                  </li>
                ))}
              </ul>
            )
          ) : (
            conversations.length === 0 && <p className="muted">No chats yet.</p>
          )}
          <ul hidden={hits !== null || lockedItems !== null}>
            {conversations.map((c) =>
              c.id === renaming ? (
                <li key={c.id} className="renaming">
                  <RenameChat
                    chat={c}
                    onClose={() => setRenaming(null)}
                    onSaved={() => {
                      setRenaming(null);
                      refresh();
                    }}
                  />
                </li>
              ) : (
                <li key={c.id} className={c.id === activeId ? 'active' : undefined}>
                  <a
                    href={`#/c/${c.id}`}
                    aria-current={c.id === activeId ? 'page' : undefined}
                    onClick={(e) => {
                      e.preventDefault();
                      open(c.id);
                    }}
                  >
                    {c.title ?? 'New chat'}
                  </a>
                  <button type="button" className="icon" title="Rename" aria-label={`Rename ${c.title ?? 'chat'}`} onClick={() => setRenaming(c.id)}>
                    ✎
                  </button>
                  <button type="button" className="icon" title="Delete" aria-label={`Delete ${c.title ?? 'chat'}`} onClick={() => remove(c)}>
                    ✕
                  </button>
                </li>
              ),
            )}
          </ul>
        </nav>
        {model && (
          // Which model answers, for everyone, highlighted when an admin has switched it (Settings).
          <div className="sidebar-model">
            <span className="muted model-label" title={`${model.model}: ${model.isDefault ? 'the default model' : 'switched by an admin'}`}>
              Model: <span className={model.isDefault ? undefined : 'switched'}>{model.model}</span>
            </span>
          </div>
        )}
        <div className="sidebar-foot">
          <button
            type="button"
            className={`link${showMemories ? ' current' : ''}`}
            aria-current={showMemories ? 'page' : undefined}
            onClick={openMemories}
          >
            Memories
          </button>
          <span title={`Signed in as ${me.username}`}>{me.name}</span>
          <button type="button" className="link" onClick={() => api.logout().finally(onSignedOut)}>
            Sign out
          </button>
        </div>
        <div className="sidebar-version" title={`Server ${serverVersion ?? 'unknown'}, this page v${PAGE_RELEASE} ${PAGE_VERSION}`}>
          hearth v{PAGE_RELEASE} · {shortBuild(serverVersion ?? PAGE_VERSION)}
        </div>
      </aside>
      <button type="button" className="scrim" aria-label="Close chat list" tabIndex={-1} onClick={() => setSidebarOpen(false)} />

      <main className={`chat-main${privateChat !== null && !showMemories ? ' private' : ''}${lockedChat !== null && !showMemories ? ' locked' : ''}`}>
        <header className="chat-top">
          <button
            type="button"
            className="icon menu-toggle"
            aria-label="Show chats"
            aria-expanded={sidebarOpen}
            onClick={() => setSidebarOpen((o) => !o)}
          >
            ☰
          </button>
          <span className="chat-title">
            <span className="chat-name">
              {showMemories
                ? 'Memories'
                : privateChat !== null
                  ? 'Private chat'
                  : lockedChat === 'memories'
                    ? 'Locked memories'
                    : lockedChat !== null
                      ? (lockedTitle ?? 'Locked chat')
                    : (active?.title ?? 'New chat')}
            </span>
            {/* The chat's number, the one bin/hearth takes: a Home Screen app has no address bar to show
                #/c/<id>. "chat 63", not "#63", which is how the Memories page numbers memories. */}
            {!showMemories && privateChat === null && active && <span className="chat-number">· chat {active.id}</span>}
            {!showMemories && spanText && <span className="chat-span">({spanText})</span>}
          </span>
          {!showMemories && privateChat === null && lockedChat !== 'memories' && context && <ContextMeter context={context} />}
          {/* Shown when hearth runs as a Home Screen app (no browser toolbar, so no reload; the name at the top of the
              chat list reloads too), and always in a private or locked chat, as the quick way out to a new chat. */}
          <button type="button" className="icon reload" aria-label={reloadLabel} title={leavesChat ? reloadLabel : 'Reload'} onClick={reloadApp}>
            ↻
          </button>
          {/* At the far right, where it never moves: the meter comes and goes with the page. */}
          <button type="button" className="icon settings-toggle" aria-label="Settings" title="Settings" onClick={() => setSettingsOpen(true)}>
            <GearIcon />
          </button>
        </header>
        {error && (
          <p className="error banner" role="alert">
            {error}
          </p>
        )}
        {updated && (
          <p className="notice banner" role="status">
            A new version of hearth is out.
            <button type="button" className="link" onClick={() => mayLeave() && reloadApp()}>
              Reload
            </button>
          </p>
        )}
        {modelNotice && (
          <p className="notice banner" role="status">
            {modelNotice}
            <button type="button" className="icon" aria-label="Dismiss" onClick={() => setModelNotice('')}>
              ✕
            </button>
          </p>
        )}
        {pausedUntil && (
          <p className="notice banner" role="status">
            Paused for maintenance until {pauseEnd(pausedUntil)}: replies, word lookups and reading aloud are off until then.
            {me.isAdmin && (
              <button type="button" className="link" onClick={() => api.resumeModels().then(() => setPausedUntil(null), handleError)}>
                Resume now
              </button>
            )}
          </p>
        )}
        {locked && privateChat !== null && <PrivateLock onUnlocked={unlock} onEnded={endLockedChat} />}
        {askingPin && (
          <LockedUnlock
            onUnlocked={(key) => {
              const { then } = askingPin;
              setAskingPin(null);
              unlockedLocked(key);
              then(key);
            }}
            onCancel={() => setAskingPin(null)}
            onSetup={openPinSettings}
          />
        )}
        {settingsOpen && (
          <SettingsDialog
            assistant={assistantName}
            lockedWord={me.lockedWord ?? DEFAULT_LOCKED_WORD}
            isAdmin={!!me.isAdmin}
            settings={settings}
            onSettings={saveSettings}
            notice={settingsNotice}
            onPrivateLock={(result) =>
              setSettings((s) => ({ ...s, privateLock: result.privateLock, ...(result.lockedChats ? { lockedChats: result.lockedChats } : {}) }))
            }
            pausedUntil={pausedUntil}
            onPause={(pause) => setPausedUntil(pause?.until ?? null)}
            onClose={() => {
              setSettingsOpen(false);
              setSettingsNotice('');
            }}
            onSwitched={(active) => {
              // This browser made the switch, so the next header showing it isn't news.
              seenModel.current = active.model;
              setModel({ model: active.model, isDefault: active.isDefault });
              setModelNotice('');
            }}
          />
        )}
        {showMemories ? (
          <MemoriesView onOpenChat={open} onError={handleError} onAssistantName={setAssistantName} />
        ) : lockedChat !== null && !lockedKey ? null : lockedChat === 'memories' && lockedKey ? (
          <LockedMemoriesView
            lockedKey={lockedKey}
            assistant={assistantName}
            chats={lockedItems}
            onOpenChat={openLocked}
            onLockedAgain={dropLockedKey}
            onError={handleError}
          />
        ) : (
          <ConversationView
            key={privateChat !== null ? `private-${privateChat}` : lockedChat !== null ? 'locked' : 'stored'}
            privateChat={privateChat !== null}
            onPrivateMessages={onPrivateMessages}
            onKeepLocked={lockedOn ? keepLocked : undefined}
            locked={lockedChat !== null && lockedChat !== 'memories' && lockedKey ? { id: lockedChat === 'new' ? undefined : lockedChat, key: lockedKey } : undefined}
            onLockedCreated={(id) => {
              history.replaceState(null, '', `#/locked/${id}`);
              setLockedChat(id);
              setLockedListVersion((v) => v + 1);
            }}
            onLockedAgain={() => setLockedKey(null)}
            onTitle={setLockedTitle}
            id={activeId}
            focusMessageId={focusMessageId}
            name={me.name}
            assistant={assistantName}
            lockedWord={me.lockedWord ?? DEFAULT_LOCKED_WORD}
            showTimes={settings.showTimes}
            showSlots={!!me.isAdmin && !!settings.showSlots}
            drawTiers={me.drawTiers ?? []}
            drawEdit={me.drawEdit}
            onCreated={(id) => {
              history.pushState(null, '', `#/c/${id}`);
              setActiveId(id);
            }}
            onChanged={refresh}
            onError={handleError}
            onContext={setContext}
            onSpan={setSpan}
          />
        )}
      </main>
    </div>
  );
}

/**
 * Their locked chats, listed when "locked" is typed in Search chats (the only place they show): titles while the page
 * holds the key, otherwise just when each was last used.
 */
function LockedList({
  items,
  lockedKey,
  current,
  renaming,
  onOpen,
  memoriesOpen,
  onMemories,
  onUnlock,
  onRename,
  onRenamed,
  onLockedAgain,
  onDelete,
}: {
  items: LockedChatItem[];
  /** Their locked memories are open (#/locked/memories). */
  memoriesOpen: boolean;
  onMemories: () => void;
  /** The key this page holds, if any: the titles show, and can be changed, only with it. */
  lockedKey: string | null;
  current?: number;
  /** The chat whose rename box is open. */
  renaming: number | null;
  onOpen: (id: number) => void;
  onUnlock: () => void;
  onRename: (id: number | null) => void;
  onRenamed: (id: number, title: string) => void;
  onLockedAgain: () => void;
  onDelete: (item: LockedChatItem) => void;
}) {
  const unlocked = !!lockedKey;
  return (
    <div className="locked-list">
      <p className="muted small">
        Locked chats{unlocked ? '' : ': their names show once you unlock them'}.
        {!unlocked && items.length > 0 && (
          <>
            {' '}
            <button type="button" className="link" onClick={onUnlock}>
              Unlock
            </button>
          </>
        )}
      </p>
      {/* What was learned in them: listed, like their titles, only with the key. */}
      {unlocked && (
        <a
          className={`locked-memories-link${memoriesOpen ? ' active' : ''}`}
          href="#/locked/memories"
          aria-current={memoriesOpen ? 'page' : undefined}
          onClick={(e) => {
            e.preventDefault();
            onMemories();
          }}
        >
          Locked memories
        </a>
      )}
      {items.length === 0 ? (
        <p className="muted">No locked chats yet. Start one from the ▾ beside New chat.</p>
      ) : (
        <ul>
          {items.map((item) => {
            const name = item.title ?? 'Locked chat';
            if (item.id === renaming && lockedKey) {
              return (
                <li key={item.id} className="renaming">
                  <RenameChat
                    chat={item}
                    lockedKey={lockedKey}
                    onClose={() => onRename(null)}
                    onSaved={(title) => onRenamed(item.id, title)}
                    onLockedAgain={onLockedAgain}
                  />
                </li>
              );
            }
            return (
              <li key={item.id} className={item.id === current ? 'active' : undefined}>
                <a
                  href={`#/locked/${item.id}`}
                  aria-current={item.id === current ? 'page' : undefined}
                  onClick={(e) => {
                    e.preventDefault();
                    onOpen(item.id);
                  }}
                >
                  <span className="locked-name">{name}</span>
                  <span className="locked-when muted small">{saidAt(item.updated_at)}</span>
                </a>
                {/* Only with the key: the box starts from the title, which shows only then. */}
                {unlocked && (
                  <button type="button" className="icon" title="Rename" aria-label={`Rename ${name}`} onClick={() => onRename(item.id)}>
                    ✎
                  </button>
                )}
                <button type="button" className="icon" title="Delete" aria-label={`Delete ${name}`} onClick={() => onDelete(item)}>
                  ✕
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** A gear, in the text colour, for Settings. */
function GearIcon() {
  return (
    <svg className="gear-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
    </svg>
  );
}
