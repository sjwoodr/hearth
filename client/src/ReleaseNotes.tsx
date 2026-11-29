// Release notes (Settings → Release notes, which swaps the dialog over to them): CHANGELOG.md at the repo root, a section
// per release, newest first, in the messages' Markdown, the one this page is marked. The file is loaded when the notes
// are opened, as a chunk of its own, so the page doesn't carry it the rest of the time; it's built into the deploy, so a
// new note goes live with it.
import { useEffect, useState } from 'react';
import { releaseLabel, releaseNotes, type Release } from '../../shared/release-notes.ts';
import { PAGE_VERSION } from './api.ts';
import { MessageMarkdown } from './Markdown.tsx';

/** The release this page is (package.json's version at build time), as the sidebar and the notes show it. */
export const PAGE_RELEASE = __HEARTH_RELEASE__;

/** The build's sha as people see it: `ec05900`, or `dev` locally. */
export const shortBuild = (version: string) => version.replace(/^sha-/, '');

export function ReleaseNotes() {
  const [releases, setReleases] = useState<Release[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    import('../../CHANGELOG.md?raw').then(
      (file) => live && setReleases(releaseNotes(file.default)),
      // A page from before a deploy asks for a chunk the new build no longer has.
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, []);

  return (
    <div className="release-notes">
      <p className="muted small">
        What changed in hearth, newest first. This page is v{PAGE_RELEASE},{' '}
        {PAGE_VERSION === 'dev' ? 'a development build' : `build ${shortBuild(PAGE_VERSION)}`}.
      </p>
      {failed ? (
        <p className="error" role="alert">
          Couldn't load the release notes. Reload the page and try again.
        </p>
      ) : !releases ? (
        <p className="muted small">Loading…</p>
      ) : (
        releases.map((release) => (
          <section key={release.heading} className="release">
            <h3>
              {releaseLabel(release)}
              {release.version === PAGE_RELEASE && <span className="chip">this version</span>}
            </h3>
            <MessageMarkdown text={release.body} />
          </section>
        ))
      )}
    </div>
  );
}
