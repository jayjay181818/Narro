import { Composition, Still } from 'remotion';
import { DURATION, Demo, Poster, ReadmePoster } from './Demo.jsx';
import { FPS, H, W } from './theme.js';

export const Root = () => (
  <>
    <Composition id="Demo" component={Demo} durationInFrames={DURATION} fps={FPS} width={W} height={H} />
    <Still id="Poster" component={Poster} width={W} height={H} />
    <Still id="ReadmePoster" component={ReadmePoster} width={W} height={H} />
  </>
);
