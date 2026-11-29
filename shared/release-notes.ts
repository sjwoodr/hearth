// Release notes: CHANGELOG.md at the repo root, shown at Settings → Release notes (client/src/ReleaseNotes.tsx).
// One `## [X.Y.Z] - YYYY-MM-DD` section per release, newest first, the top one matching package.json's version;
// CLAUDE.md ("Release notes") says what goes in.

export type Release = {
  /** The heading as written, shown as it is when it isn't a version and date. */
  heading: string;
  version?: string;
  date?: string;
  body: string;
};

const HEADING = /^##\s+(.+?)\s*$/;
const RELEASE = /^\[(\d+\.\d+\.\d+)\]\s+-\s+(\S+)$/;

/** The file's releases, in order: each `## ` heading with the text under it. The preamble above the first is for us and is dropped. */
export function releaseNotes(markdown: string): Release[] {
  const sections: { heading: string; lines: string[] }[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    const heading = HEADING.exec(line);
    if (heading) sections.push({ heading: heading[1] ?? '', lines: [] });
    else sections.at(-1)?.lines.push(line);
  }
  return sections.map(({ heading, lines }) => {
    const m = RELEASE.exec(heading);
    const body = lines.join('\n').trim();
    return m && isReleaseDate(m[2] ?? '') ? { heading, version: m[1], date: m[2], body } : { heading, body };
  });
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real calendar day written YYYY-MM-DD (not 2026-02-30). */
export function isReleaseDate(text: string): boolean {
  const m = DAY.exec(text);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === text;
}

/** A date as the page shows it: "November 29, 2026", the same day whatever the browser's time zone. */
export function dateLabel(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' });
}

/** A release's heading as the page shows it: "v0.10.0 · November 29, 2026", anything else as written. */
export function releaseLabel(release: Release): string {
  return release.version && release.date ? `v${release.version} · ${dateLabel(release.date)}` : release.heading;
}

/** Compares two X.Y.Z versions: negative when `a` is older, positive when newer, 0 when the same. */
export function compareVersions(a: string, b: string): number {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i++) {
    const d = (x?.[i] ?? 0) - (y?.[i] ?? 0);
    if (d) return d;
  }
  return 0;
}
