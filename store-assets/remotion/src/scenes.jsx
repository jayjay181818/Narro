import { AbsoluteFill, Img, spring, useCurrentFrame, useVideoConfig } from 'remotion';
import { C, FONT, ease, shots, shot } from './theme.js';
import {
  Browser, Callout, Camera, Caption, Cursor, Em, Icon, Popup, Ring, Shots,
  SCALE, TOOLBAR_ICON, centre, onPage, onPopup,
} from './ui.jsx';

const Background = ({ children }) => <AbsoluteFill style={{ background: C.bg, fontFamily: FONT }}>{children}</AbsoluteFill>;
const pop = (frame, fps, delay = 0, config = { damping: 14, stiffness: 120 }) => spring({ frame: frame - delay, fps, config });

// The icon and name, as on the title and end cards.
const Wordmark = ({ size, delay = 0 }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const icon = pop(frame, fps, delay);
  const name = pop(frame, fps, delay + 6, { damping: 200 });
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: size * 0.3 }}>
      <div style={{ transform: `scale(${icon}) rotate(${(1 - icon) * -12}deg)` }}>
        <Icon size={size} style={{ borderRadius: size * 0.22, boxShadow: '0 20px 40px rgba(26,25,23,.18)' }} />
      </div>
      <div style={{
        fontSize: size * 0.92, fontWeight: 800, letterSpacing: '-0.04em', color: C.ink,
        opacity: name, transform: `translateX(${(1 - name) * -30}px)`,
      }}>Tellry</div>
    </div>
  );
};

export const TITLE = 84;
export const Title = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const tag = pop(frame, fps, 22, { damping: 200 });
  const line = ease(frame, [30, 60], [0, 1]);
  return (
    <Background>
      <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', flexDirection: 'column', transform: `scale(${1 + frame * 0.0008})` }}>
        <Wordmark size={150} />
        <div style={{
          marginTop: 42, fontSize: 64, fontWeight: 800, color: C.accent, letterSpacing: '-0.03em',
          opacity: tag, transform: `translateY(${(1 - tag) * 20}px)`,
        }}>Hear any page</div>
        <div style={{ marginTop: 26, height: 6, width: 260 * line, borderRadius: 3, background: C.green }} />
      </AbsoluteFill>
    </Background>
  );
};

// Opening the popup, pressing Read, then the page read sentence by sentence.
export const READ = 420;
const READ_SHOTS = [['article', 0], ['read-0', 122], ['read-1', 146], ['read-2', 168], ['read-3', 190], ['read-4', 232], ['read-5', 274], ['read-6', 316], ['read-7', 352], ['read-8', 388]];
// The zoom while it reads: the article column and the player, the browser's bottom edge at the frame's.
const READ_ZOOM = { x: 960, y: 1048 - 540 / 1.25, z: 1.25 };
const toScreen = (p, cam) => ({ x: 960 + (p.x - cam.x) * cam.z, y: 540 + (p.y - cam.y) * cam.z });
export const Read = () => {
  const readButton = onPopup(...Object.values(centre(shots.popupIdleRects['#read'])));
  // The on-page player in the reading shots: its right end, mid-height.
  const player = toScreen(onPage(965, 660), READ_ZOOM);
  const frame = useCurrentFrame();
  return (
    <Background>
      <Camera frames={[
        [0, { x: 960, y: 540, z: 1 }], [62, { x: 960, y: 540, z: 1 }], [92, { x: 1200, y: 520, z: 1.15 }],
        [112, { x: 1200, y: 520, z: 1.15 }], [150, { x: 960, y: 540, z: 1 }], [175, READ_ZOOM],
      ]}>
        <Browser iconGlow={ease(frame, [52, 58], [0, 1]) * ease(frame, [110, 130], [1, 0])}>
          <Shots list={READ_SHOTS} fade={7} />
        </Browser>
        <Popup list={[['popup-idle', 0]]} open={[58, 112]} height={shots['popup-idle'].height} />
        <Ring at={[86, 114]} {...ringAround(shots.popupIdleRects['#read'])} radius={10} />
        <Cursor
          path={[[0, { x: 1300, y: 960 }], [12, { x: 1300, y: 960 }], [48, TOOLBAR_ICON], [64, TOOLBAR_ICON], [92, readButton], [128, readButton], [150, { x: 1500, y: 1000 }]]}
          clicks={[52, 100]} show={[8, 146]}
        />
      </Camera>
      <Caption pill at={[0, 56]}>Open any article</Caption>
      <Caption pill at={[58, 120]}>Click Tellry, then <Em>Read this page</Em></Caption>
      <Caption pill at={[124, READ]}>It reads aloud and <Em>highlights each sentence</Em></Caption>
      <Callout at={[286, READ]} x={player.x + 20} y={player.y} side="right">The player stays on the page</Callout>
    </Background>
  );
};
// A popup element's rectangle, on the stage.
function ringAround(r) {
  const a = onPopup(r.x, r.y);
  return { x: a.x, y: a.y, width: r.width * SCALE, height: r.height * SCALE };
}

// Engines in the settings, and the popup's voice picker.
export const VOICES = 210;
export const Voices = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const panel = pop(frame, fps, 4, { damping: 200 });
  const dialog = pop(frame, fps, 16, { damping: 20, stiffness: 120 });
  // The engine cards: the first two rows (cloud, then in-browser), at this scale.
  const k = 1.08;
  const P = { x: 120, y: 266, width: shots.engines.width * k, height: 470 * k };
  const card = (x, y, w, h) => ({ x: P.x + x * k, y: P.y + y * k, width: w * k, height: h * k });
  // The voice picker, without the popup dimmed around it.
  const d = shots.voiceDialog['#voice-dialog'];
  const ds = 1.42;
  return (
    <Background>
      <div style={{ position: 'absolute', inset: 0, transform: `scale(${1 + frame * 0.00015})` }}>
        <div style={{
          position: 'absolute', left: P.x, top: P.y, width: P.width, height: P.height, overflow: 'hidden', borderRadius: 18,
          opacity: panel, transform: `translateY(${(1 - panel) * 40}px)`,
        }}>
          <Img src={shot('engines')} style={{ width: P.width, display: 'block' }} />
        </div>
        <Ring at={[34, 112]} {...card(0, 40, shots.engines.width, 222)} radius={20} />
        <Ring at={[112, VOICES]} {...card(316, 274, 304, 186)} radius={20} />
        <div style={{
          position: 'absolute', left: 1300, top: 236, width: d.width * ds, height: d.height * ds,
          borderRadius: 20, overflow: 'hidden', boxShadow: '0 30px 70px rgba(26,25,23,.22), 0 0 0 1px rgba(26,25,23,.08)',
          opacity: dialog, transform: `translateX(${(1 - dialog) * 120}px)`,
        }}>
          <Img src={shot('popup-voices')} style={{ position: 'absolute', width: 360 * ds, left: -d.x * ds, top: -d.y * ds }} />
        </div>
      </div>
      <Caption at={[0, VOICES]} sub="Free voices that run in your browser, or cloud voices with your own key">Pick a voice <Em>you'll enjoy</Em></Caption>
      <Callout at={[40, 112]} x={P.x} y={P.y + P.height + 64} side="right">Cloud: OpenAI, Gemini, ElevenLabs…</Callout>
      <Callout at={[116, VOICES]} x={P.x} y={P.y + P.height + 64} side="right">In your browser: Kokoro, free and offline</Callout>
    </Background>
  );
};

// The speed presets, and the player showing the new speed.
export const SPEED = 150;
export const Speed = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const s = 1.45;
  const at = { x: 256, y: 196 };
  const chip = centre(shots.speedChip);
  const chipOnStage = { x: at.x + chip.x * s, y: at.y + chip.y * s };
  const enter = pop(frame, fps, 0, { damping: 200 });
  const bar = pop(frame, fps, 64, { damping: 16, stiffness: 120 });
  // The player in the capture after the change (CSS px of the page), shown enlarged.
  const crop = { x: 320, y: 618, width: 640, height: 83 };
  const k = 1.42;
  return (
    <Background>
      <div style={{
        position: 'absolute', left: at.x, top: at.y, width: 360 * s, height: shots['popup-reading'].height * s, borderRadius: 18, overflow: 'hidden',
        boxShadow: '0 30px 70px rgba(26,25,23,.22), 0 0 0 1px rgba(26,25,23,.08)', opacity: enter, transform: `translateY(${(1 - enter) * 30}px)`,
      }}>
        <Shots list={[['popup-reading', 0], ['popup-speed', 54]]} fade={5} />
      </div>
      <div style={{
        position: 'absolute', left: 900, top: 560, width: crop.width * k, height: crop.height * k, overflow: 'hidden', borderRadius: 24,
        opacity: bar, transform: `translateY(${(1 - bar) * 40}px) scale(${0.9 + 0.1 * bar})`, boxShadow: '0 30px 60px rgba(26,25,23,.18)',
      }}>
        <Img src={shot('read-fast')} style={{ position: 'absolute', width: 1280 * k, left: -crop.x * k, top: -crop.y * k }} />
      </div>
      <div style={{
        position: 'absolute', left: 900, top: 470, fontSize: 34, fontWeight: 700, color: C.ink, letterSpacing: '-0.02em', opacity: bar,
      }}>The page's player follows along</div>
      <div style={{
        position: 'absolute', left: 900, top: 720, fontSize: 30, fontWeight: 500, color: C.muted, opacity: bar,
      }}>Presets, or any speed from 0.5× to 3×</div>
      <Cursor path={[[0, { x: 1000, y: 980 }], [10, { x: 1000, y: 980 }], [44, chipOnStage], [80, chipOnStage], [110, { x: 1100, y: 1000 }]]} clicks={[50]} show={[6, 104]} />
      <Caption at={[0, SPEED]}>Change the <Em>speed</Em> while it reads</Caption>
    </Background>
  );
};

// "Start from…": pick a sentence with the mouse, and reading starts there.
export const PICK = 170;
export const Pick = () => {
  const frame = useCurrentFrame();
  const pickButton = onPopup(...Object.values(centre(shots.popupIdleRects['#pick'])));
  const point = onPage(shots.pickPoint.x, shots.pickPoint.y);
  return (
    <Background>
      <Camera frames={[[0, { x: 960, y: 540, z: 1 }], [56, { x: 960, y: 540, z: 1 }], [96, { x: 900, y: 620, z: 1.35 }]]}>
        <Browser iconGlow={ease(frame, [4, 10], [0, 1]) * ease(frame, [46, 60], [1, 0])}>
          <Shots list={[['article', 0], ['pick-before', 56], ['pick-hover', 92], ['pick-reading', 116]]} fade={7} />
        </Browser>
        <Popup list={[['popup-idle', 0]]} open={[4, 46]} height={shots['popup-idle'].height} />
        <Ring at={[18, 46]} {...ringAround(shots.popupIdleRects['#pick'])} radius={10} />
        <Cursor
          path={[[0, { x: 1400, y: 760 }], [8, { x: 1400, y: 760 }], [30, pickButton], [44, pickButton], [86, point], [140, point], [160, { x: point.x + 60, y: point.y + 120 }]]}
          clicks={[36, 108]} show={[4, 160]}
        />
      </Camera>
      <Caption pill at={[0, PICK]}>Or <Em>start from any sentence</Em></Caption>
    </Background>
  );
};

export const END = 126;
export const End = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const line = pop(frame, fps, 18, { damping: 200 });
  const url = pop(frame, fps, 30, { damping: 16, stiffness: 140 });
  return (
    <Background>
      <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', flexDirection: 'column' }}>
        <Wordmark size={128} />
        <div style={{ marginTop: 40, fontSize: 54, fontWeight: 800, color: C.accent, letterSpacing: '-0.03em', opacity: line, transform: `translateY(${(1 - line) * 18}px)` }}>
          Free and open source
        </div>
        <div style={{
          marginTop: 40, display: 'flex', alignItems: 'center', gap: 16, padding: '20px 36px', borderRadius: 60, background: C.ink, color: '#fff',
          fontSize: 38, fontWeight: 600, letterSpacing: '-0.01em', opacity: url, transform: `scale(${0.85 + 0.15 * url})`,
        }}>
          <svg width="38" height="38" viewBox="0 0 16 16" fill="#fff" aria-hidden="true">
            <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
          </svg>
          github.com/jayjay181818/Tellry
        </div>
      </AbsoluteFill>
    </Background>
  );
};
