// Renders the demo video and its two pictures into docs/, for the README and the landing page:
//   docs/demo.mp4         1920×1080 H.264, no audio track, moov atom first (+faststart)
//   docs/demo-poster.jpg  the landing page's poster
//   docs/demo-readme.jpg  the README's picture, with a play button
// Run from this folder (npm run render) or the repository root (npm run video).
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const docs = join(root, 'docs');
const out = join(here, 'out');
mkdirSync(out, { recursive: true });

const run = (cmd, args) => execFileSync(cmd, args, { cwd: here, stdio: 'inherit' });
const remotionCli = join(here, 'node_modules', '@remotion', 'cli', 'remotion-cli.js');
const runRemotion = (args) => run(process.execPath, [remotionCli, ...args]);
const browser = process.env.REMOTION_BROWSER ? ['--browser-executable', process.env.REMOTION_BROWSER] : [];

// The icon comes from the extension's own, so the video never shows an old one.
copyFileSync(join(root, 'icons', 'tellry.svg'), join(here, 'public', 'tellry.svg'));

runRemotion(['render', 'src/index.jsx', 'Demo', join(out, 'demo-render.mp4'), '--codec', 'h264', '--crf', '27', '--x264-preset', 'slow', '--muted', ...browser]);
// Remotion writes no audio with --muted; -an makes sure, and +faststart lets the page start playing early.
run('ffmpeg', ['-v', 'error', '-y', '-i', join(out, 'demo-render.mp4'), '-map', '0:v:0', '-c', 'copy', '-an', '-movflags', '+faststart', join(docs, 'demo.mp4')]);
runRemotion(['still', 'src/index.jsx', 'Poster', join(docs, 'demo-poster.jpg'), '--image-format', 'jpeg', '--jpeg-quality', '88', ...browser]);
runRemotion(['still', 'src/index.jsx', 'ReadmePoster', join(docs, 'demo-readme.jpg'), '--image-format', 'jpeg', '--jpeg-quality', '88', ...browser]);

const mb = (file) => `${(statSync(file).size / 1e6).toFixed(2)} MB`;
console.log(`docs/demo.mp4 ${mb(join(docs, 'demo.mp4'))}, demo-poster.jpg ${mb(join(docs, 'demo-poster.jpg'))}, demo-readme.jpg ${mb(join(docs, 'demo-readme.jpg'))}`);
