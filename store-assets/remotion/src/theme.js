import { Easing, interpolate } from 'remotion';
import { loadFont } from '@remotion/fonts';
import { staticFile } from 'remotion';
import shots from '../public/shots/shots.json';

export { shots };

export const W = 1920;
export const H = 1080;
export const FPS = 30;

export const C = {
  ink: '#1a1917',
  green: '#4fb56e',
  accent: '#2f9a55',
  bg: '#f6f5f1',
  muted: '#5d5a53',
  line: 'rgba(26,25,23,.08)',
};

export const FONT = 'Inter';
for (const [file, weight] of [['Regular', '400'], ['Medium', '500'], ['SemiBold', '600'], ['Bold', '700'], ['ExtraBold', '800']]) {
  loadFont({ family: FONT, url: staticFile(`fonts/Inter-${file}.ttf`), weight });
}

// A smooth move between two values over [from, to] frames, held at either end.
const smooth = Easing.bezier(0.45, 0, 0.2, 1);
export function ease(frame, [from, to], [a, b], easing = smooth) {
  return interpolate(frame, [from, to], [a, b], { easing, extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
}

// Follows keyframes [[frame, value], ...], easing between each pair.
export function keys(frame, frames) {
  if (frame <= frames[0][0]) return frames[0][1];
  for (let i = 1; i < frames.length; i++) {
    const [f0, v0] = frames[i - 1];
    const [f1, v1] = frames[i];
    if (frame <= f1) {
      if (typeof v0 === 'number') return ease(frame, [f0, f1], [v0, v1]);
      return Object.fromEntries(Object.keys(v0).map((k) => [k, ease(frame, [f0, f1], [v0[k], v1[k]])]));
    }
  }
  return frames.at(-1)[1];
}

export const shot = (name) => staticFile(`shots/${name}.png`);
