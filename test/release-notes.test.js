import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isExperimental, releaseNotes } from '../scripts/release-notes.mjs';

const changelog = `# Changelog

Intro text.

## 1.5.0 (1 January 2027)

### Added

- **A thing.** See [Install](README.md#install) and [FORK_CHANGES.md](FORK_CHANGES.md#gpt-live-not-offered).

## 1.4.0 (1 December 2026)

- Older.
`;

test("release notes are the version's changelog section, with links made absolute, then how to install", () => {
  const notes = releaseNotes(changelog, '1.5.0', { repository: 'someone/Tellry' });
  assert.ok(notes.startsWith('### Added\n\n- **A thing.**'), 'the heading line with the date is left out');
  assert.ok(!notes.includes('Older.'), "the next version's section is left out");
  assert.ok(notes.includes('[Install](https://github.com/someone/Tellry#install)'));
  assert.ok(notes.includes('[FORK_CHANGES.md](https://github.com/someone/Tellry/blob/v1.5.0/FORK_CHANGES.md#gpt-live-not-offered)'));
  assert.ok(notes.includes('Download `tellry-1.5.0.zip`'));
  assert.ok(notes.includes('gh attestation verify tellry-1.5.0.zip --repo someone/Tellry'));
});

test('the last section runs to the end of the file', () => {
  assert.ok(releaseNotes(changelog, '1.4.0', { repository: 'someone/Tellry' }).startsWith('- Older.'));
});

test('a version without a changelog section stops the release', () => {
  assert.throws(() => releaseNotes(changelog, '9.9.9', { repository: 'someone/Tellry' }), /CHANGELOG\.md has no section for 9\.9\.9/);
  assert.throws(() => releaseNotes(changelog, '1.5', { repository: 'someone/Tellry' }), /no section for 1\.5\b/, 'a prefix of a version is not a match');
});

test('a version its heading calls experimental is a pre-release, and its notes say so first', () => {
  const trial = `## 2.1.0 (7 December 2026, experimental)\n\n- New.\n\n${changelog.slice(changelog.indexOf('## 1.5.0'))}`;
  assert.equal(isExperimental(trial, '2.1.0'), true);
  assert.equal(isExperimental(trial, '1.5.0'), false, 'only the heading of that version counts');
  const notes = releaseNotes(trial, '2.1.0', { repository: 'someone/Tellry' });
  assert.ok(notes.startsWith('**This is an experimental release.** GitHub lists it as a pre-release'));
  assert.ok(notes.includes('[report it](https://github.com/someone/Tellry/issues/new/choose).\n\n- New.'));
  assert.ok(!releaseNotes(trial, '1.5.0', { repository: 'someone/Tellry' }).includes('experimental'));
});

test('only the heading makes a version experimental, not its text', () => {
  const mentioned = '## 2.1.0 (7 December 2026)\n\n- An experimental voice.\n';
  assert.equal(isExperimental(mentioned, '2.1.0'), false);
  assert.equal(isExperimental('## 2.1.0 (Experimental)\n\n- New.\n', '2.1.0'), true);
  assert.throws(() => isExperimental(mentioned, '9.9.9'), /no section for 9\.9\.9/);
});

test("the project's own changelog has a section for its current version", () => {
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.doesNotThrow(() => releaseNotes(readFileSync('CHANGELOG.md', 'utf8'), version, { repository: 'jayjay181818/Tellry' }));
});
