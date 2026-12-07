import { AbsoluteFill, Sequence } from 'remotion';
import { TransitionSeries, linearTiming, springTiming } from '@remotion/transitions';
import { fade } from '@remotion/transitions/fade';
import { slide } from '@remotion/transitions/slide';
import { C } from './theme.js';
import { END, End, PICK, Pick, READ, Read, SPEED, Speed, TITLE, Title, VOICES, Voices } from './scenes.jsx';

const T = 15; // frames each transition overlaps its scenes
const SCENES = [
  [TITLE, Title],
  [READ, Read],
  [VOICES, Voices],
  [SPEED, Speed],
  [PICK, Pick],
  [END, End],
];
// Fades in and out of the cards; slides between the steps, so two captions never blend.
const TRANSITIONS = [
  fade(),
  slide({ direction: 'from-right' }),
  slide({ direction: 'from-right' }),
  slide({ direction: 'from-right' }),
  fade(),
];
export const DURATION = SCENES.reduce((sum, [frames]) => sum + frames, 0) - TRANSITIONS.length * T;

export const Demo = () => (
  <AbsoluteFill style={{ background: C.bg }}>
    <TransitionSeries>
      {SCENES.flatMap(([frames, Scene], i) => [
        <TransitionSeries.Sequence key={`s${i}`} durationInFrames={frames}><Scene /></TransitionSeries.Sequence>,
        i < TRANSITIONS.length
          ? <TransitionSeries.Transition key={`t${i}`} presentation={TRANSITIONS[i]}
              timing={i > 0 && i < TRANSITIONS.length - 1 ? springTiming({ config: { damping: 200 }, durationInFrames: T }) : linearTiming({ durationInFrames: T })} />
          : null,
      ])}
    </TransitionSeries>
  </AbsoluteFill>
);

// The landing page's poster: Tellry reading the second paragraph, the player labelled (a frame of the reading scene; a
// Sequence that starts before the still's only frame shows that frame).
export const POSTER_FRAME = 372;
export const Poster = () => <Sequence from={-POSTER_FRAME}><Read /></Sequence>;

// The README's picture: the poster with a play button (the README links it to the video on the site).
export const ReadmePoster = () => (
  <AbsoluteFill>
    <Poster />
    <AbsoluteFill style={{ background: 'rgba(26,25,23,.12)', alignItems: 'center', justifyContent: 'center' }}>
      <div style={{
        width: 196, height: 196, borderRadius: '50%', background: 'rgba(26,25,23,.86)', display: 'grid', placeItems: 'center',
        boxShadow: '0 24px 60px rgba(26,25,23,.35), 0 0 0 8px rgba(255,255,255,.55)',
      }}>
        <svg width="84" height="84" viewBox="0 0 24 24" style={{ marginLeft: 12 }}><path d="M6 3.8v16.4a1 1 0 0 0 1.5.86l13.2-8.2a1 1 0 0 0 0-1.72L7.5 2.94A1 1 0 0 0 6 3.8z" fill="#fff" /></svg>
      </div>
    </AbsoluteFill>
  </AbsoluteFill>
);
