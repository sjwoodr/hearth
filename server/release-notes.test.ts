import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { compareVersions, isReleaseDate, releaseLabel, releaseNotes } from '../shared/release-notes.ts';

describe('releaseNotes', () => {
  it('splits the file into its releases and drops the preamble above the first', () => {
    const md = [
      '# Release notes',
      '',
      'For us, not shown.',
      '<!-- a comment -->',
      '',
      '## [0.11.0] - 2026-11-30',
      '',
      '- **One.** First.',
      '- **Two.** Second,',
      '  wrapped.',
      '',
      '### Not a new section',
      '',
      '## [0.10.0] - 2026-11-29',
      '- **Three.** Third.',
      '',
      '## Unreleased',
      '- **Four.** Fourth.',
    ].join('\n');
    expect(releaseNotes(md)).toEqual([
      { heading: '[0.11.0] - 2026-11-30', version: '0.11.0', date: '2026-11-30', body: '- **One.** First.\n- **Two.** Second,\n  wrapped.\n\n### Not a new section' },
      { heading: '[0.10.0] - 2026-11-29', version: '0.10.0', date: '2026-11-29', body: '- **Three.** Third.' },
      { heading: 'Unreleased', body: '- **Four.** Fourth.' },
    ]);
  });

  it('reads Windows line endings, takes a heading with a bad date as plain text, and copes with no sections', () => {
    expect(releaseNotes('## [1.2.3] - 2026-11-29\r\n- **One.** First.\r\n- **Two.** Second.\r\n')).toEqual([
      { heading: '[1.2.3] - 2026-11-29', version: '1.2.3', date: '2026-11-29', body: '- **One.** First.\n- **Two.** Second.' },
    ]);
    expect(releaseNotes('## [1.2.3] - 2026-02-30\n- x')).toEqual([{ heading: '[1.2.3] - 2026-02-30', body: '- x' }]);
    expect(releaseNotes('## [1.2] - 2026-11-29\n- x')).toEqual([{ heading: '[1.2] - 2026-11-29', body: '- x' }]);
    expect(releaseNotes('# Release notes\n\nNothing yet.\n')).toEqual([]);
  });
});

describe('releaseLabel', () => {
  it('writes the version and the date out, the same day whatever the time zone', () => {
    const zone = process.env.TZ;
    try {
      // Either side of UTC: midnight UTC is still the day before in Los Angeles, already afternoon in Kiritimati.
      for (const tz of ['America/Los_Angeles', 'Pacific/Kiritimati', 'UTC']) {
        process.env.TZ = tz;
        expect(releaseLabel({ heading: '', version: '0.10.0', date: '2026-11-29', body: '' }), tz).toBe('v0.10.0 · November 29, 2026');
        expect(releaseLabel({ heading: '', version: '1.0.0', date: '2027-01-01', body: '' }), tz).toBe('v1.0.0 · January 1, 2027');
      }
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it('shows any other heading as written', () => {
    expect(releaseLabel({ heading: 'Unreleased', body: '' })).toBe('Unreleased');
  });

  it('knows a real day from a look-alike', () => {
    expect(isReleaseDate('2028-02-29')).toBe(true);
    expect(isReleaseDate('2026-02-29')).toBe(false);
    expect(isReleaseDate('2026-13-01')).toBe(false);
    expect(isReleaseDate('2026-1-01')).toBe(false);
  });
});

describe('compareVersions', () => {
  it('orders by number, not by text', () => {
    expect(compareVersions('0.10.0', '0.9.0')).toBeGreaterThan(0);
    expect(compareVersions('0.9.9', '0.10.0')).toBeLessThan(0);
    expect(compareVersions('1.0.0', '0.99.99')).toBeGreaterThan(0);
    expect(compareVersions('0.10.1', '0.10.0')).toBeGreaterThan(0);
    expect(compareVersions('0.10.0', '0.10.0')).toBe(0);
  });
});

// The rule (CLAUDE.md, "Release notes"): a `## [X.Y.Z] - YYYY-MM-DD` section per release, newest first, the top one
// package.json's version (CI tags and releases exactly that, with that section as its text), each with bullets.
describe('CHANGELOG.md', () => {
  const releases = releaseNotes(readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8'));
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };

  it('has a version and a real date on every heading', () => {
    expect(releases.length).toBeGreaterThan(0);
    for (const r of releases) expect(r.version && r.date, `"## ${r.heading}" isn't "## [X.Y.Z] - YYYY-MM-DD"`).toBeTruthy();
  });

  it("starts with package.json's version: a release note goes with every version bump, and a bump with every note", () => {
    expect(releases[0]?.version, `package.json says ${version}`).toBe(version);
  });

  it('lists the newest version first, each version once, and never goes forward in time', () => {
    for (let i = 1; i < releases.length; i++) {
      const [newer, older] = [releases[i - 1], releases[i]];
      expect(compareVersions(newer?.version ?? '', older?.version ?? ''), `${newer?.version} should be newer than ${older?.version}`).toBeGreaterThan(0);
      expect((newer?.date ?? '') >= (older?.date ?? ''), `${newer?.version} is dated before ${older?.version}`).toBe(true);
    }
  });

  it('gives every release at least one bullet, each with a bold lead', () => {
    for (const r of releases) {
      const bullets = r.body.split('\n').filter((line) => line.startsWith('- '));
      expect(bullets.length, `${r.version} has no bullets`).toBeGreaterThan(0);
      for (const bullet of bullets) expect(bullet, `${r.version}: start with **What's different.**`).toMatch(/^- \*\*.+?\*\*/);
    }
  });
});
