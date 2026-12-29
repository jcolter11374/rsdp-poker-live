import React from 'react';
import { AbsoluteFill, Audio, Easing, Img, OffthreadVideo, Sequence, interpolate, spring, staticFile, useCurrentFrame, useVideoConfig } from 'remotion';

// Colours and type come from the site's own stylesheet (apps/web/src/styles.css).
const C = { bg: '#14171b', panel: '#1c2025', line: '#353b44', text: '#eef1f4', muted: '#9aa4af', red: '#ef5a4c', gold: '#f2b84b', felt: '#2d7b4f', feltEdge: '#23603e', go: '#1d8049' };
const FONT = "Inter, system-ui, sans-serif";
const COND = "'Barlow Condensed', Inter, sans-serif";
const fontFace = `@font-face { font-family: 'Barlow Condensed'; font-weight: 700; src: url(${staticFile('barlow700.woff2')}) format('woff2'); }`;

// Scene lengths in frames (30 a second).
// The music runs at 120 beats a minute, so a beat is 15 frames. Every scene starts on a beat: each length is a
// multiple of 30 plus the cross-fade.
const S = { open: 102, logo: 72, start: 192, holdem: 192, games: 222, extras: 252, phone: 162, tourney: 102, fair: 132, compare: 222, end: 150 };
const OVER = 12; // scenes overlap by this much for the cross-fade
export const TOTAL = Object.values(S).reduce((a, b) => a + b, 0) - OVER * (Object.keys(S).length - 1);

const clamp = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' } as const;
const ease = Easing.bezier(0.16, 1, 0.3, 1);

/** Fades a scene in and out over the overlap. */
const Scene: React.FC<{ len: number; children: React.ReactNode; last?: boolean }> = ({ len, children, last }) => {
  const f = useCurrentFrame();
  const o = Math.min(interpolate(f, [0, OVER], [0, 1], clamp), last ? 1 : interpolate(f, [len - OVER, len], [1, 0], clamp));
  return <AbsoluteFill style={{ opacity: o }}>{children}</AbsoluteFill>;
};

const Backdrop: React.FC<{ glow?: string }> = ({ glow = 'rgba(45,123,79,0.35)' }) => (
  <AbsoluteFill style={{ background: `radial-gradient(1200px 700px at 50% 55%, ${glow}, transparent 70%), ${C.bg}` }} />
);

const Logo: React.FC<{ size: number }> = ({ size }) => (
  <div style={{ fontFamily: FONT, fontWeight: 900, fontSize: size, letterSpacing: '-0.02em', color: C.text, lineHeight: 1 }}>
    RSDP <span style={{ color: C.red, fontStyle: 'italic' }}>Live!</span>
  </div>
);

/** Words that rise in one after another. */
const Rise: React.FC<{ at: number; children: React.ReactNode; style?: React.CSSProperties }> = ({ at, children, style }) => {
  const f = useCurrentFrame();
  const t = interpolate(f, [at, at + 18], [0, 1], { ...clamp, easing: ease });
  return <div style={{ opacity: t, transform: `translateY(${(1 - t) * 40}px)`, ...style }}>{children}</div>;
};

/** A site recording in a rounded window, slowly pushing in. */
const Shot: React.FC<{ len: number; children: React.ReactNode; from?: number; to?: number; origin?: string; y?: number }> = ({ len, children, from = 0.86, to = 0.9, origin = '50% 50%', y = -40 }) => {
  const f = useCurrentFrame();
  const s = interpolate(f, [0, len], [from, to]);
  return (
    <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center' }}>
      <div style={{ width: 1920, height: 1080, transform: `translateY(${y}px) scale(${s})`, transformOrigin: origin, borderRadius: 22, overflow: 'hidden', boxShadow: '0 40px 120px rgba(0,0,0,0.7), 0 0 0 2px rgba(255,255,255,0.08)' }}>{children}</div>
    </AbsoluteFill>
  );
};

const Clip: React.FC<{ src: string; at: number; rate?: number; style?: React.CSSProperties }> = ({ src, at, rate = 1, style }) => (
  <OffthreadVideo src={staticFile(src)} startFrom={Math.round(at * 30)} playbackRate={rate} muted style={{ width: '100%', height: '100%', objectFit: 'cover', ...style }} />
);

/** The big line at the bottom of a footage scene. */
const Caption: React.FC<{ at?: number; children: React.ReactNode; sub?: React.ReactNode }> = ({ at = 6, children, sub }) => (
  <AbsoluteFill style={{ justifyContent: 'flex-end', alignItems: 'center', background: 'linear-gradient(to top, rgba(10,12,15,0.96) 0%, rgba(10,12,15,0.8) 16%, transparent 34%)' }}>
    <div style={{ marginBottom: 54, textAlign: 'center', fontFamily: FONT }}>
      <Rise at={at} style={{ fontSize: 84, fontWeight: 900, letterSpacing: '-0.025em', color: C.text, lineHeight: 1.05 }}>{children}</Rise>
      {sub ? <Rise at={at + 12} style={{ fontSize: 38, fontWeight: 600, color: C.muted, marginTop: 14 }}>{sub}</Rise> : null}
    </div>
  </AbsoluteFill>
);

const Open: React.FC = () => (
  <Scene len={S.open}>
    <Backdrop glow="rgba(45,123,79,0.22)" />
    <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', fontFamily: FONT, color: C.text }}>
      <Rise at={8} style={{ fontSize: 110, fontWeight: 900, letterSpacing: '-0.03em' }}>Poker night.</Rise>
      <Rise at={34} style={{ fontSize: 110, fontWeight: 900, letterSpacing: '-0.03em', color: C.gold }}>Wherever your friends are.</Rise>
    </AbsoluteFill>
  </Scene>
);

const LogoScene: React.FC = () => {
  const f = useCurrentFrame();
  const { fps } = useVideoConfig();
  const s = spring({ frame: f - 6, fps, config: { damping: 13, stiffness: 120 } });
  return (
    <Scene len={S.logo}>
      <Backdrop />
      <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center' }}>
        <div style={{ transform: `scale(${0.6 + 0.4 * s})`, opacity: Math.min(1, s * 1.5) }}><Logo size={260} /></div>
      </AbsoluteFill>
    </Scene>
  );
};

const Start: React.FC = () => {
  const f = useCurrentFrame();
  const words = ['Start a table.', 'Send the link.', 'Play.'];
  return (
    <Scene len={S.start}>
      <Backdrop />
      <Shot len={S.start}>
        <Sequence durationInFrames={90} layout="none"><Clip src="hero.mp4" at={0} /></Sequence>
        {/* Friends take their seats, at double speed. */}
        <Sequence from={90} layout="none"><Clip src="hero.mp4" at={2.95} rate={1.7} /></Sequence>
      </Shot>
      <AbsoluteFill style={{ justifyContent: 'flex-end', alignItems: 'center', background: 'linear-gradient(to top, rgba(10,12,15,0.96) 0%, rgba(10,12,15,0.8) 16%, transparent 34%)' }}>
        <div style={{ marginBottom: 60, display: 'flex', gap: 30, fontFamily: FONT, fontSize: 84, fontWeight: 900, letterSpacing: '-0.025em' }}>
          {words.map((w, i) => {
            const at = [10, 70, 130][i];
            const t = interpolate(f, [at, at + 16], [0, 1], { ...clamp, easing: ease });
            return <span key={w} style={{ opacity: t, transform: `translateY(${(1 - t) * 36}px)`, color: i === 2 ? C.gold : C.text }}>{w}</span>;
          })}
        </div>
      </AbsoluteFill>
    </Scene>
  );
};

const Holdem: React.FC = () => (
  <Scene len={S.holdem}>
    <Backdrop />
    <Shot len={S.holdem} from={0.88} to={0.93} origin="50% 40%">
      <Sequence durationInFrames={75} layout="none"><Clip src="hero.mp4" at={10.25} /></Sequence>
      <Sequence from={75} layout="none"><Clip src="hero.mp4" at={31.6} rate={1.6} /></Sequence>
    </Shot>
    <Caption sub="Nothing to download. Nothing to pay.">No sign-up. Free.</Caption>
  </Scene>
);

const GAMES: [string, string][] = [['plo-mid.png', 'Omaha'], ['stud-mid.png', 'Seven Card Stud'], ['razz-mid.png', 'Razz'], ['badugi-mid.png', 'Badugi']];
const Games: React.FC = () => {
  const f = useCurrentFrame();
  const each = 30;
  const listAt = each * GAMES.length;
  return (
    <Scene len={S.games}>
      <Backdrop />
      {GAMES.map(([src, name], i) => (
        <Sequence key={src} from={i * each} durationInFrames={i === GAMES.length - 1 ? S.games - i * each : each}>
          <Shot len={each * 2} from={0.9} to={0.98} origin="50% 42%"><Img src={staticFile(src)} style={{ width: '100%', height: '100%' }} /></Shot>
        </Sequence>
      ))}
      <AbsoluteFill style={{ opacity: interpolate(f, [listAt - 4, listAt + 10], [0, 0.82], clamp), background: '#0b0d10' }} />
      {GAMES.map(([src, name], i) => {
        const l = f - i * each;
        if (l < 0 || l >= each) return null;
        const t = interpolate(l, [0, 8], [0, 1], { ...clamp, easing: ease });
        return (
          <AbsoluteFill key={name} style={{ justifyContent: 'flex-end', alignItems: 'center', background: 'linear-gradient(to top, rgba(10,12,15,0.96) 0%, rgba(10,12,15,0.8) 16%, transparent 34%)' }}>
            <div style={{ marginBottom: 54, fontFamily: COND, fontWeight: 700, fontSize: 130, letterSpacing: '0.04em', textTransform: 'uppercase', color: C.gold, opacity: t, transform: `scale(${1.15 - 0.15 * t})` }}>{name}</div>
          </AbsoluteFill>
        );
      })}
      {f >= listAt ? (
        <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', fontFamily: FONT, textAlign: 'center' }}>
          <Rise at={listAt + 2} style={{ fontSize: 96, fontWeight: 900, letterSpacing: '-0.025em', color: C.text }}>More than Hold'em.</Rise>
          <Rise at={listAt + 12} style={{ fontFamily: COND, fontWeight: 700, fontSize: 54, letterSpacing: '0.06em', textTransform: 'uppercase', color: C.gold, marginTop: 40, maxWidth: 1500, lineHeight: 1.3 }}>
            Omaha · Hi-Lo · Stud · Razz · Triple Draw · Badugi<br />Mixed games · Dealer's choice
          </Rise>
        </AbsoluteFill>
      ) : null}
    </Scene>
  );
};

const Extras: React.FC = () => {
  const f = useCurrentFrame();
  const cut = 150;
  return (
    <Scene len={S.extras}>
      <Backdrop />
      <Shot len={S.extras} from={0.9} to={0.95} origin="50% 40%">
        <Sequence durationInFrames={120} layout="none"><Clip src="hero.mp4" at={98.8} rate={2.6} /></Sequence>
        {/* Skips half a second where the loser's rebuy window flashes up. */}
        <Sequence from={120} durationInFrames={cut - 120} layout="none"><Clip src="hero.mp4" at={110.1} /></Sequence>
        <Sequence from={cut} layout="none"><Clip src="hero.mp4" at={147.3} rate={1.4} /></Sequence>
      </Shot>
      {f < cut ? <Caption sub="All in? Deal the rest two times.">Run it twice.</Caption> : null}
      <Sequence from={cut} layout="none"><Caption at={2} sub="Straddles. 7-2 bounty. Double boards. Rabbit hunts.">Bomb pots.</Caption></Sequence>
    </Scene>
  );
};

const Phone: React.FC = () => {
  const f = useCurrentFrame();
  const { fps } = useVideoConfig();
  const s = spring({ frame: f - 4, fps, config: { damping: 16, stiffness: 90 } });
  const W = 430, H = Math.round((430 * 844) / 390);
  return (
    <Scene len={S.phone}>
      <Backdrop />
      <AbsoluteFill style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 130 }}>
        <div style={{ transform: `translateY(${(1 - s) * 200}px) rotate(${(1 - s) * 6 - 2}deg)`, opacity: Math.min(1, s * 2), padding: 14, borderRadius: 62, background: '#0a0b0d', boxShadow: '0 40px 120px rgba(0,0,0,0.75), 0 0 0 3px #3a4048, inset 0 0 0 2px #000' }}>
          <div style={{ width: W, height: H, borderRadius: 48, overflow: 'hidden' }}><Clip src="phone.mp4" at={18.4} rate={1.5} /></div>
        </div>
        <div style={{ fontFamily: FONT, width: 820 }}>
          <Rise at={14} style={{ fontSize: 104, fontWeight: 900, letterSpacing: '-0.03em', color: C.text, lineHeight: 1.02 }}>Plays on your phone.</Rise>
          <Rise at={30} style={{ fontSize: 44, fontWeight: 600, color: C.muted, marginTop: 26 }}>Open the link and sit down. No app to install.</Rise>
        </div>
      </AbsoluteFill>
    </Scene>
  );
};

const Tourney: React.FC = () => (
  <Scene len={S.tourney}>
    <Backdrop glow="rgba(242,184,75,0.16)" />
    <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', fontFamily: FONT, textAlign: 'center' }}>
      <Rise at={6} style={{ fontFamily: COND, fontWeight: 700, fontSize: 52, letterSpacing: '0.14em', textTransform: 'uppercase', color: C.gold }}>Tournaments</Rise>
      <Rise at={14} style={{ fontSize: 112, fontWeight: 900, letterSpacing: '-0.03em', color: C.text, marginTop: 10 }}>Schedule it. It starts itself.</Rise>
      <Rise at={30} style={{ fontSize: 42, fontWeight: 600, color: C.muted, marginTop: 26 }}>Blind levels, breaks, table moves and payouts run on their own.</Rise>
    </AbsoluteFill>
  </Scene>
);

const Fair: React.FC = () => {
  const f = useCurrentFrame();
  return (
    <Scene len={S.fair}>
      <AbsoluteFill style={{ background: C.bg }}>
        <Img src={staticFile('fairness.png')} style={{ width: '100%', height: '100%', opacity: 0.12, transform: `scale(${interpolate(f, [0, S.fair], [1.05, 1.12])})`, filter: 'blur(2px)' }} />
      </AbsoluteFill>
      <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', fontFamily: FONT, textAlign: 'center' }}>
        <Rise at={6} style={{ fontFamily: COND, fontWeight: 700, fontSize: 52, letterSpacing: '0.14em', textTransform: 'uppercase', color: C.gold }}>Fair dealing you can check</Rise>
        <Rise at={14} style={{ fontSize: 100, fontWeight: 900, letterSpacing: '-0.03em', color: C.text, marginTop: 10, maxWidth: 1600, lineHeight: 1.05 }}>Every shuffle is locked before the deal.</Rise>
        <Rise at={34} style={{ fontSize: 42, fontWeight: 600, color: C.muted, marginTop: 26 }}>Check any hand afterwards. The records are public.</Rise>
      </AbsoluteFill>
    </Scene>
  );
};

// What PokerNow offers comes from its own plans page (pokernow.com/subscription/plus), read on 29 Dec 2026.
const ROWS: [string, string, string][] = [
  ['Bomb pots, 7-2 bounty, double boards', 'Free', 'Coins, or Plus at $9.99 a month'],
  ['Stud, Razz, Triple Draw, Badugi', 'Yes', 'No'],
  ['Tournaments start on their own', 'Yes', 'Host presses Start'],
  ['Notes, full hand history, replay filters', 'Free', 'Plus only'],
];
const Compare: React.FC = () => {
  const f = useCurrentFrame();
  const cols = '1fr 400px 520px';
  return (
    <Scene len={S.compare}>
      <Backdrop glow="rgba(45,123,79,0.28)" />
      <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', fontFamily: FONT }}>
        <Rise at={4} style={{ fontSize: 84, fontWeight: 900, letterSpacing: '-0.03em', color: C.text, marginBottom: 44 }}>
          The paid extras, <span style={{ color: C.gold }}>free.</span>
        </Rise>
        <div style={{ width: 1640 }}>
          <Rise at={14} style={{ display: 'grid', gridTemplateColumns: cols, alignItems: 'end', padding: '0 36px 14px' }}>
            <div />
            <div style={{ textAlign: 'center' }}><Logo size={50} /></div>
            <div style={{ textAlign: 'center', fontSize: 40, fontWeight: 800, color: C.muted }}>PokerNow</div>
          </Rise>
          {ROWS.map(([what, us, them], i) => {
            const at = 30 + i * 30;
            const t = interpolate(f, [at, at + 14], [0, 1], { ...clamp, easing: ease });
            const good = { color: '#6fd39b', fontWeight: 900 } as const;
            return (
              <div key={what} style={{ display: 'grid', gridTemplateColumns: cols, alignItems: 'center', padding: '24px 36px', marginTop: 12, borderRadius: 18, background: C.panel, border: `2px solid ${C.line}`, opacity: t, transform: `translateX(${(1 - t) * -60}px)` }}>
                <div style={{ fontSize: 42, fontWeight: 700, color: C.text }}>{what}</div>
                <div style={{ textAlign: 'center', fontSize: 46, ...good }}>✓ {us}</div>
                <div style={{ textAlign: 'center', fontSize: 36, fontWeight: 600, color: C.muted }}>{them}</div>
              </div>
            );
          })}
        </div>
        <Rise at={150} style={{ fontSize: 26, fontWeight: 500, color: '#727c87', marginTop: 30 }}>PokerNow details from its public plans page, December 2026. Not affiliated with PokerNow.</Rise>
      </AbsoluteFill>
    </Scene>
  );
};

const End: React.FC = () => {
  const f = useCurrentFrame();
  const { fps } = useVideoConfig();
  const s = spring({ frame: f - 8, fps, config: { damping: 14, stiffness: 110 } });
  return (
    <Scene len={S.end} last>
      <Backdrop />
      <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center', fontFamily: FONT, textAlign: 'center' }}>
        <div style={{ transform: `scale(${0.7 + 0.3 * s})`, opacity: Math.min(1, s * 1.5) }}><Logo size={210} /></div>
        <Rise at={28} style={{ fontSize: 54, fontWeight: 700, color: C.text, marginTop: 40 }}>Next poker night, send this link.</Rise>
        <Rise at={44} style={{ marginTop: 44, padding: '20px 44px', borderRadius: 18, background: C.go, color: '#fff', fontSize: 50, fontWeight: 800 }}>rsdp-poker-live.fly.dev</Rise>
      </AbsoluteFill>
    </Scene>
  );
};

export const Trailer: React.FC = () => {
  const scenes: [number, React.FC][] = [[S.open, Open], [S.logo, LogoScene], [S.start, Start], [S.holdem, Holdem], [S.games, Games], [S.extras, Extras], [S.phone, Phone], [S.tourney, Tourney], [S.fair, Fair], [S.compare, Compare], [S.end, End]];
  let at = 0;
  return (
    <AbsoluteFill style={{ background: C.bg }}>
      <style>{fontFace}</style>
      <Audio src={staticFile('music.wav')} />
      {scenes.map(([len, Comp], i) => {
        const from = at;
        at += len - OVER;
        return <Sequence key={i} from={from} durationInFrames={len}><Comp /></Sequence>;
      })}
    </AbsoluteFill>
  );
};
