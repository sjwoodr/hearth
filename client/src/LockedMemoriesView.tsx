import { useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, isLockedAgain, type LockedChatItem, type LockedMemory } from './api.ts';
import { memoryDate } from '../../shared/chat-span.ts';
import { dayLabel, isForNow, localDay } from '../../shared/for-now.ts';

const MAX_CHARS = 400;

/**
 * Their locked memories (server/locked-memories.ts): what the assistant learned in locked chats, sealed with the same
 * key and recalled only there. Shown only while the page holds the key, from the locked chats' list; the page drops
 * this view with the key, as it drops a locked chat.
 */
export function LockedMemoriesView({
  lockedKey,
  assistant,
  chats,
  onOpenChat,
  onLockedAgain,
  onError,
}: {
  lockedKey: string;
  assistant: string;
  /** Their locked chats, with titles while the page holds the key: each memory names the one it came from. */
  chats: LockedChatItem[] | null;
  onOpenChat: (id: number) => void;
  onLockedAgain: () => void;
  onError: (err: unknown) => void;
}) {
  const [memories, setMemories] = useState<LockedMemory[] | null>(null);
  const [problem, setProblem] = useState('');

  useEffect(() => {
    let cancelled = false;
    api
      .lockedMemories(lockedKey)
      .then((r) => !cancelled && setMemories(r.memories))
      .catch((err) => {
        if (cancelled) return;
        if (isLockedAgain(err)) onLockedAgain();
        else onError(err);
      });
    return () => {
      cancelled = true;
    };
  }, [lockedKey, onLockedAgain, onError]);

  /** Runs a change; true when it went through. */
  async function run(change: () => Promise<{ memories: LockedMemory[] }>): Promise<boolean> {
    setProblem('');
    try {
      setMemories((await change()).memories);
      return true;
    } catch (err) {
      if (isLockedAgain(err)) onLockedAgain();
      else if (err instanceof ApiError && err.status < 500) setProblem(err.message);
      else onError(err);
      return false;
    }
  }

  const today = localDay();
  const groups: [string, string, LockedMemory[]][] = memories
    ? [
        ['user', 'About you', memories.filter((m) => m.subject === 'user')],
        ['assistant', `About ${assistant}`, memories.filter((m) => m.subject === 'assistant')],
      ]
    : [];

  return (
    <div className="memories locked-memories">
      <div className="memories-inner">
        <p className="muted small">
          What {assistant} has learned in your locked chats, sealed with your PIN like the chats themselves. It remembers
          them only in locked chats, beside what it remembers about you everywhere. To keep something out, start a
          message with [no extraction].
        </p>
        {problem && (
          <p className="error" role="alert">
            {problem}
          </p>
        )}
        {memories === null ? (
          <p className="muted">Loading…</p>
        ) : (
          groups.map(([subject, title, items]) => (
            <section key={subject} aria-labelledby={`locked-memories-${subject}`}>
              <h3 id={`locked-memories-${subject}`}>
                {title} <span className="count">{items.length}</span>
              </h3>
              {items.length === 0 ? (
                <p className="muted small">None yet.</p>
              ) : (
                <ul className="memory-list">
                  {items.map((m) => (
                    <LockedMemoryItem
                      key={m.id}
                      memory={m}
                      today={today}
                      from={m.chat === null || !chats ? undefined : (chats.find((c) => c.id === m.chat) ?? null)}
                      onOpenChat={onOpenChat}
                      onSave={(content) => run(() => api.lockedMemoryEdit(m.id, lockedKey, content))}
                      onForget={() => {
                        if (window.confirm(`Forget this? "${m.content}"`)) void run(() => api.lockedMemoryForget(m.id, lockedKey));
                      }}
                    />
                  ))}
                </ul>
              )}
            </section>
          ))
        )}
      </div>
    </div>
  );
}

function LockedMemoryItem({
  memory,
  today,
  from,
  onOpenChat,
  onSave,
  onForget,
}: {
  memory: LockedMemory;
  today: string;
  /** The chat it came from: undefined if it doesn't say, null if that chat is gone. */
  from: LockedChatItem | null | undefined;
  onOpenChat: (id: number) => void;
  onSave: (content: string) => Promise<boolean>;
  onForget: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(memory.content);

  async function save(e: FormEvent) {
    e.preventDefault();
    const content = draft.trim();
    if (content === memory.content || (await onSave(content))) setEditing(false);
  }

  if (editing) {
    return (
      <li className="memory editing">
        <form onSubmit={save}>
          <label className="visually-hidden" htmlFor={`locked-memory-${memory.id}`}>
            Edit memory
          </label>
          <textarea
            id={`locked-memory-${memory.id}`}
            value={draft}
            maxLength={MAX_CHARS}
            autoFocus
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setEditing(false);
              if (e.key === 'Enter' && !e.shiftKey) void save(e);
            }}
          />
          <div className="memory-actions">
            <button type="submit">Save</button>
            <button type="button" className="link" onClick={() => setEditing(false)}>
              Cancel
            </button>
          </div>
        </form>
      </li>
    );
  }

  return (
    <li className="memory">
      <p>{memory.content}</p>
      <div className="memory-actions">
        <span className="memory-id" title="Newest change first: the page is sorted by this">
          {memoryDate(memory.created_at, memory.updated_at)}
        </span>
        {memory.until && isForNow(memory.until, today) && (
          <span className="memory-until" title="Something for now: it was meant to end on this day">
            until {dayLabel(memory.until, today)}
          </span>
        )}
        {from ? (
          <button type="button" className="link small locked-memory-from" onClick={() => onOpenChat(from.id)} title="Open the chat it came from">
            from {from.title ? `“${from.title}”` : 'an untitled locked chat'}
          </button>
        ) : (
          <span className="muted small locked-memory-from">{from === null ? 'from a locked chat since deleted' : 'from a locked chat'}</span>
        )}
        <button
          type="button"
          className="link"
          onClick={() => {
            setDraft(memory.content);
            setEditing(true);
          }}
        >
          Edit
        </button>
        <button type="button" className="link" onClick={onForget}>
          Forget
        </button>
      </div>
    </li>
  );
}
