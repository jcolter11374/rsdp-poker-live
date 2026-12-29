import React from 'react';
import { AbsoluteFill, Audio, Easing, Img, OffthreadVideo, Sequence, interpolate, staticFile, useCurrentFrame } from 'remotion';

// The fast cut. The music runs at 150 beats a minute: a beat is 12 frames and a bar of four beats is 48.
// Every cut is a hard cut on a beat.
const C = { bg: '#14171b', panel: '#1c2025', line: '#353b44', text: '#eef1f4', muted: '#9aa4af', red: '#ef5a4c', gold: '#f2b84b', go: '#1d8049' };
const FONT = 'Inter, system-ui, sans-serif';
const COND = "'Barlow Condensed', Inter, sans-serif";
const fontFace = `@font-face { font-family: 'Barlow Condensed'; font-weight: 700; src: url(${staticFile('barlow700.woff2')}) format('woff2'); }`;
const BEAT = 12;
const BAR = 48;
export const PUNCHY_TOTAL = 20 * BAR;
const clamp = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' } as const;
const out = Easing.out(Easing.cubic);

/** 1 at the start of each beat, falling to 0: drives the small zoom "kick" on every beat. */
const usePulse = (every = BEAT) => {
  const f = useCurrentFrame();
  return Math.max(0, 1 - (f % every) / 7);
};

/** A word that slams in: starts big and lands in five frames. */
const Slam: React.FC<{ at?: number; children: React.ReactNode; style?: React.CSSProperties }> = ({ at = 0, children, style }) => {
  const f = useCurrentFrame();
  const t = interpolate(f, [at, at + 5], [0, 1], { ...clamp, easing: out });
  // Before its moment it still takes its space, so nothing else jumps when it lands.
  return <div style={{ transform: `scale(${2.2 - 1.2 * t})`, opacity: f < at ? 0 : Math.min(1, t * 2), ...style }}>{children}</div>;
};

const Flash: React.FC = () => {
  const f = useCurrentFrame();
  return <AbsoluteFill style={{ background: '#fff', opacity: interpolate(f, [0, 5], [0.55, 0], clamp), pointerEvents: 'none' }} />;
};

const Logo: React.FC<{ size: number }> = ({ size }) => (
  <div style={{ fontFamily: FONT, fontWeight: 900, fontSize: size, letterSpacing: '-0.02em', color: C.text, lineHeight: 1 }}>
    RSDP <span style={{ color: C.red, fontStyle: 'italic' }}>Live!</span>
  </div>
);

const Glow: React.FC<{ color?: string }> = ({ color = 'rgba(45,123,79,0.4)' }) => {
  const p = usePulse();
  return <AbsoluteFill style={{ background: `radial-gradient(${1100 + p * 200}px ${650 + p * 120}px at 50% 52%, ${color}, transparent 70%), ${C.bg}` }} />;
};

/** Footage filling the frame, pushed in on the felt, with a kick on each beat. */
const Full: React.FC<{ children: React.ReactNode; zoom?: number; origin?: string }> = ({ children, zoom = 1.12, origin = '50% 42%' }) => {
  const f = useCurrentFrame();
  const p = usePulse();
  return (
    <AbsoluteFill style={{ transform: `scale(${zoom + f * 0.0006 + p * 0.018})`, transformOrigin: origin }}>{children}</AbsoluteFill>
  );
};
const Clip: React.FC<{ src?: string; at: number; rate?: number }> = ({ src = 'hero.mp4', at, rate = 1 }) => (
  <OffthreadVideo src={staticFile(src)} startFrom={Math.round(at * 30)} playbackRate={rate} muted style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
);

/** The big label over footage: condensed capitals on a slanted red block. */
const Tag: React.FC<{ children: React.ReactNode; at?: number; color?: string; sub?: string }> = ({ children, at = 0, color = C.red, sub }) => (
  <AbsoluteFill style={{ justifyContent: 'flex-end', alignItems: 'center', background: 'linear-gradient(to top, rgba(8,10,12,0.92), transparent 38%)' }}>
    <div style={{ marginBottom: sub ? 50 : 70, textAlign: 'center' }}>
      <Slam at={at}>
        <div style={{ display: 'inline-block', background: color, transform: 'skewX(-8deg)', padding: '6px 44px 12px', boxShadow: '0 18px 50px rgba(0,0,0,0.6)' }}>
          <div style={{ transform: 'skewX(8deg)', fontFamily: COND, fontWeight: 700, fontSize: 150, lineHeight: 1, letterSpacing: '0.02em', textTransform: 'uppercase', color: color === C.gold ? '#1a1206' : '#fff' }}>{children}</div>
        </div>
      </Slam>
      {sub ? <div style={{ fontFamily: FONT, fontWeight: 700, fontSize: 40, color: C.text, marginTop: 22 }}>{sub}</div> : null}
    </div>
  </AbsoluteFill>
);

const Word: React.FC<{ children: React.ReactNode; color?: string; size?: number }> = ({ children, color = C.text, size = 330 }) => (
  <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', background: C.bg }}>
    <Slam><div style={{ fontFamily: COND, fontWeight: 700, fontSize: size, letterSpacing: '0.01em', textTransform: 'uppercase', color, lineHeight: 1 }}>{children}</div></Slam>
  </AbsoluteFill>
);

const GAMES: [string, string][] = [['plo-mid.png', 'Omaha'], ['stud-mid.png', 'Stud'], ['razz-mid.png', 'Razz'], ['badugi-mid.png', 'Badugi']];

// PokerNow's side comes from its own plans page (pokernow.com/subscription/plus), read on 29 Dec 2026.
const ROWS: [string, string, string][] = [
  ['Bomb pots · 7-2 · double boards', 'Free', '$9.99 a month, or coins'],
  ['Stud · Razz · Triple Draw · Badugi', 'Yes', 'No'],
  ['Tournaments start themselves', 'Yes', 'Host presses Start'],
  ['Notes · full history · replay filters', 'Free', 'Plus only'],
];
const Compare: React.FC = () => {
  const f = useCurrentFrame();
  const cols = '1fr 320px 470px';
  return (
    <AbsoluteFill>
      <Glow />
      <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', fontFamily: FONT }}>
        <div style={{ width: 1700 }}>
          <div style={{ display: 'grid', gridTemplateColumns: cols, alignItems: 'end', padding: '0 36px 18px' }}>
            <div style={{ fontFamily: COND, fontWeight: 700, fontSize: 76, textTransform: 'uppercase', color: C.gold, lineHeight: 1 }}>Why switch?</div>
            <div style={{ textAlign: 'center' }}><Logo size={52} /></div>
            <div style={{ textAlign: 'center', fontSize: 42, fontWeight: 800, color: C.muted }}>PokerNow</div>
          </div>
          {ROWS.map(([what, us, them], i) => {
            const at = i * 2 * BEAT;
            if (f < at) return <div key={what} style={{ height: 124, marginTop: 14 }} />;
            const t = interpolate(f, [at, at + 5], [0, 1], { ...clamp, easing: out });
            return (
              <div key={what} style={{ display: 'grid', gridTemplateColumns: cols, alignItems: 'center', height: 124, padding: '0 36px', marginTop: 14, borderRadius: 18, background: C.panel, border: `2px solid ${t < 1 ? C.gold : C.line}`, transform: `scale(${1.08 - 0.08 * t})` }}>
                <div style={{ fontSize: 44, fontWeight: 800, color: C.text, whiteSpace: 'nowrap' }}>{what}</div>
                <div style={{ textAlign: 'center', fontSize: 54, fontWeight: 900, color: '#6fd39b' }}>✓ {us}</div>
                <div style={{ textAlign: 'center', fontSize: 38, fontWeight: 600, color: C.muted }}>{them}</div>
              </div>
            );
          })}
          <div style={{ fontSize: 24, fontWeight: 500, color: '#727c87', marginTop: 22, textAlign: 'center' }}>PokerNow details from its public plans page, December 2026. Not affiliated with PokerNow.</div>
        </div>
      </AbsoluteFill>
    </AbsoluteFill>
  );
};

const Phone: React.FC = () => {
  const f = useCurrentFrame();
  const p = usePulse();
  const t = interpolate(f, [0, 8], [0, 1], { ...clamp, easing: out });
  const W = 440, H = Math.round((440 * 844) / 390);
  return (
    <AbsoluteFill>
      <Glow />
      <AbsoluteFill style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 120 }}>
        <div style={{ transform: `translateY(${(1 - t) * 500}px) rotate(${-4 + (1 - t) * 10}deg) scale(${1 + p * 0.015})`, padding: 14, borderRadius: 62, background: '#0a0b0d', boxShadow: '0 40px 120px rgba(0,0,0,0.75), 0 0 0 3px #3a4048' }}>
          <div style={{ width: W, height: H, borderRadius: 48, overflow: 'hidden' }}><Clip src="phone.mp4" at={18.4} rate={2} /></div>
        </div>
        <div style={{ width: 860 }}>
          <Slam at={4} style={{ transformOrigin: '0 50%' }}>
            <div style={{ fontFamily: COND, fontWeight: 700, fontSize: 190, lineHeight: 0.95, textTransform: 'uppercase', color: C.text }}>On your <span style={{ color: C.gold }}>phone.</span></div>
          </Slam>
          <Slam at={BAR} style={{ transformOrigin: '0 50%' }}>
            <div style={{ fontFamily: FONT, fontWeight: 800, fontSize: 56, color: C.muted, marginTop: 24 }}>No app. Just the link.</div>
          </Slam>
        </div>
      </AbsoluteFill>
    </AbsoluteFill>
  );
};

const Free: React.FC = () => (
  <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', background: C.gold }}>
    <Slam><div style={{ fontFamily: COND, fontWeight: 700, fontSize: 520, lineHeight: 0.9, textTransform: 'uppercase', color: '#1a1206' }}>Free.</div></Slam>
    <Slam at={BEAT}><div style={{ fontFamily: FONT, fontWeight: 900, fontSize: 58, color: '#1a1206', marginTop: 10 }}>No sign-up. No download. No subscription.</div></Slam>
  </AbsoluteFill>
);

const End: React.FC = () => (
  <AbsoluteFill>
    <Glow />
    <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', fontFamily: FONT, textAlign: 'center' }}>
      <Slam><Logo size={250} /></Slam>
      <Slam at={BEAT * 2}><div style={{ fontSize: 62, fontWeight: 800, color: C.text, marginTop: 40 }}>Next poker night, send this link.</div></Slam>
      <Slam at={BEAT * 4}><div style={{ marginTop: 44, padding: '22px 50px', borderRadius: 18, background: C.go, color: '#fff', fontSize: 58, fontWeight: 900 }}>rsdp-poker-live.fly.dev</div></Slam>
    </AbsoluteFill>
  </AbsoluteFill>
);

/** [length in beats, what plays]. Lengths add up to 20 bars. */
const CUTS: [number, React.ReactNode][] = [
  [1, <Word>Poker</Word>],
  [1, <Word>night.</Word>],
  [2, <Word color={C.gold} size={300}>Anywhere.</Word>],
  [4, <><Glow /><AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center' }}><Slam><Logo size={300} /></Slam></AbsoluteFill></>],
  [4, <><Full zoom={1.02} origin="50% 45%"><Clip at={0} rate={2} /></Full><Tag>Start a table.</Tag></>],
  [4, <><Full zoom={1.05} origin="35% 45%"><Clip at={3.4} rate={3.2} /></Full><Tag>Send the link.</Tag></>],
  [4, <><Full><Clip at={10.25} /></Full><Tag color={C.gold}>Play.</Tag></>],
  [4, <><Full><Clip at={34.4} rate={1.6} /></Full><Tag color={C.gold}>Play.</Tag></>],
  ...GAMES.map(([src, name]): [number, React.ReactNode] => [2, <><Full zoom={1.1}><Img src={staticFile(src)} style={{ width: '100%', height: '100%' }} /></Full><Tag>{name}</Tag></>]),
  [6, <><Full><Clip at={98.8} rate={4.3} /></Full><Tag>Run it twice.</Tag></>],
  [2, <><Full><Clip at={110.1} /></Full><Tag>Run it twice.</Tag></>],
  [4, <><Full><Clip at={147.3} rate={1.5} /></Full><Tag>Bomb pots.</Tag></>],
  [8, <Phone />],
  [12, <Compare />],
  [4, <Free />],
  [12, <End />],
];

export const Punchy: React.FC = () => {
  let at = 0;
  return (
    <AbsoluteFill style={{ background: C.bg }}>
      <style>{fontFace}</style>
      <Audio src={staticFile('music-punchy.wav')} />
      {CUTS.map(([beats, node], i) => {
        const from = at;
        at += beats * BEAT;
        return (
          <Sequence key={i} from={from} durationInFrames={beats * BEAT}>
            {node}
            <Flash />
          </Sequence>
        );
      })}
    </AbsoluteFill>
  );
};
