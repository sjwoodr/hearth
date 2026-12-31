// The line at the end of a locked chat saying how far it has been read for memories (owner's request, 2026-12-31:
// there was no way to see it). The server's `memoryProgress` (server/locked-memories.ts) gives the facts.

/** How far a locked chat has been read: the last message read's time (null: none), messages left, a read pending. */
export type MemoryProgress = { through: string | null; left: number; reading: boolean };

const messages = (n: number) => `${n} message${n === 1 ? '' : 's'}`;

/** The line, or null when there's nothing to say (an empty chat). `when` puts a time in words ("9:42 PM"). */
export function memoryProgressLine(p: MemoryProgress, when: (created: string) => string): string | null {
  const reading = p.reading ? ' · reading soon' : ''; // only said where messages are left
  if (p.through === null) return p.left > 0 ? `Memories: nothing read yet · ${messages(p.left)} to read${reading}` : null;
  if (p.left === 0) return `Memories: all read, up to ${when(p.through)}`;
  return `Memories: read up to ${when(p.through)} · ${messages(p.left)} still to read${reading}`;
}
