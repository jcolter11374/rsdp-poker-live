import { useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { BettingKind } from '@rsdp/engine/core';
import type { TableView } from '@rsdp/engine/wire';
import { getVariant } from '@rsdp/engine/variants';
import { levelGameNow } from '../../tournament/gameClock';
import { useNow, useTournament } from '../../tournament/hooks';
import { gameHeading, type GameStep } from './gameChange';

/*
 * The game being played, lettered on the felt just over the pot and the board, where players are looking (#542). The
 * top bar names the game too, but in a corner of the screen, and players in a mixed game kept forgetting which one was
 * on. It is print on the cloth, in plain white capitals on a straight line (John, 2026-12-29, D46; first gold on a curve, D45): it
 * takes no room in the board's column, so the pot and the board sit where they always have and nothing moves for it,
 * and chips lie over it. It is drawn as big as the room between the seats around it allows (roomFor), so a full table
 * of Omaha hands, whose seats reach furthest in, still shows all of it. It is always centred over the pot.
 */

/** The game a table is playing, or is about to: the hand on the felt, else the next hand's. Null when not known yet. */
export function tableGame(view: Pick<TableView, 'hand' | 'upcoming'>): GameStep | null {
  if (view.hand) return { gameId: view.hand.gameId, betting: view.hand.betting };
  if (view.upcoming) return { gameId: view.upcoming.gameId, betting: view.upcoming.betting };
  return null;
}

/** The room between the seats takes about this many letters on a line at a size that reads well. */
export const LINE_LETTERS = 16;

/**
 * The name in capitals, on one line, or two when it is long: split at the space nearest its middle ("POT-LIMIT" over
 * "OMAHA HI-LO"), so the letters keep a size that can be read.
 */
export function letteringLines(name: string, longest = LINE_LETTERS): string[] {
  const text = name.toUpperCase();
  if (text.length <= longest) return [text];
  const spaces = [...text.matchAll(/ /g)].map((m) => m.index);
  if (!spaces.length) return [text];
  const at = spaces.reduce((best, i) => (Math.abs(i - text.length / 2) < Math.abs(best - text.length / 2) ? i : best));
  return [text.slice(0, at), text.slice(at + 1)];
}

/**
 * `shift`: how far the board's middle stands from the felt's, in pixels down (Table.tsx). `tall`: the board is in two
 * rows (two boards, or run twice), so the lettering stands higher to stay clear of the upper one. `boardOut`: a card
 * lies in the middle, which in a game with no board happens only when a full stud table runs out of cards.
 */
export function FeltGame({ view, shift = 0, tall = false, boardOut = false }: { view: TableView; shift?: number; tall?: boolean; boardOut?: boolean }) {
  const game = tableGame(view);
  // It keeps one size and one spot through a hand and from hand to hand (John, 2026-12-29): the room is measured again
  // only when someone sits down or leaves, or the table changes size.
  const layout = view.seats.map((seat) => (seat ? 1 : 0)).join('');
  if (game) return <Lettering game={game} layout={layout} shift={shift} tall={tall} boardOut={boardOut} />;
  // A tournament table before its first hand: the clock says which game the level plays.
  return view.tournamentId ? <FromClock tournamentId={view.tournamentId} layout={layout} shift={shift} tall={tall} boardOut={boardOut} /> : null;
}

function FromClock({ tournamentId, layout, shift, tall, boardOut }: { tournamentId: string; layout: string; shift: number; tall: boolean; boardOut: boolean }) {
  const { state, skew } = useTournament(tournamentId);
  const now = useNow(500) + skew;
  const game = state ? levelGameNow(state, now) : null;
  return game ? <Lettering game={game} layout={layout} shift={shift} tall={tall} boardOut={boardOut} /> : null;
}

/** In the drawing's own units: a letter's advance, a line's height, and how far a line's ends dip below its middle. */
const LETTER = 18;
const LINE = 31;
const DIP = 0;

interface Rect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** The sizes tried, largest first: the lettering is never drawn under half its full size. */
const SIZES = [1, 0.9, 0.8, 0.7, 0.6, 0.5];
/** Clear cloth kept between the lettering and a nameplate or a player's cards. */
const CLEAR = 4;

/** A slice of the lettering at full size: from `left` to `right` of its middle, its letters reach `height` above its foot. */
export interface Slice {
  left: number;
  right: number;
  height: number;
}

/**
 * How much of its full size the lettering can be drawn at without running under a seat. It stands on `bottom`, centred
 * on `x`, and shrinks towards the middle of its foot. It is measured in `slices`, not as one box, because it is a curve:
 * its ends hang lower than its middle, so it fits under two nameplates with a gap between them, which a box would not.
 * `seats` are the nameplates and cards around it. The smallest size when nothing fits: part of it under a seat is better
 * than letters too small to read.
 */
export function roomFor(x: number, bottom: number, slices: Slice[], seats: Rect[]): number {
  for (const size of SIZES) {
    const hit = slices.some((p) => {
      const box = { left: x + p.left * size - CLEAR, right: x + p.right * size + CLEAR, top: bottom - p.height * size - CLEAR, bottom };
      return seats.some((r) => r.right > box.left && r.left < box.right && r.bottom > box.top && r.top < box.bottom);
    });
    if (!hit) return size;
  }
  return SIZES[SIZES.length - 1];
}

/** The capitals stand this far above the line they are written on, in the drawing's units. */
const CAPS = 22;
const SLICES = 8;
/** A line's curve: how far below its middle the line runs at `dx` from the middle, for a line `half` wide each way. */
const sagAt = (dx: number, half: number, sag: number) => sag * (2 * (dx / half) ** 2 - 1);

/** Seats glide to a new spot in under half a second (Table.tsx): the room is measured again once they have. */
const GLIDE_MS = 500;

/** The lettering as drawn: its lines, each on its curve, in a drawing `w` by `h`. */
interface Drawing {
  w: number;
  h: number;
  rows: { line: string; half: number; y: number; sag: number }[];
}

/** `lines` drawn with their ends hanging up to `dip` below their middles (0: straight across). */
export function drawingOf(lines: string[], dip: number): Drawing {
  const w = Math.max(...lines.map((l) => l.length)) * LETTER + 30;
  const d = Math.min(dip, w / 22);
  // Each line is as long as its own letters, on the same curve, so a short second line sits centred under the first.
  const rows = lines.map((line, i) => {
    const half = (line.length * LETTER + 16) / 2;
    return { line, half, y: 25 + i * LINE, sag: (d * (half / (w / 2)) ** 2) / 2 };
  });
  // Capitals hang nothing below their line: the drawing ends just under the last one, so it sits close over the pot.
  return { w, h: 25 + LINE * (lines.length - 1) + d / 2 + 3, rows };
}

/** The letters' outline, in slices across the drawing's width, `px` screen pixels to a unit: where no line reaches, there is nothing to clear. */
function slicesOf({ w, h, rows }: Drawing, px: number): Slice[] {
  const slices: Slice[] = [];
  for (let i = 0; i < SLICES; i++) {
    const left = (i / SLICES - 0.5) * w;
    const right = left + w / SLICES;
    const mid = Math.min(Math.abs(left), Math.abs(right));
    const tops = rows.filter((r) => mid <= r.half).map((r) => r.y + sagAt(mid, r.half, r.sag) - CAPS);
    if (tops.length) slices.push({ left: left * px, right: right * px, height: (h - Math.min(...tops)) * px });
  }
  return slices;
}

/** The curves tried. One, and straight: the drawing can still curve a line (the first, gold lettering did, D45). */
const DIPS = [DIP];

interface Shape {
  /**
   * How many lines: as `letteringLines` splits it, or the other way where that leaves bigger letters. A long name all on
   * one line (a wide, short table has the width for it and not the height for two), or a short one on two (a phone's
   * table has the height and not the width).
   */
  lines: 'usual' | 'other';
  dip: number;
  /** The width it is drawn at, in the middle's own units. Null until it has been measured. */
  width: number | null;
}

/**
 * Hidden from screen readers: the top bar's heading and the announcer already say the game. Always centred over the
 * board (John, 2026-12-28: beside the board looked off-centre), at a spot of its own that the pot and board don't move
 * (John, 2026-12-29). Of one line or two it takes the shape that leaves its letters biggest in the room between the
 * seats there.
 */
/** A game with no board in the middle (stud, draw): only the pot stands there, and the lettering stands just over it. */
function boardless(gameId: string): boolean {
  try {
    return getVariant(gameId).family !== 'flop';
  } catch {
    return false;
  }
}

function Lettering({ game, layout, shift, tall, boardOut }: { game: GameStep & { betting?: BettingKind }; layout: string; shift: number; tall: boolean; boardOut: boolean }) {
  const spot = tall ? ' tall' : boardless(game.gameId) && !boardOut ? ' boardless' : '';
  const id = useId();
  const svg = useRef<SVGSVGElement>(null);
  const name = gameHeading(game.gameId, game.betting);
  const [shape, setShape] = useState<Shape>({ lines: 'usual', dip: DIP, width: null });
  const split = letteringLines(name);
  // The other way: a name on two lines goes on one, and a name on one line is split at its middle space, if it has one.
  const other = split.length > 1 ? [name.toUpperCase()] : letteringLines(name, 0);
  const lines = shape.lines === 'other' ? other : split;
  const { w, h, rows } = drawingOf(lines, shape.dip);
  const text = split.join(' ');
  useLayoutEffect(() => {
    const el = svg.current;
    const felt = el?.closest('.felt');
    if (!el || !felt) return;
    const measure = () => {
      const at = el.getBoundingClientRect();
      if (!at.width) return;
      // The middle of the table is drawn scaled when it would cover a seat (Table's boardFit), and the lettering with
      // it: widths are set in the middle's own units, and measured on the screen.
      const scale = parseFloat(getComputedStyle(el.parentElement ?? el).scale) || 1;
      // A shape is drawn at its letters' own width, or the style sheet's limit for this screen when that is less: found
      // by trying the width on, then putting back the one React set.
      const set = el.style.width;
      const fullOf = (width: number) => {
        el.style.width = `${width}px`;
        const drawn = el.getBoundingClientRect().width / scale;
        el.style.width = set;
        return drawn;
      };
      const seats = [...felt.querySelectorAll('.seat:not(.empty) .nameplate, .seat:not(.empty) .hole')].map((s) => s.getBoundingClientRect()).filter((r) => r.width > 0);
      // One long line is for computers, a short name on two for phones.
      const both = other.length !== split.length && other.length > 1 === felt.classList.contains('compact');
      const shapes = [split, ...(both ? [other] : [])].flatMap((l, i) => DIPS.map((dip) => ({ lines: i ? ('other' as const) : ('usual' as const), dip, drawing: drawingOf(l, dip) })));
      let best: (Shape & { letters: number }) | null = null;
      for (const c of shapes) {
        const full = fullOf(c.drawing.w);
        const px = (full * scale) / c.drawing.w;
        const size = roomFor((at.left + at.right) / 2, at.bottom, slicesOf(c.drawing, px), seats);
        // How big its letters come out. A later shape has to be clearly bigger to be taken over an earlier one.
        const letters = px * size;
        if (!best || letters > best.letters * 1.05) best = { lines: c.lines, dip: c.dip, width: full * size, letters };
      }
      const next = best!;
      setShape((was) => (was.lines === next.lines && was.dip === next.dip && was.width === next.width ? was : { lines: next.lines, dip: next.dip, width: next.width }));
    };
    // Now, and again once the seats have glided to where they are going. The same after the table changes size (a window
    // resized, a phone turned), or the middle of it does (side pots, a line coming or going): the lettering stands on the
    // middle's top edge. It takes no room itself, so its own change of size never sets these off again.
    let later: ReturnType<typeof setTimeout> | undefined;
    const settle = () => {
      measure();
      clearTimeout(later);
      later = setTimeout(measure, GLIDE_MS);
    };
    settle();
    const watch = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(settle);
    watch?.observe(felt);
    return () => {
      clearTimeout(later);
      watch?.disconnect();
    };
  }, [text, layout, shift, spot]);
  return (
    <svg ref={svg} className={`felt-game${spot}`} viewBox={`0 0 ${w} ${h}`} style={{ width: shape.width ?? w, '--game-shift': `${shift}px` } as CSSProperties} aria-hidden="true" data-game={text}>
      {rows.map(({ line, half, y, sag }, i) => (
        <g key={i}>
          <path id={`${id}-${i}`} d={`M ${w / 2 - half} ${y + sag} Q ${w / 2} ${y - 3 * sag} ${w / 2 + half} ${y + sag}`} fill="none" />
          <text>
            <textPath href={`#${id}-${i}`} startOffset="50%" textAnchor="middle">
              {line}
            </textPath>
          </text>
        </g>
      ))}
    </svg>
  );
}
