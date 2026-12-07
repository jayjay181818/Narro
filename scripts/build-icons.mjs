// Makes the extension's PNG icons from the logo: icons/tellry.svg for 32, 48 and 128 px, and
// icons/tellry-16.svg, the same page drawn with fewer, thicker marks, for 16 px. The 128 px icon,
// which the Chrome Web Store shows too, keeps the store's 16 px of transparent padding around a
// 96 px logo; the others fill their square. Run `node scripts/build-icons.mjs` after changing either
// SVG, and commit the PNGs.

import { readFileSync } from 'node:fs';
import sharp from 'sharp';

const logo = readFileSync('icons/tellry.svg');
const small = readFileSync('icons/tellry-16.svg');
// Rendered large, then scaled down, so edges are smoothed the same way at every size.
const draw = (svg, size) => sharp(svg, { density: 72 * 8 }).resize(size, size).png();

await draw(small, 16).toFile('icons/icon-16.png');
await draw(logo, 32).toFile('icons/icon-32.png');
await draw(logo, 48).toFile('icons/icon-48.png');
await sharp({ create: { width: 128, height: 128, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
  .composite([{ input: await draw(logo, 96).toBuffer(), left: 16, top: 16 }])
  .png()
  .toFile('icons/icon-128.png');
console.log('Wrote icons/icon-16.png, icon-32.png, icon-48.png and icon-128.png.');
