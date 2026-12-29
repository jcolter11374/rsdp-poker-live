import React from 'react';
import { AbsoluteFill, Audio, Easing, Img, OffthreadVideo, Sequence, interpolate, staticFile, useCurrentFrame } from 'remotion';

// The fast cut. The music runs at 150 beats a minute: a beat is 12 frames and a bar of four beats is 48.
// Every cut is a hard cut on a beat. Colours are the site's own: dark background, felt green, white type, red accent.
const C = { bg: '#14171b', panel: '#1c2025', line: '#353b44', text: '#eef1f4', muted: '#9aa4af', red: '#ef5a4c', gold: '#f2b84b', go: '#1d8049' };
const FONT = 'Inter, system-ui, sans-serif';
const COND = "'Barlow Condensed', Inter, sans-serif";
const fontFace = `@font-face { font-family: 'Barlow Condensed'; font-weight: 700; src: url(${staticFile('barlow700.woff2')}) format('woff2'); }`;
const BEAT = 12;
const BAR = 48;
export const PUNCHY_TOTAL = 20 * BAR;
const clamp = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' } as const;
const out = Easing.out(Easing.cubic);

/** A word that lands once: starts big and settles in five frames. Before its moment it keeps its space. */
const Slam: React.FC<{ at?: number; children: React.ReactNode; style?: React.CSSProperties }> = ({ at = 0, children, style }) => {
  const f = useCurrentFrame();
  const t = interpolate(f, [at, at + 5], [0, 1], { ...clamp, easing: out });
  return <div style={{ transform: `scale(${1.5 - 0.5 * t})`, opacity: f < at ? 0 : Math.min(1, t * 2), ...style }}>{children}</div>;
};

/** A full stop in the logo's red, the one accent the captions use. */
const Dot: React.FC<{ children?: string }> = ({ children = '.' }) => <span style={{ color: C.red }}>{children}</span>;

const Logo: React.FC<{ size: number }> = ({ size }) => (
  <div style={{ fontFamily: FONT, fontWeight: 900, fontSize: size, letterSpacing: '-0.02em', color: C.text, lineHeight: 1 }}>
    RSDP <span style={{ color: C.red, fontStyle: 'italic' }}>Live!</span>
  </div>
);

/** The site's dark background with a soft felt-green glow. It does not move. */
const Glow: React.FC = () => <AbsoluteFill style={{ background: `radial-gradient(1200px 700px at 50% 52%, rgba(45,123,79,0.38), transparent 70%), ${C.bg}` }} />;

/** Footage filling the frame, held still on the felt (no zoom pulse). */
const Full: React.FC<{ children: React.ReactNode; zoom?: number; origin?: string }> = ({ children, zoom = 1.1, origin = '50% 42%' }) => (
  <AbsoluteFill style={{ transform: `scale(${zoom})`, transformOrigin: origin }}>{children}</AbsoluteFill>
);
const Clip: React.FC<{ src?: string; at: number; rate?: number }> = ({ src = 'hero.mp4', at, rate = 1 }) => (
  <OffthreadVideo src={staticFile(src)} startFrom={Math.round(at * 30)} playbackRate={rate} muted style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
);

/** The caption over footage. It lands once and stays while the pictures under it cut. */
const Tag: React.FC<{ children: string }> = ({ children }) => (
  <AbsoluteFill style={{ justifyContent: 'flex-end', alignItems: 'center', background: 'linear-gradient(to top, rgba(10,12,15,0.95), rgba(10,12,15,0.6) 22%, transparent 40%)' }}>
    <div style={{ marginBottom: 56 }}>
      <Slam>
        <div style={{ fontFamily: COND, fontWeight: 700, fontSize: 170, lineHeight: 1, letterSpacing: '0.02em', textTransform: 'uppercase', color: C.text, textShadow: '0 8px 40px rgba(0,0,0,0.8)' }}>
          {children.replace(/\.$/, '')}{children.endsWith('.') ? <Dot /> : null}
        </div>
      </Slam>
    </div>
  </AbsoluteFill>
);

const Word: React.FC<{ children: string; size?: number }> = ({ children, size = 330 }) => (
  <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', background: C.bg }}>
    <Slam><div style={{ fontFamily: COND, fontWeight: 700, fontSize: size, letterSpacing: '0.01em', textTransform: 'uppercase', color: C.text, lineHeight: 1 }}>{children.replace(/\.$/, '')}{children.endsWith('.') ? <Dot /> : null}</div></Slam>
  </AbsoluteFill>
);

const GAMES: [string, string][] = [['plo-mid.png', 'Omaha.'], ['stud-mid.png', 'Stud.'], ['razz-mid.png', 'Razz.'], ['badugi-mid.png', 'Badugi.']];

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
            <div style={{ fontFamily: COND, fontWeight: 700, fontSize: 76, textTransform: 'uppercase', color: C.text, lineHeight: 1 }}>Why switch<Dot>?</Dot></div>
            <div style={{ textAlign: 'center' }}><Logo size={52} /></div>
            <div style={{ textAlign: 'center', fontSize: 42, fontWeight: 800, color: C.muted }}>PokerNow</div>
          </div>
          {ROWS.map(([what, us, them], i) => {
            const at = i * 2 * BEAT;
            if (f < at) return <div key={what} style={{ height: 124, marginTop: 14 }} />;
            const t = interpolate(f, [at, at + 5], [0, 1], { ...clamp, easing: out });
            return (
              <div key={what} style={{ display: 'grid', gridTemplateColumns: cols, alignItems: 'center', height: 124, padding: '0 36px', marginTop: 14, borderRadius: 18, background: C.panel, border: `2px solid ${C.line}`, opacity: t, transform: `translateY(${(1 - t) * 24}px)` }}>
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
  const t = interpolate(f, [0, 8], [0, 1], { ...clamp, easing: out });
  const W = 440, H = Math.round((440 * 844) / 390);
  return (
    <AbsoluteFill>
      <Glow />
      <AbsoluteFill style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 120 }}>
        <div style={{ transform: `translateY(${(1 - t) * 500}px) rotate(${-4 + (1 - t) * 10}deg)`, padding: 14, borderRadius: 62, background: '#0a0b0d', boxShadow: '0 40px 120px rgba(0,0,0,0.75), 0 0 0 3px #3a4048' }}>
          <div style={{ width: W, height: H, borderRadius: 48, overflow: 'hidden' }}><Clip src="phone.mp4" at={18.4} rate={2} /></div>
        </div>
        <div style={{ width: 860 }}>
          <Slam at={4} style={{ transformOrigin: '0 50%' }}>
            <div style={{ fontFamily: COND, fontWeight: 700, fontSize: 190, lineHeight: 0.95, textTransform: 'uppercase', color: C.text }}>On your phone<Dot /></div>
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
  <AbsoluteFill>
    <Glow />
    <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center' }}>
      <Slam><div style={{ fontFamily: COND, fontWeight: 700, fontSize: 520, lineHeight: 0.9, textTransform: 'uppercase', color: C.text }}>Free<Dot /></div></Slam>
      <Slam at={BEAT}><div style={{ fontFamily: FONT, fontWeight: 800, fontSize: 58, color: C.muted, marginTop: 10 }}>No sign-up. No download. No subscription.</div></Slam>
    </AbsoluteFill>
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

/** The pictures: [length in beats, what plays]. Lengths add up to 20 bars. Card footage runs at real speed. */
const CUTS: [number, React.ReactNode][] = [
  [1, <Word>Poker</Word>],
  [1, <Word>night.</Word>],
  [2, <Word size={300}>Anywhere.</Word>],
  [4, <><Glow /><AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center' }}><Slam><Logo size={300} /></Slam></AbsoluteFill></>],
  [4, <Full zoom={1.02} origin="50% 45%"><Clip at={0} rate={2} /></Full>],
  [4, <Full zoom={1.05} origin="35% 45%"><Clip at={3.4} rate={3.2} /></Full>],
  [4, <Full><Clip at={10.25} /></Full>],
  [4, <Full><Clip at={35.1} /></Full>],
  ...GAMES.map(([src]): [number, React.ReactNode] => [2, <Full><Img src={staticFile(src)} style={{ width: '100%', height: '100%' }} /></Full>]),
  [3, <Full><Clip at={100.35} /></Full>],
  [5, <Full><Clip at={107.2} /></Full>],
  [4, <Full><Clip at={148.4} /></Full>],
  [8, <Phone />],
  [12, <Compare />],
  [4, <Free />],
  [12, <End />],
];
/** The captions, on their own track so each lands once: [first beat, length in beats, words]. */
const TAGS: [number, number, string][] = [
  [8, 4, 'Start a table.'], [12, 4, 'Send the link.'], [16, 8, 'Play.'],
  ...GAMES.map(([, name], i): [number, number, string] => [24 + i * 2, 2, name]),
  [32, 8, 'Run it twice.'], [40, 4, 'Bomb pots.'],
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
        return <Sequence key={i} from={from} durationInFrames={beats * BEAT}>{node}</Sequence>;
      })}
      {TAGS.map(([from, beats, words]) => (
        <Sequence key={from} from={from * BEAT} durationInFrames={beats * BEAT}><Tag>{words}</Tag></Sequence>
      ))}
    </AbsoluteFill>
  );
};
