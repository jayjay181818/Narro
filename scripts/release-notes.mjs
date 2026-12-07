// Prints the release notes for a version: its section of CHANGELOG.md, then how to install it.
// The release workflow publishes them, and fails if the version has no section. With
// --experimental it prints true or false instead: whether that section's heading calls the
// version experimental, which makes the release a GitHub pre-release.
//   node scripts/release-notes.mjs 1.4.0
//   node scripts/release-notes.mjs 2.1.0 --experimental
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** The heading and text of `version`'s section of the changelog, or an error if it has none. */
function section(changelog, version) {
  const lines = changelog.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((line) => line.startsWith(`## ${version} `) || line === `## ${version}`);
  if (start < 0) throw new Error(`CHANGELOG.md has no section for ${version}. Add one before releasing.`);
  let end = lines.findIndex((line, i) => i > start && line.startsWith('## '));
  if (end < 0) end = lines.length;
  return { heading: lines[start], text: lines.slice(start + 1, end).join('\n').trim() };
}

/**
 * Whether the changelog calls `version` experimental in its heading, as in
 * `## 2.1.0 (7 December 2026, experimental)`. Such a version is published as a pre-release.
 */
export function isExperimental(changelog, version) {
  return /\bexperimental\b/i.test(section(changelog, version).heading.slice(`## ${version}`.length));
}

/**
 * The notes for `version` from the changelog's text. Links to the repository's files become full
 * URLs at `tag`, since release notes aren't shown next to the files. An experimental version's
 * notes start by saying so.
 */
export function releaseNotes(changelog, version, { repository, tag = `v${version}` }) {
  const { text } = section(changelog, version);
  const base = `https://github.com/${repository}`;
  const body = text
    .replace(/\]\(README\.md(#[^)]*)?\)/g, (_, anchor = '') => `](${base}${anchor || ''})`)
    .replace(/\]\(([A-Z_]+\.md)(#[^)]*)?\)/g, (_, file, anchor = '') => `](${base}/blob/${tag}/${file}${anchor})`);
  if (!body) throw new Error(`CHANGELOG.md's section for ${version} is empty.`);
  const notice = isExperimental(changelog, version)
    ? `**This is an experimental release.** GitHub lists it as a pre-release, not as the latest version. If something goes wrong, [report it](${base}/issues/new/choose).\n\n`
    : '';
  return `${notice}${body}

## Install

1. Download \`tellry-${version}.zip\` below and unzip it into a folder you'll keep.
2. Open \`chrome://extensions\` (or \`edge://extensions\`, \`brave://extensions\`) and turn on **Developer mode**.
3. Choose **Load unpacked** and select that folder.

To update, unzip over the same folder and click the reload icon on Tellry's card. Your preferences and saved keys carry over. Reloading clears session-only keys and locks passphrase-protected keys. Full instructions are in the [README](${base}#install).

To check the download was built by GitHub from this repository's code: \`gh attestation verify tellry-${version}.zip --repo ${repository}\`. \`SHA256SUMS.txt\` has its checksum.
`;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const [version, flag] = process.argv.slice(2);
  if (!version || (flag && flag !== '--experimental')) {
    console.error('Usage: node scripts/release-notes.mjs <version> [--experimental]');
    process.exit(1);
  }
  const repository = process.env.GITHUB_REPOSITORY || 'jayjay181818/Tellry';
  try {
    const changelog = readFileSync('CHANGELOG.md', 'utf8');
    process.stdout.write(flag ? `${isExperimental(changelog, version)}\n` : releaseNotes(changelog, version, { repository }));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
