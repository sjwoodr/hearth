import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  ApiError,
  onModelHeader,
  onPauseHeader,
  onServerVersion,
  PAGE_VERSION,
  type ContextUse,
  type Conversation,
  type Me,
  type ModelHeader,
  type SearchHit,
  type UserSettings,
} from './api.ts';
import { chatSpan } from '../../shared/chat-span.ts';
import { ContextMeter } from './ContextMeter.tsx';
import { ConversationView } from './ConversationView.tsx';
import { MemoriesView } from './MemoriesView.tsx';
import { pauseEnd } from './ModelPicker.tsx';
import { SettingsDialog } from './SettingsDialog.tsx';
import { PrivateLock } from './PrivateLock.tsx';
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
  const saveSettings = async (patch: { showTimes: boolean }) => {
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
  const [activeId, setActiveId] = useState(readHash);
  const [showMemories, setShowMemories] = useState(onMemoriesPage);
  // A private chat in progress: a fresh number per private chat, so starting another starts clean.
  const [privateChat, setPrivateChat] = useState<number | null>(() => (onPrivatePage() ? 1 : null));
  const privateHasMessages = useRef(false);
  // The same, as state, so the lock below starts watching once the first message is there.
  const [privateHasAny, setPrivateHasAny] = useState(false);
  // The private chat is behind the lock screen (PrivateLock.tsx).
  const [locked, setLocked] = useState(false);
  const [newMenuOpen, setNewMenuOpen] = useState(false);
  const [focusMessageId, setFocusMessageId] = useState<number | undefined>(undefined);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  // The chat whose title is being edited in the list (RenameChat).
  const [renaming, setRenaming] = useState<number | null>(null);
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
    api.conversations().then(setConversations, handleError);
  }, [handleError]);

  useEffect(refresh, [refresh]);

  // Search as you type, a moment after the last keystroke.
  useEffect(() => {
    const q = query.trim();
    if (!q) {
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
  }, [query, handleError]);

  useEffect(() => {
    const onHash = () => {
      setActiveId(readHash());
      setShowMemories(onMemoriesPage());
      setPrivateChat((p) => (onPrivatePage() ? (p ?? 1) : null));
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

  const open = (id: number | undefined, messageId?: number) => {
    setNewMenuOpen(false);
    if (!mayLeave()) return;
    leavePrivate();
    history.pushState(null, '', id ? `#/c/${id}` : location.pathname);
    setActiveId(id);
    setFocusMessageId(messageId);
    setShowMemories(false);
    setSidebarOpen(false);
    setError('');
  };

  const openPrivate = () => {
    setNewMenuOpen(false);
    if (!mayLeave()) return;
    privateHasMessages.current = false;
    setPrivateHasAny(false);
    history.pushState(null, '', '#/private');
    setPrivateChat((p) => (p ?? 0) + 1);
    setActiveId(undefined);
    setShowMemories(false);
    setSidebarOpen(false);
    setError('');
  };

  const openMemories = () => {
    if (!mayLeave()) return;
    leavePrivate();
    if (!onMemoriesPage()) history.pushState(null, '', '#/memories');
    setActiveId(undefined);
    setShowMemories(true);
    setSidebarOpen(false);
    setError('');
  };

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

  return (
    <div className={`chat-app${sidebarOpen ? ' sidebar-open' : ''}`}>
      <aside className="sidebar" aria-label="Chats">
        <div className="sidebar-head">
          <h1 className="brand">
            {/* Tapping the name reloads (the open chat is in the URL hash, so it stays open): the only
                way to reload in the Home Screen app, which has no browser toolbar. */}
            <button type="button" title="Reload hearth" onClick={() => location.reload()}>
              {/* Decorative next to the name: the favicon's small-size version of the app icon. */}
              <img src="/favicon.svg" alt="" width="28" height="28" />
              hearth
            </button>
          </h1>
          {/* New chat, with a menu (▾) for a private one. */}
          <div className="new-chat" onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setNewMenuOpen(false)}>
            <button type="button" onClick={() => open(undefined)}>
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
                <button type="button" role="menuitem" onClick={() => open(undefined)}>
                  New chat
                </button>
                <button type="button" role="menuitem" onClick={openPrivate}>
                  New private chat
                  <span className="small muted">Not saved, not remembered</span>
                </button>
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
          {hits !== null ? (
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
          <ul hidden={hits !== null}>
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

      <main className={`chat-main${privateChat !== null && !showMemories ? ' private' : ''}`}>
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
              {showMemories ? 'Memories' : privateChat !== null ? 'Private chat' : (active?.title ?? 'New chat')}
            </span>
            {/* The chat's number, the one bin/hearth takes: a Home Screen app has no address bar to show
                #/c/<id>. "chat 63", not "#63", which is how the Memories page numbers memories. */}
            {!showMemories && privateChat === null && active && <span className="chat-number">· chat {active.id}</span>}
            {!showMemories && spanText && <span className="chat-span">({spanText})</span>}
          </span>
          {!showMemories && privateChat === null && context && <ContextMeter context={context} />}
          {/* Shown only when hearth runs as a Home Screen app (no browser toolbar, so no reload); the
              name at the top of the chat list reloads too. */}
          <button type="button" className="icon reload" aria-label="Reload hearth" title="Reload" onClick={() => location.reload()}>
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
            <button type="button" className="link" onClick={() => mayLeave() && location.reload()}>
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
        {settingsOpen && (
          <SettingsDialog
            assistant={assistantName}
            isAdmin={!!me.isAdmin}
            settings={settings}
            onSettings={saveSettings}
            onPrivateLock={(on) => setSettings((s) => ({ ...s, privateLock: on }))}
            pausedUntil={pausedUntil}
            onPause={(pause) => setPausedUntil(pause?.until ?? null)}
            onClose={() => setSettingsOpen(false)}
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
        ) : (
          <ConversationView
            key={privateChat !== null ? `private-${privateChat}` : 'stored'}
            privateChat={privateChat !== null}
            onPrivateMessages={onPrivateMessages}
            id={activeId}
            focusMessageId={focusMessageId}
            name={me.name}
            assistant={assistantName}
            showTimes={settings.showTimes}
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

/** A gear, in the text colour, for Settings. */
function GearIcon() {
  return (
    <svg className="gear-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
    </svg>
  );
}
