// Deleting one of your messages (the × beside it): a confirmation, with the reply right after it going too unless
// unticked. In a stored chat the server deletes them (DELETE /conversations/:id/messages/:messageId); in a private
// chat they just leave the page's transcript.
import { useEffect, useRef, useState, type MouseEvent } from 'react';

type Props = {
  /** The start of the message, to show which one. */
  excerpt: string;
  /** Whether a reply follows it, so the box to delete that too is shown. */
  replyFollows: boolean;
  assistant: string;
  privateChat: boolean;
  /** Deletes it (and the reply, when ticked); an error to show, or undefined once done. */
  onDelete: (withReply: boolean) => Promise<string | undefined>;
  onClose: () => void;
};

export function DeleteMessageDialog({ excerpt, replyFollows, assistant, privateChat, onDelete, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [withReply, setWithReply] = useState(true);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  // A tap on the dimmed backdrop closes it, as Escape does (as in Settings), when the press started out there too.
  const pressedOutside = useRef(false);
  const outside = (e: MouseEvent<HTMLDialogElement>) => {
    const box = dialog.current?.getBoundingClientRect();
    return !!box && e.target === dialog.current && (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom);
  };

  useEffect(() => dialog.current?.showModal(), []);

  async function confirm() {
    setWorking(true);
    setError('');
    const problem = await onDelete(replyFollows && withReply);
    setWorking(false);
    if (problem) setError(problem);
    else dialog.current?.close();
  }

  return (
    <dialog
      ref={dialog}
      className="settings-dialog confirm-dialog"
      onClose={onClose}
      onPointerDown={(e) => (pressedOutside.current = outside(e))}
      onClick={(e) => pressedOutside.current && outside(e) && dialog.current?.close()}
      aria-labelledby="delete-title"
    >
      <h2 id="delete-title">Delete this message?</h2>
      <p className="confirm-quote">{excerpt}</p>
      {replyFollows && (
        <label className="check">
          <input type="checkbox" checked={withReply} disabled={working} onChange={(e) => setWithReply(e.target.checked)} />
          Also delete {assistant}'s reply after it
        </label>
      )}
      <p className="muted small">
        {privateChat
          ? `It leaves this chat, and ${assistant} won't read it from now on.`
          : `It's gone from this chat for good, and ${assistant} won't read it from now on. Memories already learned from it stay on the Memories page.`}
      </p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="dialog-actions confirm-actions">
        <button type="button" className="link" disabled={working} onClick={() => dialog.current?.close()}>
          Cancel
        </button>
        <button type="button" className="danger" disabled={working} onClick={() => void confirm()}>
          {working ? 'Deleting…' : 'Delete'}
        </button>
      </div>
    </dialog>
  );
}
