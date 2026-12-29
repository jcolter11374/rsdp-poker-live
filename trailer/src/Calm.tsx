import React from 'react';
import { AbsoluteFill, Audio, Img, OffthreadVideo, Sequence, interpolate, staticFile, useCurrentFrame } from 'remotion';
import footage from './footage.json';

// The calm cut. Rules it keeps, from John's notes on the earlier cuts (29 Dec 2026):
//  - the table is the same size and in the same place in every table shot, and never zooms, pulses or shakes;
//  - pictures change by a slow fade, never a hard cut or a flash;
//  - each caption appears once, by fading in; nothing slams or scales;
//  - card footage plays at real speed;
//  - the site's own colours only: dark background, felt green, white type, the logo's red as the one accent.
// The music runs at 100 beats a minute: a beat is 18 frames.
const C = { bg: '#14171b', panel: '#1c2025', line: '#353b44', text: '#eef1f4', muted: '#9aa4af', red: '#ef5a4c', go: '#1d8049' };
const FONT = 'Inter, system-ui, sans-serif';
const COND = "'Barlow Condensed', Inter, sans-serif";
const fontFace = `@font-face { font-family: 'Barlow Condensed'; font-weight: 700; src: url(${staticFile('barlow700.woff2')}) format('woff2'); }`;
const BEAT = 18;
const FADE = 12;
export const CALM_TOTAL = 80 * BEAT;
const clamp = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' } as const;
const H = footage.hero as Record<string, number>;
const P = footage.phone as Record<string, number>;

/** Fades in and drifts up 10 pixels. That is all the movement any words get. */
const In: React.FC<{ at?: number; children: React.ReactNode; style?: React.CSSProperties }> = ({ at = 0, children, style }) => {
  const f = useCurrentFrame();
  const t = interpolate(f, [at, at + 14], [0, 1], clamp);
  return <div style={{ opacity: t, transform: `translateY(${(1 - t) * 10}px)`, ...style }}>{children}</div>;
};
const Dot: React.FC<{ children?: string }> = ({ children = '.' }) => <span style={{ color: C.red }}>{children}</span>;
const Logo: React.FC<{ size: number }> = ({ size }) => (
  <div style={{ fontFamily: FONT, fontWeight: 900, fontSize: size, letterSpacing: '-0.02em', color: C.text, lineHeight: 1 }}>
    RSDP <span style={{ color: C.red, fontStyle: 'italic' }}>Live!</span>
  </div>
);
const Glow: React.FC = () => <AbsoluteFill style={{ background: `radial-gradient(1200px 700px at 50% 52%, rgba(45,123,79,0.34), transparent 70%), ${C.bg}` }} />;
const Centre: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <AbsoluteFill><Glow /><AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', textAlign: 'center', fontFamily: FONT }}>{children}</AbsoluteFill></AbsoluteFill>
);
const Big: React.FC<{ children: React.ReactNode; size?: number }> = ({ children, size = 200 }) => (
  <div style={{ fontFamily: COND, fontWeight: 700, fontSize: size, lineHeight: 1, letterSpacing: '0.01em', textTransform: 'uppercase', color: C.text }}>{children}</div>
);

/** The site exactly as recorded: full frame, no zoom, so the table sits in the same place in every shot. */
const Clip: React.FC<{ src?: string; at: number; rate?: number }> = ({ src = "calm/hero.mp4", at, rate = 1 }) => (
  <AbsoluteFill style={{ background: C.bg }}>
    <OffthreadVideo src={staticFile(src)} startFrom={Math.max(0, Math.round(at * 30))} playbackRate={rate} muted style={{ width: '100%', height: '100%' }} />
  </AbsoluteFill>
);
/** The other games, as four equal framed pictures on one steady screen. The site draws some games' felt a little
 *  shorter than Hold'em's, so they are never shown full-frame one after another, where the table would seem to jump. */
const GAMES: [string, string][] = [['plo-mid', 'Omaha'], ['stud-mid', 'Seven Card Stud'], ['razz-mid', 'Razz'], ['badugi-mid', 'Badugi']];
const Games: React.FC = () => (
  <Centre>
    <In at={4}><Big size={110}>More than Hold'em<Dot /></Big></In>
    <div style={{ display: 'grid', gridTemplateColumns: '760px 760px', gap: '26px 40px', marginTop: 34 }}>
      {GAMES.map(([name, label], i) => (
        <In key={name} at={BEAT + i * BEAT * 2}>
          <div style={{ width: 760, height: 330, borderRadius: 18, overflow: 'hidden', border: `2px solid ${C.line}`, position: 'relative', background: C.bg }}>
            {/* The same crop of each picture: the felt and seats, without the bars above and below. */}
            <Img src={staticFile(`calm/${name}.png`)} style={{ position: 'absolute', width: 760, left: 0, top: -30 }} />
            <div style={{ position: 'absolute', left: 0, right: 0, bottom: 0, padding: '40px 22px 12px', background: 'linear-gradient(to top, rgba(10,12,15,0.95), transparent)', fontFamily: COND, fontWeight: 700, fontSize: 50, textTransform: 'uppercase', color: C.text, textAlign: 'left', letterSpacing: '0.03em' }}>{label}</div>
          </div>
        </In>
      ))}
    </div>
    <In at={BEAT * 10}><div style={{ fontWeight: 700, fontSize: 40, color: C.muted, marginTop: 26 }}>Plus Hi-Lo, Triple Draw, mixed games and Dealer's choice.</div></In>
  </Centre>
);

const ROWS: [string, string, string][] = [
  ['Bomb pots · 7-2 · double boards', 'Free', '$9.99 a month, or coins'],
  ['Stud · Razz · Triple Draw · Badugi', 'Yes', 'No'],
  ['Tournaments start themselves', 'Yes', 'Host presses Start'],
  ['Notes · full history · replay filters', 'Free', 'Plus only'],
];
// PokerNow's side comes from its own plans page (pokernow.com/subscription/plus), read on 29 Dec 2026.
const Compare: React.FC = () => {
  const cols = '1fr 320px 470px';
  return (
    <Centre>
      <div style={{ width: 1700, textAlign: 'left' }}>
        <In at={6} style={{ display: 'grid', gridTemplateColumns: cols, alignItems: 'end', padding: '0 36px 18px' }}>
          <div style={{ fontFamily: COND, fontWeight: 700, fontSize: 76, textTransform: 'uppercase', color: C.text, lineHeight: 1 }}>Why switch<Dot>?</Dot></div>
          <div style={{ textAlign: 'center' }}><Logo size={52} /></div>
          <div style={{ textAlign: 'center', fontSize: 42, fontWeight: 800, color: C.muted }}>PokerNow</div>
        </In>
        {ROWS.map(([what, us, them], i) => (
          <In key={what} at={BEAT + i * BEAT * 1.5} style={{ display: 'grid', gridTemplateColumns: cols, alignItems: 'center', height: 124, padding: '0 36px', marginTop: 14, borderRadius: 18, background: C.panel, border: `2px solid ${C.line}` }}>
            <div style={{ fontSize: 44, fontWeight: 800, color: C.text, whiteSpace: 'nowrap' }}>{what}</div>
            <div style={{ textAlign: 'center', fontSize: 54, fontWeight: 900, color: '#6fd39b' }}>✓ {us}</div>
            <div style={{ textAlign: 'center', fontSize: 38, fontWeight: 600, color: C.muted }}>{them}</div>
          </In>
        ))}
        <In at={BEAT * 7} style={{ fontSize: 24, fontWeight: 500, color: '#727c87', marginTop: 22, textAlign: 'center' }}>PokerNow details from its public plans page, December 2026. Not affiliated with PokerNow.</In>
      </div>
    </Centre>
  );
};

const Phone: React.FC = () => {
  const W = 440, Hh = Math.round((440 * 844) / 390);
  return (
    <AbsoluteFill>
      <Glow />
      <AbsoluteFill style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 120 }}>
        <div style={{ padding: 14, borderRadius: 62, background: '#0a0b0d', boxShadow: '0 40px 120px rgba(0,0,0,0.75), 0 0 0 3px #3a4048' }}>
          <div style={{ width: W, height: Hh, borderRadius: 48, overflow: 'hidden', position: 'relative' }}><Clip src="calm/phone.mp4" at={P['nlhe result 1'] - 3.2} /></div>
        </div>
        <div style={{ width: 860 }}>
          <In at={8}><Big size={190}>On your phone<Dot /></Big></In>
          <In at={BEAT * 2}><div style={{ fontFamily: FONT, fontWeight: 800, fontSize: 56, color: C.muted, marginTop: 24 }}>No app. Just the link.</div></In>
        </div>
      </AbsoluteFill>
    </AbsoluteFill>
  );
};

/** The pictures: [length in beats, what plays]. 80 beats in all. Each one fades in over the one before. */
const SHOTS: [number, React.ReactNode][] = [
  [4, <Centre><In at={6}><Big size={230}>Poker night<Dot /></Big></In><In at={BEAT * 1.5}><Big size={230}>Anywhere<Dot /></Big></In></Centre>],
  [4, <Centre><In at={4}><Logo size={300} /></In></Centre>],
  // The front page only: it ends just before the new table appears, so the first table seen is the steady one.
  [4, <Clip at={H.home} rate={0.75} />],
  [4, <Clip at={H.sat - 0.3} rate={2} />],
  [4, <Clip at={H.start - 0.2} />],
  [4, <Clip at={H['nlhe result 1'] - 1.6} />],
  [16, <Games />],
  [6, <Clip at={H['rit result'] - 2.4} />],
  [6, <Phone />],
  [12, <Compare />],
  [4, <Centre><In at={4}><Big size={520}>Free<Dot /></Big></In><In at={BEAT}><div style={{ fontWeight: 800, fontSize: 58, color: C.muted, marginTop: 10 }}>No sign-up. No download. No subscription.</div></In></Centre>],
  [12, <Centre><In at={4}><Logo size={250} /></In><In at={BEAT * 1.5}><div style={{ fontSize: 62, fontWeight: 800, color: C.text, marginTop: 40 }}>Next poker night, send this link.</div></In><In at={BEAT * 3}><div style={{ marginTop: 44, padding: '22px 50px', borderRadius: 18, background: C.go, color: '#fff', fontSize: 58, fontWeight: 900 }}>rsdp-poker-live.fly.dev</div></In></Centre>],
];
/** The captions over footage: [first beat, length in beats, words]. Each fades in once and fades out. */
const TAGS: [number, number, string][] = [
  [8, 4, 'Start a table.'], [12, 4, 'Send the link.'], [16, 8, 'Play.'],
  [40, 6, 'Run it twice.'],
];
const Tag: React.FC<{ len: number; children: string }> = ({ len, children }) => {
  const f = useCurrentFrame();
  const o = Math.min(interpolate(f, [FADE / 2, FADE / 2 + 12], [0, 1], clamp), interpolate(f, [len - 8, len], [1, 0], clamp));
  return (
    <AbsoluteFill style={{ justifyContent: 'flex-end', alignItems: 'center', opacity: o }}>
      <div style={{ marginBottom: 44, fontFamily: COND, fontWeight: 700, fontSize: 150, lineHeight: 1, letterSpacing: '0.02em', textTransform: 'uppercase', color: C.text, textShadow: '0 6px 30px rgba(0,0,0,0.9)' }}>
        {children.replace(/\.$/, '')}<Dot />
      </div>
    </AbsoluteFill>
  );
};
/** A steady dark band behind the captions for the whole footage stretch, so it doesn't blink between captions. */
const Band: React.FC<{ len: number }> = ({ len }) => {
  const f = useCurrentFrame();
  const o = Math.min(interpolate(f, [0, FADE], [0, 1], clamp), interpolate(f, [len - FADE, len], [1, 0], clamp));
  return <AbsoluteFill style={{ opacity: o, background: 'linear-gradient(to top, rgba(10,12,15,0.96), rgba(10,12,15,0.7) 20%, transparent 36%)' }} />;
};
const Shot: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const f = useCurrentFrame();
  return <AbsoluteFill style={{ opacity: interpolate(f, [0, FADE], [0, 1], clamp) }}>{children}</AbsoluteFill>;
};

export const Calm: React.FC = () => {
  let at = 0;
  return (
    <AbsoluteFill style={{ background: C.bg }}>
      <style>{fontFace}</style>
      <Audio src={staticFile('music-calm.wav')} />
      {SHOTS.map(([beats, node], i) => {
        const from = at;
        at += beats * BEAT;
        // Each shot stays up a little past its end, under the next one's fade-in.
        return <Sequence key={i} from={from} durationInFrames={beats * BEAT + FADE}><Shot>{node}</Shot></Sequence>;
      })}
      <Sequence from={8 * BEAT} durationInFrames={16 * BEAT}><Band len={16 * BEAT} /></Sequence>
      <Sequence from={40 * BEAT} durationInFrames={6 * BEAT}><Band len={6 * BEAT} /></Sequence>
      {TAGS.map(([from, beats, words]) => (
        <Sequence key={from} from={from * BEAT} durationInFrames={beats * BEAT}><Tag len={beats * BEAT}>{words}</Tag></Sequence>
      ))}
    </AbsoluteFill>
  );
};
