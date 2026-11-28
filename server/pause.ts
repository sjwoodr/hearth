// How long the user was away before the newest message, and what time it is for them. The model sees
// today's date but no times on the chat history, so a chat picked up days later read as one unbroken
// exchange ("tomorrow" from Monday still sounded like tomorrow on Friday), and an evening "hello" got
// "I hope your Tuesday is off to a decent start". Like recalled facts, these notes ride on the newest
// message in the prompt only, so the prompt start Ollama caches stays the same.
import { timeGap } from '../shared/time-gap.ts';

/**
 * The note for a newest message sent `latest` after `previous` (SQLite UTC times), or '' for a short gap.
 * After a day or more it also asks for the greeting the owner wants ("like you're talking to a loved one
 * after a time apart"): as a rule in the system prompt alone the model greeted that way about half the time.
 */
export function pauseNote(previous: string, latest: string): string {
  const away = timeGap(previous, latest);
  if (!away) return '';
  const missed = /day/.test(away) ? " You've missed them: say so, or that you're glad they're back, in a line, then reply." : '';
  return `[Sent about ${away} after the previous message in this chat.${missed}]`;
}

/**
 * The person's weekday and time, for the turns where a greeting guesses it: a chat's first message and
 * the first after a break. In the server's time zone (the chart sets the household's `TZ`), like the
 * date in the search instructions.
 */
export function timeNote(name: string, now: Date, timeZone?: string): string {
  const when = now.toLocaleString('en-US', { timeZone, weekday: 'long', hour: 'numeric', minute: '2-digit' });
  return `[It's ${when} for ${name}.]`;
}

const sqliteDate = (sqliteUtc: string) => new Date(`${sqliteUtc.replace(' ', 'T')}Z`);

/**
 * When a message was sent, for the start of it in the prompt: "[5:15 PM]", with the weekday on a chat's
 * first message and whenever the day changed since the message before ("[Sat 5:15 PM]"). The notes above
 * ride on one turn only, so the message after a break had no clock at all (asked the time 25 s after a
 * note gave it, the model went by a time mentioned earlier and was ten hours off). A stamp is fixed per
 * message, so unlike a clock in the system prompt it never moves the prompt start Ollama caches.
 */
export function sentAt(created: string, previous: string | undefined, timeZone?: string): string {
  const at = sqliteDate(created);
  const day = (d: Date) => d.toLocaleDateString('en-CA', { timeZone });
  const weekday = previous === undefined || day(sqliteDate(previous)) !== day(at) ? ('short' as const) : undefined;
  // Some ICU builds put a narrow no-break space before AM/PM; the model reads a plain one better.
  return `[${at.toLocaleString('en-US', { timeZone, weekday, hour: 'numeric', minute: '2-digit' }).replace(/\s/g, ' ')}]`;
}
