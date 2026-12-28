import { useId, useLayoutEffect, useRef } from 'react';
import type { BettingKind } from '@rsdp/engine/core';
import type { TableView } from '@rsdp/engine/wire';
import { levelGameNow } from '../../tournament/gameClock';
import { useNow, useTournament } from '../../tournament/hooks';
import { gameHeading, type GameStep } from './gameChange';

/*
 * The game being played, lettered on the felt just over the pot and the board, where players are looking (#542). The
 * top bar names the game too, but in a corner of the screen, and players in a mixed game kept forgetting which one was
 * on. It is print on the cloth, in gold capitals on a curve as a card room letters its tables (John's pick, D45): it
 * takes no room in the board's column, so the pot and the board sit where they always have and nothing moves for it,
 * and chips lie over it. It is drawn as big as the room between the seats around it allows (roomFor), so a full table
 * of Omaha hands, whose seats reach furthest in, still shows all of it.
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
export function letteringLines(name: string): string[] {
  const text = name.toUpperCase();
  if (text.length <= LINE_LETTERS) return [text];
  const spaces = [...text.matchAll(/ /g)].map((m) => m.index);
  if (!spaces.length) return [text];
  const at = spaces.reduce((best, i) => (Math.abs(i - text.length / 2) < Math.abs(best - text.length / 2) ? i : best));
  return [text.slice(0, at), text.slice(at + 1)];
}

export function FeltGame({ view }: { view: TableView }) {
  const game = tableGame(view);
  // Seats change width with the cards they hold (a stud hand grows by the street), so the room is measured again then.
  const layout = `${view.hand?.handNumber ?? 0}:${view.hand?.street ?? 0}:${view.hand?.phase ?? ''}:${view.seats.map((seat) => (seat ? 1 : 0)).join('')}`;
  if (game) return <Lettering game={game} layout={layout} />;
  // A tournament table before its first hand: the clock says which game the level plays.
  return view.tournamentId ? <FromClock tournamentId={view.tournamentId} layout={layout} /> : null;
}

function FromClock({ tournamentId, layout }: { tournamentId: string; layout: string }) {
  const { state, skew } = useTournament(tournamentId);
  const now = useNow(500) + skew;
  const game = state ? levelGameNow(state, now) : null;
  return game ? <Lettering game={game} layout={layout} /> : null;
}

/** In the drawing's own units: a letter's advance, a line's height, and how far a line's ends dip below its middle. */
const LETTER = 21;
const LINE = 31;
const DIP = 16;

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
const CAPS = 20;
const SLICES = 8;
/** A line's curve: how far below its middle the line runs at `dx` from the middle, for a line `half` wide each way. */
const sagAt = (dx: number, half: number, sag: number) => sag * (2 * (dx / half) ** 2 - 1);

/** Over the pot at less than this much of its full size, the lettering looks for more room beside the board. */
const BESIDE_UNDER = 0.8;
/** Beside the board there is often room to spare: there it is tried larger than its full size first. */
const BESIDE_SIZES = [1.4, 1.2];

/** Seats glide to a new spot in under half a second (Table.tsx): the room is measured again once they have. */
const GLIDE_MS = 500;

/** Hidden from screen readers: the top bar's heading and the announcer already say the game. */
function Lettering({ game, layout }: { game: GameStep & { betting?: BettingKind }; layout: string }) {
  const id = useId();
  const svg = useRef<SVGSVGElement>(null);
  const lines = letteringLines(gameHeading(game.gameId, game.betting));
  const w = Math.max(...lines.map((l) => l.length)) * LETTER + 30;
  const dip = Math.min(DIP, w / 22);
  const h = LINE * lines.length + dip / 2 + 2;
  const text = lines.join(' ');
  // Each line is as long as its own letters, on the same curve, so a short second line sits centred under the first.
  const rows = lines.map((line, i) => {
    const half = (line.length * LETTER + 16) / 2;
    return { line, half, y: 25 + i * LINE, sag: (dip * (half / (w / 2)) ** 2) / 2 };
  });
  useLayoutEffect(() => {
    const el = svg.current;
    const felt = el?.closest('.felt');
    if (!el || !felt) return;
    const hits = (a: Rect, b: Rect) => a.right > b.left - CLEAR && a.left < b.right + CLEAR && a.bottom > b.top - CLEAR && a.top < b.bottom + CLEAR;
    // The middle of the table is drawn scaled when it would cover a seat (Table's boardFit), and the lettering with it:
    // a width is set in the middle's own units.
    const stackScale = () => parseFloat(getComputedStyle(el.parentElement ?? el).scale) || 1;
    const measure = () => {
      if (!el.getBoundingClientRect().width) return;
      // Its full size here: the style sheet's limit for this screen, or its letters' own width when that is less. Every
      // size below is a share of that, so a shrink is a real one even where the limit, not the letters, sets the width.
      el.classList.remove('beside');
      el.style.width = `${w}px`;
      const full = el.getBoundingClientRect();
      const base = full.width / (stackScale() || 1);
      const seats = [...felt.querySelectorAll('.seat:not(.empty) .nameplate, .seat:not(.empty) .hole')].map((s) => s.getBoundingClientRect()).filter((r) => r.width > 0);
      // The letters' outline, in slices across its width: where no line reaches, there is nothing to clear.
      const px = full.width / w;
      const slices: Slice[] = [];
      for (let i = 0; i < SLICES; i++) {
        const left = (i / SLICES - 0.5) * w;
        const right = left + w / SLICES;
        const mid = Math.min(Math.abs(left), Math.abs(right));
        const tops = rows.filter((r) => mid <= r.half).map((r) => r.y + sagAt(mid, r.half, r.sag) - CAPS);
        if (tops.length) slices.push({ left: left * px, right: right * px, height: (h - Math.min(...tops)) * px });
      }
      let size = roomFor((full.left + full.right) / 2, full.bottom, slices, seats);
      // A wide, short table has little cloth between the far seats and the pot, and a great deal beside the board: when
      // the lettering would be small over the pot, it goes to the left of the board, if it can be bigger there.
      if (size < BESIDE_UNDER && !felt.classList.contains('compact')) {
        el.classList.add('beside');
        const around = [...seats, ...[...(el.parentElement?.querySelectorAll(':scope > .board-row, :scope > .pots') ?? [])].map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0)];
        const beside = [...BESIDE_SIZES, ...SIZES].find((sz) => {
          el.style.width = `${base * sz}px`;
          const box = el.getBoundingClientRect();
          return !around.some((r) => hits(box, r));
        });
        if (beside && beside > size) size = beside;
        else el.classList.remove('beside');
      }
      // Set here, not through React: the drawing's own width never changes, so a render leaves this alone.
      el.style.width = `${base * size}px`;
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
    if (el.parentElement) watch?.observe(el.parentElement);
    return () => {
      clearTimeout(later);
      watch?.disconnect();
    };
  }, [text, layout]);
  return (
    <svg ref={svg} className="felt-game" viewBox={`0 0 ${w} ${h}`} style={{ width: w }} aria-hidden="true" data-game={text}>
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
