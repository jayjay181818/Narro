import { createContext, useContext } from 'react';
import { AbsoluteFill, Img, interpolate, spring, staticFile, useCurrentFrame, useVideoConfig } from 'remotion';
import { C, FONT, ease, shots, shot } from './theme.js';

// The stage's browser window: where the captured 1280×720 viewport sits on the 1920×1080 frame.
export const BROWSER = { x: 240, y: 150, width: 1440, chrome: 88 };
export const SCALE = BROWSER.width / shots.view.width;
export const CONTENT_Y = BROWSER.y + BROWSER.chrome;
export const CONTENT_H = shots.view.height * SCALE;
// A point in the captured page (CSS px) on the stage.
export const onPage = (x, y) => ({ x: BROWSER.x + x * SCALE, y: CONTENT_Y + y * SCALE });
// Tellry's toolbar button, and the popup that opens under it (at the page's scale).
export const TOOLBAR_ICON = { x: BROWSER.x + BROWSER.width - 46, y: BROWSER.y + 40 + 24 };
export const POPUP = { right: TOOLBAR_ICON.x + 22, top: CONTENT_Y + 2, scale: SCALE };
export const POPUP_W = 360 * POPUP.scale;
export const onPopup = (x, y) => ({ x: POPUP.right - POPUP_W + x * POPUP.scale, y: POPUP.top + y * POPUP.scale });
export const centre = (r) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });

export const Icon = ({ size, style }) => (
  <Img src={staticFile('tellry.svg')} style={{ width: size, height: size, display: 'block', ...style }} />
);

// A big caption at the top of the frame. `at`: [in, out] frames; it rises in and fades out. `pill`
// sets it on a dark pill, for captions over a page.
export const Caption = ({ at: [start, end], children, sub, y = 44, pill = false }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const enter = spring({ frame: frame - start, fps, config: { damping: 200 }, durationInFrames: 18 });
  const leave = ease(frame, [end - 8, end], [1, 0]);
  if (frame < start - 1 || frame > end + 1) return null;
  const text = pill
    ? { fontSize: 46, color: '#fff', background: 'rgba(26,25,23,.94)', padding: '20px 40px', borderRadius: 60, boxShadow: '0 18px 40px rgba(26,25,23,.28)' }
    : { fontSize: 60, color: C.ink };
  return (
    <div style={{
      position: 'absolute', left: 0, right: 0, top: y, display: 'flex', flexDirection: 'column', alignItems: 'center', fontFamily: FONT,
      opacity: Math.min(enter, leave), transform: `translateY(${(1 - enter) * 24}px)`,
    }}>
      <div style={{ fontWeight: 800, letterSpacing: '-0.03em', lineHeight: 1.1, ...text }}>
        <EmColour.Provider value={pill ? C.green : C.accent}>{children}</EmColour.Provider>
      </div>
      {sub ? <div style={{ fontSize: 30, fontWeight: 500, color: C.muted, marginTop: 16, letterSpacing: '-0.01em' }}>{sub}</div> : null}
    </div>
  );
};
const EmColour = createContext(C.accent);
export const Em = ({ children }) => <span style={{ color: useContext(EmColour) }}>{children}</span>;

// A browser window drawn around a captured page.
export const Browser = ({ children, title = 'The Mill on the River', url = 'riverside.example/walks/the-mill', iconGlow = 0 }) => (
  <div style={{
    position: 'absolute', left: BROWSER.x, top: BROWSER.y, width: BROWSER.width, height: BROWSER.chrome + CONTENT_H,
    borderRadius: 18, overflow: 'hidden', background: '#fff', fontFamily: FONT,
    boxShadow: '0 40px 80px rgba(26,25,23,.16), 0 0 0 1px rgba(26,25,23,.08)',
  }}>
    <div style={{ height: 40, background: '#ebe9e3', display: 'flex', alignItems: 'flex-end', paddingLeft: 20 }}>
      <div style={{ display: 'flex', gap: 9, alignSelf: 'center', marginRight: 26 }}>
        {['#e0dcd3', '#e0dcd3', '#e0dcd3'].map((c, i) => <div key={i} style={{ width: 13, height: 13, borderRadius: 7, background: c }} />)}
      </div>
      <div style={{
        height: 32, width: 300, background: '#fff', borderRadius: '10px 10px 0 0', display: 'flex', alignItems: 'center',
        gap: 10, padding: '0 16px', fontSize: 15, fontWeight: 500, color: '#3a3833',
      }}>
        <div style={{ width: 14, height: 14, borderRadius: 4, background: '#cdbf9f' }} />{title}
      </div>
    </div>
    <div style={{ height: 48, display: 'flex', alignItems: 'center', gap: 16, padding: '0 18px', borderBottom: '1px solid #ece9e2' }}>
      <span style={{ color: '#9a958a', fontSize: 22 }}>‹</span>
      <span style={{ color: '#c4bfb4', fontSize: 22 }}>›</span>
      <div style={{
        flex: 1, height: 32, borderRadius: 16, background: '#f1efea', display: 'flex', alignItems: 'center', padding: '0 16px',
        fontSize: 16, color: '#3a3833',
      }}>
        <span>{url.split('/')[0]}</span><span style={{ color: '#8f8a80' }}>/{url.split('/').slice(1).join('/')}</span>
      </div>
      <div style={{ width: 36, height: 36, borderRadius: 9, display: 'grid', placeItems: 'center', background: `rgba(79,181,110,${0.18 * iconGlow})` }}>
        <Icon size={24} style={{ borderRadius: 6 }} />
      </div>
    </div>
    <div style={{ position: 'relative', height: CONTENT_H, overflow: 'hidden' }}>{children}</div>
  </div>
);

// Captured pages that cross-fade into one another: [[name, fromFrame], ...].
export const Shots = ({ list, fade = 6, width = '100%' }) => {
  const frame = useCurrentFrame();
  return list.map(([name, from], i) => {
    const opacity = i === 0 ? 1 : ease(frame, [from, from + fade], [0, 1]);
    const next = list[i + 1];
    if (opacity === 0 || (next && frame > next[1] + fade)) return null;
    return <Img key={name} src={shot(name)} style={{ position: 'absolute', left: 0, top: 0, width, opacity }} />;
  });
};

// A mouse pointer following keyframes; `clicks` are frames where it presses.
export const Cursor = ({ path, clicks = [], show = [0, Infinity] }) => {
  const frame = useCurrentFrame();
  let { x, y } = path[0][1];
  if (frame > path[0][0]) {
    for (let i = 1; i < path.length; i++) {
      const [f0, p0] = path[i - 1];
      const [f1, p1] = path[i];
      if (frame <= f1) { x = ease(frame, [f0, f1], [p0.x, p1.x]); y = ease(frame, [f0, f1], [p0.y, p1.y]); break; }
      ({ x, y } = p1);
    }
  }
  const press = clicks.reduce((p, f) => Math.max(p, interpolate(frame, [f - 3, f, f + 5], [0, 1, 0], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' })), 0);
  const opacity = Math.min(ease(frame, [show[0], show[0] + 8], [0, 1]), ease(frame, [show[1] - 8, show[1]], [1, 0]));
  return (
    <>
      {clicks.map((f) => {
        const t = frame - f;
        if (t < 0 || t > 20) return null;
        const r = interpolate(t, [0, 20], [10, 46]);
        return <div key={f} style={{
          position: 'absolute', left: x - r, top: y - r, width: r * 2, height: r * 2, borderRadius: '50%',
          border: `4px solid ${C.green}`, opacity: interpolate(t, [0, 20], [0.9, 0]),
        }} />;
      })}
      <svg width="40" height="40" viewBox="0 0 24 24" style={{
        position: 'absolute', left: x - 6, top: y - 3, opacity, transform: `scale(${1 - 0.14 * press})`, transformOrigin: '6px 3px',
        filter: 'drop-shadow(0 3px 5px rgba(0,0,0,.25))', overflow: 'visible',
      }}>
        <path d="M5 2.5v17.2l4.4-4.1 2.9 6.6 2.7-1.2-2.9-6.5h6.1z" fill="#1a1917" stroke="#fff" strokeWidth="1.6" strokeLinejoin="round" />
      </svg>
    </>
  );
};

// Zooms the stage towards a point: keyframes [[frame, { x, y, z }], ...].
export const Camera = ({ frames, children }) => {
  const frame = useCurrentFrame();
  let cam = frames[0][1];
  if (frame > frames[0][0]) {
    for (let i = 1; i < frames.length; i++) {
      const [f0, a] = frames[i - 1];
      const [f1, b] = frames[i];
      if (frame <= f1) { cam = { x: ease(frame, [f0, f1], [a.x, b.x]), y: ease(frame, [f0, f1], [a.y, b.y]), z: ease(frame, [f0, f1], [a.z, b.z]) }; break; }
      cam = b;
    }
  }
  return (
    <AbsoluteFill style={{ transformOrigin: '0 0', transform: `translate(960px, 540px) scale(${cam.z}) translate(${-cam.x}px, ${-cam.y}px)` }}>
      {children}
    </AbsoluteFill>
  );
};

// A green label pointing at something.
export const Callout = ({ at: [start, end], x, y, children, side = 'left' }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const enter = spring({ frame: frame - start, fps, config: { damping: 14, stiffness: 160 } });
  const leave = ease(frame, [end - 8, end], [1, 0]);
  if (frame < start || frame > end) return null;
  return (
    <div style={{
      position: 'absolute', left: x, top: y, transform: `translate(${side === 'left' ? '-100%' : '0'}, -50%) scale(${0.6 + 0.4 * enter})`,
      transformOrigin: side === 'left' ? 'right center' : 'left center', opacity: Math.min(enter, leave),
      background: C.ink, color: '#fff', fontFamily: FONT, fontSize: 26, fontWeight: 700, padding: '14px 24px', borderRadius: 40,
      whiteSpace: 'nowrap', boxShadow: '0 14px 30px rgba(26,25,23,.25)', display: 'flex', alignItems: 'center', gap: 12,
    }}>
      <span style={{ width: 12, height: 12, borderRadius: 6, background: C.green }} />{children}
    </div>
  );
};

// A ring that draws attention to a rectangle on the stage.
export const Ring = ({ at: [start, end], x, y, width, height, radius = 16 }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const enter = spring({ frame: frame - start, fps, config: { damping: 12, stiffness: 140 } });
  const leave = ease(frame, [end - 8, end], [1, 0]);
  if (frame < start || frame > end) return null;
  const pad = 10 + (1 - enter) * 24;
  return <div style={{
    position: 'absolute', left: x - pad, top: y - pad, width: width + pad * 2, height: height + pad * 2, borderRadius: radius + pad / 2,
    border: `5px solid ${C.green}`, opacity: Math.min(enter, leave), boxShadow: '0 0 0 8px rgba(79,181,110,.15)',
  }} />;
};

// The real popup (a captured shot), springing open from Tellry's toolbar button.
export const Popup = ({ list, open: [openAt, closeAt], height }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const opening = spring({ frame: frame - openAt, fps, config: { damping: 18, stiffness: 180 } });
  const closing = ease(frame, [closeAt, closeAt + 8], [1, 0]);
  const v = Math.min(opening, closing);
  if (frame < openAt || frame > closeAt + 8) return null;
  return (
    <div style={{
      position: 'absolute', left: POPUP.right - POPUP_W, top: POPUP.top, width: POPUP_W, height: height * POPUP.scale,
      transformOrigin: '92% 0', transform: `scale(${0.85 + 0.15 * v})`, opacity: v, borderRadius: 14, overflow: 'hidden',
      boxShadow: '0 24px 60px rgba(26,25,23,.28), 0 0 0 1px rgba(26,25,23,.1)', background: '#fff',
    }}>
      <Shots list={list} />
    </div>
  );
};
