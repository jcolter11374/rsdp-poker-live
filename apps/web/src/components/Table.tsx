import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react';
import { getVariant } from '@rsdp/engine/variants';
import { DEAL_STEP_MS, type SeatView, type TableView } from '@rsdp/engine/wire';
import { betUnit, clock, type Fmt } from '../format';
import { earlyHand, handKind, handStrength } from '../strength';
import { PlayingCard } from './PlayingCard';
import { besideBet, clearOfRows, clearSideBands, fitHand, fitMiddle, fromVars, handRoom, handSpan, inFront, keepPlaced, lerp, placeHand, placePlayers, placeRow, placeSeats, playerFractions, px, seatFractions, seatsFine, stadiumPoint, type Box, type Extent, type HandFit, type Point, type Reach, type RowPlace } from './geometry';
import { BoardExtras, FeltExtras, SeatExtras } from './table/slots';
import { ChoiceLine, PickTag } from './table/Choice';
import { reportError } from '../reportError';
import { dealtShapes, rowHand, splitsPot } from '../handSizes';
import { FOUR_CARD_GAMES, LONG_HAND_GAMES, dealableGames, layoutOf } from '../tableGames';
import { baseChip, CHIP_SET, ChipStacks, DOLLAR_CHIPS } from './table/Chips';
import { feltStyle, usePrefs } from '../prefs';
import { CountUp, FeltEmblem, useLanded } from './table/Feel';
import { FeltGame } from './table/FeltGame';
import { botOwnerLabel, botPlateLabel } from './table/BotLevels';
import { heldCards, sharedWithFirstRun } from '../runout';

/** What a player who showed down made, when every card of theirs is face up to us. */
const shownHand = (gameId: string, seat: SeatView, board: string[]) =>
  seat.cards.length && seat.cards.every((c) => c.card !== '??') ? handStrength(gameId, seat.cards.map((c) => c.card), board) : null;

/** Re-renders on an interval while something on screen is counting down. */
/** A game with a board in the middle. One the page doesn't know counts: room kept is better than seats moving. */
function isFlopGame(gameId: string): boolean {
  try {
    return getVariant(gameId).family === 'flop';
  } catch {
    return true;
  }
}

/**
 * How many rows of board cards the middle of a phone's table keeps room for. It goes by the games the table deals, not
 * the hand on it (#449): any flop game among them keeps one row all the time, a stud or draw table none. A flop hand
 * with more boards (run it twice, a bomb pot) gets its rows.
 */
export function boardRowsFor(dealt: readonly string[], hand?: { family: string; boards: readonly (readonly unknown[])[] } | null): number {
  if (hand?.family === 'flop') return Math.max(1, hand.boards.length * (hand.boards[0]?.length ?? 1));
  return !dealt.length || dealt.some(isFlopGame) ? 1 : 0;
}

export function useNow(active: boolean, ms = 200) {
  const [now, setNow] = useState(Date.now());
  // Catch up before painting when it starts again, so a countdown doesn't open on a stale time.
  useLayoutEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [active, ms]);
  return now;
}

/**
 * The acting seat's clock: a line that drains to empty at the deadline. Keyed on the turn, so where it
 * starts and how long it runs are fixed when it appears; changing them on every tick would make it jump.
 */
/**
 * A tournament table paused after the site had been away (#493): the countdown to play resuming, in the spot that
 * says "Paused". It has its own clock, since the table's stands still while paused.
 */
function ResumingIn({ at, skew }: { at: number; skew: number }) {
  const now = useNow(true, 250) + skew;
  const left = Math.max(0, Math.ceil((at - now) / 1000));
  return (
    <div className="next-hand resuming" role="timer" aria-label="Paused. Play resumes soon">
      Resuming in {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}
    </div>
  );
}

function TurnLine({ turn, paused, serverNow, skew, bank, low }: { turn: { startedAt: number; deadline: number }; paused: boolean; serverNow: number; skew: number; bank: boolean; low: boolean }) {
  // Read the clock here rather than taking the table's \`now\`, which stands still while nothing ticks (a pause, a fresh turn).
  const [start] = useState(() => {
    const now = paused ? serverNow : Date.now() + skew;
    // A hand's first turn starts once the opening deal has been drawn (#527): the line waits, full, until then.
    const wait = Math.max(0, turn.startedAt - now);
    const ms = Math.max(0, turn.deadline - now - wait);
    return { fraction: Math.min(1, ms / (turn.deadline - turn.startedAt)), ms, wait };
  });
  return (
    <div className={`timer ${bank ? 'bank' : ''}`}>
      <div
        className={`timer-fill ${low ? 'low' : ''}`}
        style={{ '--from': start.fraction, animationDuration: `${start.ms}ms`, animationDelay: `${start.wait}ms`, animationPlayState: paused ? 'paused' : 'running' } as CSSProperties}
      />
    </div>
  );
}

/**
 * The room the felt has in its column: the column's width, and the felt's height plus its top and bottom margins.
 * The felt stretches to fill the column, so this stays the same whatever its margins are.
 */
function useRoom(ref: RefObject<HTMLElement>, on: boolean) {
  const [room, setRoom] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    const parent = el?.parentElement;
    if (!on || !el || !parent) return;
    const measure = () => {
      const css = getComputedStyle(el);
      const w = parent.clientWidth;
      // The exact height, not offsetHeight: that one is rounded while the margins (which grow with the table) are not, so
      // the sum moved by a pixel each time the scale changed, which changed the scale back: the table twitched (#350).
      const h = Math.round(el.getBoundingClientRect().height + parseFloat(css.marginTop) + parseFloat(css.marginBottom));
      setRoom((r) => (r.w === w && r.h === h ? r : { w, h }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    ro.observe(parent);
    return () => ro.disconnect();
  }, [ref, on]);
  return room;
}

/** The element's size, kept up to date as it changes. */
function useSize(ref: RefObject<HTMLElement>) {
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return size;
}

/**
 * Your own hand's size on a phone as styles.css draws it, standing up and on its side, for two or
 * three cards, four, and five to seven: the card's width, and how much each card covers the one
 * before it, net of the 2px gap between them. Keep in step with those rules.
 */
const PHONE_HAND = {
  upright: { few: { cw: 60, overlap: 8 }, four: { cw: 60, overlap: 22 }, more: { cw: 38, overlap: 13 } },
  sideways: { few: { cw: 40, overlap: 8 }, four: { cw: 40, overlap: 22 }, more: { cw: 34, overlap: 13 } },
};

/**
 * Other players' cards on a phone as styles.css draws them, standing up and on its side: the card's width
 * and height, and the step from one card's left edge to the next (the card and the 2px gap, less the
 * overlap) for two or three cards, four, and five to seven. Keep in step with those rules.
 */
const PHONE_ROW = {
  upright: { cw: 30, height: 42, steps: [32, 22, 19], minCw: 24 },
  sideways: { cw: 24, height: 34, steps: [26, 16, 13], minCw: 20 },
};
type RowSize = (typeof PHONE_ROW)['upright'];

/**
 * A phone nameplate as the layout counts it: its measured width, and the height of a plain one (name and stack)
 * around its middle. A plate grows taller, evenly up and down, while it shows a line such as "Call 0.50"; counting
 * that would move cards about each time someone acts, so it isn't.
 */
const PLATE_HALF_HEIGHT = 25;
/**
 * How much taller a phone nameplate is while it shows a betting line under its stack ("Call 0.50"): 5.5px, half of it up
 * and half down, rounded up. The result adds no line on a phone: a shown hand's name goes on a tab over the nameplate (#455).
 */
const LINE_GROWTH = 6;
/** Other players' cards on a phone don't follow a nameplate's width by this many pixels or fewer (see useRowSpots). */
const JIGGLE = 2;
/**
 * Nor does your own hand, by this many: it moves when someone in the next seats acts and their nameplate widens, and a
 * move this small, which still leaves it clear of their nameplates and cards, is left out.
 */
const HAND_JIGGLE = 4;
const plateBox = (r: Box, from: Box = r): Box => {
  const middle = (r.top + r.bottom) / 2;
  return { left: from.left, right: from.right, top: middle - PLATE_HALF_HEIGHT, bottom: middle + PLATE_HALF_HEIGHT };
};

/**
 * Phone nameplates held at the widest each has been since `key` last changed (a new hand, a new window width, or someone
 * sitting down or leaving). A nameplate gets wider and narrower during a hand as lines such as "Call 0.50" come and go;
 * cards placed beside it would otherwise follow it back and forth. A nameplate is centred on its seat, so it's the
 * half-width that's held, around wherever the seat is now. Returns a function from a seat and its measured nameplate to
 * the box to count.
 */
function useHeldPlates(key: string): (seat: number, box: Box) => Box {
  const held = useRef({ key, halves: new Map<number, number>() });
  return (seat, box) => {
    if (held.current.key !== key) held.current = { key, halves: new Map() };
    const middle = (box.left + box.right) / 2;
    const half = Math.max(held.current.halves.get(seat) ?? 0, (box.right - box.left) / 2);
    held.current.halves.set(seat, half);
    return { ...box, left: middle - half, right: middle + half };
  };
}

/** A seat on a phone as the layout counts it: its nameplate (plain, and held at its widest: useHeldPlates) and its cards. */
interface PhoneSeat {
  seat: number;
  me: boolean;
  plate: Box;
  /** Cards on the table there, not counting a folded hand. */
  cards: number;
  /** A folded hand on its way to the middle. */
  mucked: boolean;
}

function phoneSeats(el: HTMLElement, hold: (seat: number, box: Box) => Box): PhoneSeat[] {
  const zoom = feltZoom(el);
  return [...el.querySelectorAll<HTMLElement>('.seat[data-seat]')].map((s) => ({
    seat: Number(s.dataset.seat),
    me: s.classList.contains('me'),
    // Where the seat is headed while it glides to a new spot (someone sat down or left, or a tournament table spreads its
    // players again after a knockout). Measured on the way, a seat still coming in leaves room that won't be there, and
    // the cards beside it would move into that room and back as it arrived.
    plate: hold(Number(s.dataset.seat), plateBox(headedFor(s, zoom)(s.querySelector<HTMLElement>('.nameplate')!.getBoundingClientRect()))),
    cards: s.querySelectorAll('.hole:not(.mucked) .playing-card').length,
    mucked: !!s.querySelector('.hole.mucked .playing-card'),
  }));
}

/** How much further than placeRow's 4px another player's cards may reach into the empty bottom of a nameplate they're drawn over. */
const PADDING_UNDER_STACK = 6;

/** Another player's row of cards on a phone as placeRows sets it out: its place (null when centred as usual), its usual step, and the box it takes. */
interface RowPlan {
  place: RowPlace | null;
  step: number;
  box: Box;
}

/**
 * On a phone, another player's row of cards is wider than their nameplate, so at a crowded table it
 * could cover the next player's nameplate or cards (#318). This moves each row aside into the room it
 * has, and bunches it up only when there isn't enough (placeRow). A row depends only on the nameplates
 * and your own cards (`mine`, when they're on the table), never on another row: two rows level with each
 * other each keep to their side of the line halfway between their nameplates. Your own hand is placed
 * beside these rows as they'd be without it (useHandFit), then the rows are set out round it (useRowSpots).
 */
function placeRows(seats: readonly PhoneSeat[], size: RowSize, mine?: Box): Map<number, RowPlan> {
  const edges = { left: 0, right: document.documentElement.clientWidth };
  // The row's bottom edge sits 3px down the nameplate (styles.css: bottom: calc(100% - 3px)), counted from a plain plate's top.
  const band = (plate: Box) => ({ top: plate.top + 3 - size.height, bottom: plate.top + 3 });
  const rows = seats.filter((s) => !s.me && s.cards > 0);
  const plans = new Map<number, RowPlan>();
  for (const r of rows) {
    const at = band(r.plate);
    // A seat drawn later covers an earlier one, and yours covers them all. So these cards may reach a little further into
    // the bottom of an earlier seat's nameplate above them (10px in all), and keep their size instead of bunching up: a
    // plain nameplate has nothing written there (its stack ends 12px above its bottom). While that nameplate also shows a
    // line under the stack ("Call 0.50"), the cards can cover the bottom of that line. The other way round,
    // a nameplate drawn over the cards would hide their rank and suit, so there the usual 4px holds. Both count plain
    // nameplates: while both show a line, one drawn over the cards can come a few pixels further down over them (#380 is
    // about the room between those seats). Counting the lines instead moved rows aside and back as lines came and went.
    const blocks: Box[] = seats
      .filter((s) => s !== r)
      .map((s) => (s.me || s.seat > r.seat ? s.plate : { ...s.plate, bottom: s.plate.bottom - PADDING_UNDER_STACK }));
    if (mine) blocks.push(mine);
    for (const o of rows) {
      const ob = band(o.plate);
      if (o === r || !(ob.bottom > at.top && ob.top < at.bottom)) continue;
      // Halfway between the two nameplates (between their middles, if they overlap).
      const [a, b] = r.plate.left <= o.plate.left ? [r.plate, o.plate] : [o.plate, r.plate];
      const x = a.right <= b.left ? (a.right + b.left) / 2 : (a.left + a.right + b.left + b.right) / 4;
      blocks.push({ left: x, right: x, top: at.top, bottom: at.bottom });
    }
    const step = size.steps[r.cards <= 3 ? 0 : r.cards === 4 ? 1 : 2];
    // Bunched up, half of each card still shows: its rank and suit, for when it's turned up.
    const place = placeRow(r.plate, at, blocks, edges, { cards: r.cards, cw: size.cw, step }, { minCw: size.minCw });
    const f = place ?? { shift: 0, cw: size.cw, step };
    const from = (r.plate.left + r.plate.right) / 2 - (f.cw + (r.cards - 1) * f.step) / 2 + f.shift;
    plans.set(r.seat, { place, step, box: { left: from, right: from + f.cw + (r.cards - 1) * f.step, ...at } });
  }
  return plans;
}

/**
 * How far each other player's row of cards on a phone has reached either side of the middle of their nameplate since `key`
 * last changed (as for useHeldPlates). Your own cards make room for those rows (useHandFit), and shouldn't move back each time
 * someone folds. Returns a function from the rows set out now to the rows to count: the reach held, around each nameplate's
 * middle now, from the top to the bottom of the row's place now (or, for a folded hand, where its row was last).
 */
function useHeldRows(key: string): (seats: readonly PhoneSeat[], plans: Map<number, RowPlan>) => { box: Box; from: number }[] {
  const held = useRef({ key, reach: new Map<number, { l: number; r: number; top: number; bottom: number }>() });
  return (seats, plans) => {
    if (held.current.key !== key) held.current = { key, reach: new Map() };
    const out: { box: Box; from: number }[] = [];
    for (const s of seats) {
      const middle = (s.plate.left + s.plate.right) / 2;
      const was = held.current.reach.get(s.seat);
      const box = plans.get(s.seat)?.box;
      if (!box && !was) continue;
      const now = box ? { l: box.left - middle, r: box.right - middle, top: box.top - s.plate.top, bottom: box.bottom - s.plate.top } : was!;
      const reach = was ? { ...now, l: Math.min(was.l, now.l), r: Math.max(was.r, now.r) } : now;
      held.current.reach.set(s.seat, reach);
      out.push({ box: { left: middle + reach.l, right: middle + reach.r, top: s.plate.top + reach.top, bottom: s.plate.top + reach.bottom }, from: middle });
    }
    return out;
  };
}

/** Your own hand on a phone: a smaller size when it has to fit (`cw`, `overlap`), and how far it moves aside (`shift`). */
interface MyHandFit extends HandFit {
  shift: number;
}

/**
 * On a phone, your hand can be wider than the gap between the players either side of you, and then
 * covers their nameplates (#304). Measured after each render, this moves your cards aside into the
 * room there is (standing up), and when there still isn't enough, bunches them up and makes them
 * smaller. Where there's room to spare, they also make room for the rows of cards beside them, which
 * are wider than their nameplates (#318). Null when they fit as they are. Desktop seats tuck the cards
 * into the nameplate, so they're left alone.
 */
function useHandFit(felt: RefObject<HTMLElement>, compact: boolean, plateKey: string): MyHandFit | null {
  const [fit, setFit] = useState<MyHandFit | null>(null);
  const hold = useHeldPlates(plateKey);
  // Seats glide to new places when someone sits down or leaves; measure again once they've arrived, and from then on hold
  // the rows where they are now, not where they were on the way.
  const [glides, setGlides] = useState(0);
  const holdRows = useHeldRows(`${plateKey}|${glides}`);
  useEffect(() => {
    const el = felt.current;
    if (!el || !compact) return;
    const arrived = (e: TransitionEvent) =>
      (e.target as HTMLElement).classList?.contains('seat') && (e.propertyName === 'left' || e.propertyName === 'top') && setGlides((g) => g + 1);
    el.addEventListener('transitionend', arrived);
    return () => el.removeEventListener('transitionend', arrived);
  }, [felt, compact]);
  useLayoutEffect(() => {
    const el = felt.current;
    const me = el?.querySelector<HTMLElement>('.seat.me');
    const plate = me?.querySelector<HTMLElement>('.nameplate');
    const cards = me?.querySelectorAll('.hole:not(.mucked) .playing-card').length ?? 0;
    let next: MyHandFit | null = null;
    let natural: HandFit | undefined;
    if (el && compact && plate && cards >= 2) {
      const sideways = window.matchMedia('(max-height: 500px)').matches;
      natural = PHONE_HAND[sideways ? 'sideways' : 'upright'][cards <= 3 ? 'few' : cards === 4 ? 'four' : 'more'];
      const seats = phoneSeats(el, hold);
      const others = seats.filter((s) => !s.me).map((s) => s.plate);
      if (sideways) {
        // On its side the cards hang off the seat's left edge, which can be wider than its nameplate.
        const to = headedFor(me!, feltZoom(el));
        const size = cards >= 4 ? fitHand(cards, handRoom(plateBox(to(plate.getBoundingClientRect()), to(me!.getBoundingClientRect())), others, natural.cw * 1.4), natural) : null;
        next = size && { ...size, shift: 0 };
      } else {
        const mine = seats.find((s) => s.me)!.plate;
        const span = handSpan(mine, others, natural.cw * 1.4, { left: 0, right: document.documentElement.clientWidth });
        const size = fitHand(cards, span.right - span.left, natural);
        const f = size ?? natural;
        const w = f.cw + (cards - 1) * (f.cw - f.overlap);
        const cx = (mine.left + mine.right) / 2;
        // Centred over your nameplate, then moved into the room, and further when it can, so the rows beside it keep their
        // usual look as they'd be set out without your cards. A hand that still can't fit sits in the middle of the room.
        const rows = holdRows(seats, placeRows(seats, PHONE_ROW.upright));
        const from = placeHand(cx, w, span, clearOfRows(mine, rows, natural.cw * 1.4, span, LINE_GROWTH / 2));
        const shift = Math.round(from - (cx - w / 2));
        next = size || shift ? { ...f, shift } : null;
      }
    }
    // A nameplate gets a little wider or narrower as its stack or the line under it changes. Following that by a few pixels
    // would only make the cards jiggle, so a move that small is left out (HAND_JIGGLE).
    // (No fit and the usual size moved aside a little count as the same size.)
    const sized = (f: MyHandFit | null) => (!f || (f.cw === natural?.cw && f.overlap === natural.overlap) ? '' : `${f.cw}/${f.overlap}`);
    if (sized(next) !== sized(fit) || Math.abs((next?.shift ?? 0) - (fit?.shift ?? 0)) > HAND_JIGGLE) setFit(next);
  });
  return fit;
}

/** Where another player's cards go on a phone: moved aside by `shift` pixels, and bunched up when `margin` is set. */
interface RowSpot {
  shift: number;
  /** Each card's margin after the first, in pixels, when the row is bunched up (net of the 2px gap). */
  margin?: number;
  /** The card's width, when bunched up. */
  cw?: number;
}

/**
 * Other players' rows of cards on a phone, set out round your own (placeRows), measured after each
 * render. Seats gliding to new places are measured again when they arrive, through useHandFit's re-render.
 */
function useRowSpots(felt: RefObject<HTMLElement>, compact: boolean, plateKey: string): Record<number, RowSpot> {
  const [spots, setSpots] = useState<Record<number, RowSpot>>({});
  const hold = useHeldPlates(plateKey);
  useLayoutEffect(() => {
    const el = felt.current;
    const next: Record<number, RowSpot> = {};
    // Seats with a row of cards on the table now.
    const live = new Set<number>();
    if (el && compact) {
      const sideways = window.matchMedia('(max-height: 500px)').matches;
      const size = PHONE_ROW[sideways ? 'sideways' : 'upright'];
      const seats = phoneSeats(el, hold);
      // Your cards. Standing up, they hang from your nameplate's top, so a line on it lifts them, and taking it away drops
      // them again: they count from as high as a line lifts them over a plain nameplate, or higher if they are now, down to
      // where a plain nameplate puts them, so the rows round them don't move each time you act.
      // Where your seat is headed, as for the others (phoneSeats).
      const meSeat = el.querySelector<HTMLElement>('.seat.me');
      const to = meSeat ? headedFor(meSeat, feltZoom(el)) : (b: Box) => b;
      const holeBox = meSeat?.querySelector<HTMLElement>('.hole')?.getBoundingClientRect();
      const hole = holeBox?.width ? to(holeBox) : undefined;
      const plateEl = meSeat?.querySelector<HTMLElement>('.nameplate');
      const myPlate = plateEl ? to(plateEl.getBoundingClientRect()) : undefined;
      const lift = myPlate && !sideways ? plateBox(myPlate).top - myPlate.top : 0;
      const mine = hole
        ? { left: hole.left, right: hole.right, top: Math.min(hole.top, hole.top + lift - (sideways ? 0 : LINE_GROWTH / 2)), bottom: Math.max(hole.bottom, hole.bottom + lift) }
        : undefined;
      for (const [seat, { place, step }] of placeRows(seats, size, mine)) {
        live.add(seat);
        if (place) next[seat] = { shift: place.shift, ...(place.step < step || place.cw < size.cw ? { margin: place.step - place.cw - 2, cw: place.cw } : {}) };
      }
      // A folded hand slides to the middle from where it was, as it was, instead of jumping back over its nameplate first.
      for (const s of seats) {
        if (!s.mucked || !spots[s.seat]) continue;
        live.add(s.seat);
        next[s.seat] = spots[s.seat];
      }
    }
    // As for your own hand, a row that would move by only a pixel or two stays where it is (no spot is a shift of 0).
    const centred: RowSpot = { shift: 0 };
    const near = (a: RowSpot, b: RowSpot) => a.margin === b.margin && a.cw === b.cw && Math.abs(a.shift - b.shift) <= JIGGLE;
    const kept: Record<number, RowSpot> = {};
    for (const k of new Set([...Object.keys(next), ...Object.keys(spots)].map(Number))) {
      const was = spots[k];
      const now = next[k];
      const keep = live.has(k) && near(was ?? centred, now ?? centred);
      const v = keep ? was : now;
      if (v) kept[k] = v;
    }
    const same = Object.keys(kept).length === Object.keys(spots).length && Object.entries(kept).every(([k, v]) => spots[+k] === v);
    if (!same) setSpots(kept);
  });
  return spots;
}

/**
 * How far a seat's nameplate and cards reach from its centre, and half the nameplate's width. With `still`, cards on their
 * way to or back from the muck (they slide off towards the middle and back in when the next hand is dealt) are left out.
 */
function seatReach(seatEl: HTMLElement, still = false): Reach {
  const box = seatEl.getBoundingClientRect();
  const cx = box.left + box.width / 2;
  const cy = box.top + box.height / 2;
  const pod = box.width / 2;
  let { left, right, top, bottom } = box;
  const hole = seatEl.querySelector<HTMLElement>('.hole:not(.mucked)');
  if (hole && hole.childElementCount && !(still && getComputedStyle(hole).transform !== 'none')) {
    const r = hole.getBoundingClientRect();
    left = Math.min(left, r.left);
    right = Math.max(right, r.right);
    top = Math.min(top, r.top);
    bottom = Math.max(bottom, r.bottom);
  }
  return { l: cx - left, r: right - cx, u: cy - top, d: bottom - cy, pod };
}

/**
 * How far each seat's nameplate and cards reach from its centre, measured after
 * each render, so bets can sit just clear of them. `moving` is set while a new
 * reach is on its way: the render it makes comes before the paint and can move
 * the middle of the table (a nameplate gets a line for its hand at a showdown),
 * so the middle isn't measured until then (#474).
 */
function useSeatReach(felt: RefObject<HTMLElement>) {
  const [reach, setReach] = useState<Record<number, Reach>>({});
  const moving = useRef(false);
  useLayoutEffect(() => {
    moving.current = false;
    const el = felt.current;
    if (!el) return;
    const next: Record<number, Reach> = {};
    let changed = false;
    el.querySelectorAll<HTMLElement>('.seat[data-seat]').forEach((seatEl) => {
      const seat = Number(seatEl.dataset.seat);
      const now = seatReach(seatEl);
      const pod = now.pod!;
      const was = reach[seat];
      if (!was || Math.abs(was.pod! - pod) > 4 || Math.abs(was.l - now.l) + Math.abs(was.r - now.r) + Math.abs(was.u - now.u) + Math.abs(was.d - now.d) > 4) changed = true;
      next[seat] = now;
    });
    if (changed || Object.keys(next).length !== Object.keys(reach).length) {
      moving.current = true;
      setReach(next);
    }
  });
  return { reach, moving };
}

/** Whether a card is where it will stay: not being dealt, carried down or turned over. A winning card's short lift counts. */
const settled = (card: Element) => !card.getAnimations?.().some((a) => a instanceof CSSAnimation && a.playState === 'running');

/** A `translate` value ('0px -6px', '0px', 'none') as x and y in px. */
function translateOf(v: string): Point {
  const [x, y] = v === 'none' ? [] : v.trim().split(/\s+/).map(parseFloat);
  return { x: x || 0, y: y || 0 };
}

/** A card's `translate` now, and where a running transition of it (a winning card's lift) will leave it. */
function translates(card: HTMLElement): { now: Point; end: Point } {
  const now = translateOf(getComputedStyle(card).translate);
  const lift =
    typeof CSSTransition === 'undefined'
      ? undefined
      : card.getAnimations?.().find((a): a is CSSTransition => a instanceof CSSTransition && a.transitionProperty === 'translate' && a.playState === 'running');
  const frames = lift?.effect && 'getKeyframes' in lift.effect ? (lift.effect as KeyframeEffect).getKeyframes() : [];
  const end = frames[frames.length - 1]?.translate;
  return { now, end: typeof end === 'string' ? translateOf(end) : now };
}

/**
 * Where a card will rest, not where it is on the way (#474). The middle's fit is measured as a hand's result appears,
 * and the layout then chosen for the winners' lines is kept while they show, so what's still moving at that moment
 * must count where it ends up:
 * - a winning card's lift (a `translate` transition) starts in the same render as the result: measured as it is, the
 *   first reading would see it still at rest;
 * - the cards turned over at the showdown are new elements, turning over (a CSS animation) for up to a second, and a
 *   winning one is lifted from the start: they're placed at their own spot in the row, moved by that lift.
 */
function restingBox(card: HTMLElement): Box | null {
  const { now, end } = translates(card);
  if (settled(card)) {
    const r = card.getBoundingClientRect();
    // In screen pixels: what holds the card may be drawn scaled (the seat, the felt).
    const k = card.offsetHeight ? r.height / card.offsetHeight : 1;
    const dx = (end.x - now.x) * k;
    const dy = (end.y - now.y) * k;
    return { left: r.left + dx, right: r.right + dx, top: r.top + dy, bottom: r.bottom + dy };
  }
  // Its spot in what holds it (offsets leave out its own transform, where the animation has it now).
  const holder = card.offsetParent;
  if (!(holder instanceof HTMLElement) || !holder.offsetWidth || !holder.offsetHeight) return null;
  const h = holder.getBoundingClientRect();
  const kx = h.width / holder.offsetWidth;
  const ky = h.height / holder.offsetHeight;
  const left = h.left + (holder.clientLeft + card.offsetLeft + end.x) * kx;
  const top = h.top + (holder.clientTop + card.offsetTop + end.y) * ky;
  return { left, top, right: left + card.offsetWidth * kx, bottom: top + card.offsetHeight * ky };
}

/**
 * Where an element will be once it has grown in (a winner's line pops in from 40% and overshoots a little): its box,
 * less a scale and a move in its own `transform` about its centre. `zoom` is how much what holds it is drawn scaled.
 */
function grownIn(el: Element, zoom: number): Box {
  const r = el.getBoundingClientRect();
  const style = getComputedStyle(el);
  const m = !style.transform || style.transform === 'none' || typeof DOMMatrixReadOnly === 'undefined' ? null : new DOMMatrixReadOnly(style.transform);
  if (!m || !m.is2D || m.b || m.c || m.a <= 0 || m.d <= 0 || style.scale !== 'none' || style.translate !== 'none') return r;
  const x = (r.left + r.right) / 2 - m.e * zoom;
  const y = (r.top + r.bottom) / 2 - m.f * zoom;
  const w = r.width / m.a / 2;
  const h = r.height / m.d / 2;
  return { left: x - w, right: x + w, top: y - h, bottom: y + h };
}

/**
 * The scale the middle of the table (`stack`, drawn scaled about its centre) needs so it covers no player's nameplate or
 * cards (#417), and whether several winners' lines should be stacked rather than side by side. Side by side keeps the
 * middle short (a wide, short window), but a side seat's long row of cards (stud's seven, five- and six-card Omaha) can
 * reach in that far: then, if stacked lines need less shrinking, they're stacked (#474). Both are measured, whichever is
 * drawn now. `keep` measures only the layout already chosen for these lines, so they don't jump from one to the other.
 */
function boardFitOf(felt: HTMLElement, stack: HTMLElement, keep: boolean | null = null): { fit: number; stacked: boolean } {
  const several = [...stack.children].find((c): c is HTMLElement => c.classList.contains('several'));
  if (!several) return { fit: boardScale(felt, stack), stacked: false };
  const drawn = several.classList.contains('stacked');
  const fitAs = (stacked: boolean) => {
    several.classList.toggle('stacked', stacked);
    return boardScale(felt, stack);
  };
  try {
    if (keep !== null) return { fit: fitAs(keep), stacked: keep };
    const side = fitAs(false);
    if (side < 1) {
      const stacked = fitAs(true);
      if (stacked > side) return { fit: stacked, stacked: true };
    }
    return { fit: side, stacked: false };
  } finally {
    several.classList.toggle('stacked', drawn);
  }
}

/** The scale the middle needs as it is laid out now: see fitMiddle. */
function boardScale(felt: HTMLElement, stack: HTMLElement): number {
  const now = parseFloat(getComputedStyle(stack).scale) || 1;
  const s = stack.getBoundingClientRect();
  const centre = { x: s.left + s.width / 2, y: s.top + s.height / 2 };
  const full = (b: Box) => ({ left: centre.x + (b.left - centre.x) / now, right: centre.x + (b.right - centre.x) / now, top: centre.y + (b.top - centre.y) / now, bottom: centre.y + (b.bottom - centre.y) / now });
  // What it holds, as it would be at full size: each row, with its cards where they are (a winning card lifted), and each
  // winner's line.
  const items: (Box & { line: boolean })[] = [];
  for (const child of stack.children) {
    for (const part of child.classList.contains('results') ? [...child.children] : [child]) {
      // The game's lettering is print on the cloth (FeltGame): seats lie over it, so the middle never shrinks to clear it.
      if (part.classList.contains('unseen') || part.classList.contains('felt-game')) continue;
      let b = grownIn(part, now);
      if (!b.right && !b.bottom) continue;
      for (const card of part.querySelectorAll<HTMLElement>('.playing-card')) {
        const r = restingBox(card);
        if (!r) continue;
        b = { left: Math.min(b.left, r.left), right: Math.max(b.right, r.right), top: Math.min(b.top, r.top), bottom: Math.max(b.bottom, r.bottom) };
      }
      items.push({ ...full(b), line: !part.matches('.board-row, .pots') });
    }
  }
  if (!items.length) return 1;
  // Seats and the button glide to a new spot (when the table is first measured, on opening or reloading it, or when the
  // seats are spaced again), and a hand's fit is only ever made smaller. So each is measured where it is headed, not where
  // it is on the way: halfway in from the first guess at the table's size, they'd make the middle shrink for the hand (#462).
  const zoom = feltZoom(felt);
  const seats: Box[] = [];
  felt.querySelectorAll<HTMLElement>('.seat[data-seat]:not(.empty)').forEach((seat) => {
    const to = headedFor(seat, zoom);
    const plate = seat.querySelector('.nameplate');
    if (plate) seats.push(to(plate.getBoundingClientRect()));
    // The cards' own spots, and where they are once dealt or turned over (a winning card lifted). Cards on their way to
    // or from the muck are left out, as for the seats' reach.
    const hole = seat.querySelector<HTMLElement>('.hole:not(.mucked)');
    if (hole?.childElementCount && getComputedStyle(hole).transform === 'none') {
      seats.push(to(hole.getBoundingClientRect()));
      for (const card of hole.querySelectorAll<HTMLElement>('.playing-card')) {
        const r = restingBox(card);
        if (r) seats.push(to(r));
      }
    }
  });
  const dealer = felt.querySelector<HTMLElement>('.dealer');
  return fitMiddle(items, seats, dealer ? headedFor(dealer, zoom)(dealer.getBoundingClientRect()) : null, centre);
}

/** How much bigger the felt is drawn than its own size (1 unless the page is zoomed by a transform). */
function feltZoom(felt: HTMLElement): number {
  return felt.offsetWidth ? felt.getBoundingClientRect().width / felt.offsetWidth : 1;
}

/** Moves a box inside a seat (or the button) by what that seat has left to glide: its spot is set in its style, and while
 * its left and top are moving there, the drawn ones lag behind. */
function headedFor(el: HTMLElement, zoom: number): (b: Box) => Box {
  const now = getComputedStyle(el);
  const gap = (to: string, at: string) => {
    const d = (parseFloat(to) - parseFloat(at)) * zoom;
    return Number.isFinite(d) ? d : 0;
  };
  const x = gap(el.style.left, now.left);
  const y = gap(el.style.top, now.top);
  return (b) => ({ left: b.left + x, right: b.right + x, top: b.top + y, bottom: b.bottom + y });
}

/** The smallest box holding both. */
const grow = <T extends Extent>(a: T | undefined, b: T): T => {
  if (!a) return { ...b };
  const out: Record<string, number> = { ...(a as unknown as Record<string, number>) };
  for (const [side, v] of Object.entries(b)) if (typeof v === 'number') out[side] = typeof out[side] === 'number' ? Math.max(out[side], v) : v;
  return out as unknown as T;
};

/** The boxes seats are spaced by on a computer: yours, the biggest of everyone else's, and the biggest empty seat's. */
interface SeatBoxes {
  key: string;
  me?: Reach;
  others?: Reach;
  empty?: Extent;
}

/**
 * The lines a nameplate can gain during a hand: the last action, and one status line. That's the clock's last seconds or
 * the time bank, or once the hand is over the hand a player shows, which can widen the nameplate. The widest hand's name
 * stands for all of them (#427): of every name a hand can have, this one is the widest in the table's font (measured).
 * A game that splits the pot names both halves.
 */
const linesGained = (hiLo: boolean): readonly [string, string][] => [
  ['last-action a-call', 'Call'],
  ['status', hiLo ? 'Full House, Queens full of Sevens · Eight-Seven low' : 'Full House, Queens full of Sevens'],
];

/**
 * How far each player's seat will reach once the cards are out (#363), before they are: a copy of the seat is given the
 * game's cards at the sizes a hand reaches, with and without the lines a nameplate gains mid-hand, measured, and taken
 * away again before anything is drawn. Spacing the seats by these from the start means they don't move when the cards
 * are dealt, a line appears or a stud hand grows. It runs only when the game's shape, the seat size or the seating
 * changes: a full stud table makes about 60 copies, a few milliseconds.
 */
function dealtReach(felt: HTMLElement, seats: readonly HTMLElement[], sizes: readonly number[], hiLo: boolean): Map<HTMLElement, Reach> {
  const gained = linesGained(hiLo);
  // Up to four cards tuck into the nameplate, each size a little differently. A longer hand is a row over the nameplate,
  // and the longest row reaches furthest, so it alone stands for the others. Lined up with either end of the seat (as at
  // the table's left and right ends), it reaches at least as far as when centred.
  const long = sizes.filter((n) => n > 4);
  const shapes = [...sizes.filter((n) => n <= 4), ...(long.length ? [Math.max(...long)] : [])];
  const copies: [HTMLElement, HTMLElement][] = [];
  for (const seatEl of seats)
    for (const n of shapes)
      for (const edge of n > 4 && !seatEl.classList.contains('me') ? ['edge-left', 'edge-right'] : [null])
        for (const lines of [0, gained.length]) {
          const copy = seatEl.cloneNode(true) as HTMLElement;
          copy.removeAttribute('data-seat');
          copy.setAttribute('aria-hidden', 'true');
          copy.style.visibility = 'hidden';
          copy.style.transition = 'none';
          copy.classList.remove('folded', 'acting', 'winner', 'departed', 'fading', 'long-hand');
          copy.classList.add('has-cards');
          if (n > 4) copy.classList.add('long-hand');
          if (edge !== null) copy.classList.remove('edge-left', 'edge-right');
          if (edge) copy.classList.add(edge);
          const hole = copy.querySelector<HTMLElement>('.hole');
          const plate = copy.querySelector<HTMLElement>('.nameplate');
          if (!hole || !plate) continue;
          hole.className = `hole n${n}`;
          hole.replaceChildren(
            ...Array.from({ length: n }, () => {
              const card = document.createElement('div');
              card.className = 'playing-card small back';
              return card;
            }),
          );
          // Lines that come and go (and an Away pill: an away player isn't dealt in) give way to the ones a hand brings.
          plate.querySelectorAll(':scope > :is(.last-action, .status, .pill)').forEach((line) => line.remove());
          for (const [className, text] of gained.slice(0, lines)) {
            const line = document.createElement('div');
            line.className = className;
            line.textContent = text;
            plate.appendChild(line);
          }
          copies.push([seatEl, copy]);
        }
  for (const [, copy] of copies) felt.appendChild(copy);
  const out = new Map<HTMLElement, Reach>();
  for (const [seatEl, copy] of copies) out.set(seatEl, grow(out.get(seatEl), seatReach(copy)));
  for (const [, copy] of copies) copy.remove();
  return out;
}

/**
 * The boxes seats are spaced by on a computer (#363), each the biggest it has been since `key` (the shape of the game's
 * hands and the seats' size) last changed. They start from each player's dealt size (dealtReach), measured again when
 * someone sits down, and then grow with what's on screen: a player's nameplate and cards shrink when they fold and
 * between hands, and spacing by the biggest keeps the seats still then. Within a key they only grow, so the seats can't
 * flip back and forth.
 */
function useSeatBoxes(felt: RefObject<HTMLElement>, key: string, sizes: readonly number[], hiLo: boolean, seating: string, me: number | null, on: boolean): SeatBoxes {
  const [boxes, setBoxes] = useState<SeatBoxes>({ key: '' });
  const probed = useRef('');
  useLayoutEffect(() => {
    const el = felt.current;
    if (!el || !on) return;
    const fresh = boxes.key !== key;
    let { me: mine, others, empty }: SeatBoxes = fresh ? { key } : boxes;
    const probe = `${key}|${seating}|${me}`;
    if (fresh || probed.current !== probe) {
      probed.current = probe;
      const players = [...el.querySelectorAll<HTMLElement>('.seat[data-seat]:not(.departed)')];
      for (const [seatEl, r] of dealtReach(el, players, sizes, hiLo)) {
        if (Number(seatEl.dataset.seat) === me) mine = grow(mine, r);
        else others = grow(others, r);
      }
    }
    el.querySelectorAll<HTMLElement>('.seat').forEach((seatEl) => {
      if (seatEl.classList.contains('empty')) {
        const b = seatEl.getBoundingClientRect();
        empty = grow(empty, { l: b.width / 2, r: b.width / 2, u: b.height / 2, d: b.height / 2 });
      } else if (seatEl.dataset.seat !== undefined) {
        const r = seatReach(seatEl, true);
        if (Number(seatEl.dataset.seat) === me) mine = grow(mine, r);
        else others = grow(others, r);
      }
    });
    const moved = (a?: Extent, b?: Extent) => !a !== !b || (!!a && !!b && Math.abs(a.l - b.l) + Math.abs(a.r - b.r) + Math.abs(a.u - b.u) + Math.abs(a.d - b.d) > 2);
    if (fresh || moved(boxes.me, mine) || moved(boxes.others, others) || moved(boxes.empty, empty)) setBoxes({ key, me: mine, others, empty });
  });
  return boxes;
}

/** A short badge for a seat that is not playing, or null when it is. */
function seatBadge(s: SeatView, tournament: boolean): { text: string; kind: 'offline' | 'away' | 'info' } | null {
  if (s.departed) return { text: 'Knocked out', kind: 'info' };
  if (!s.online) return { text: s.sittingOut ? 'Away · offline' : 'Offline', kind: 'offline' };
  if (s.sittingOut) {
    if (s.sitOutReason === 'busted') return { text: 'Busted', kind: 'away' };
    if (s.sitOutReason === 'host') return { text: 'Sat out by host', kind: 'away' };
    if (s.sitOutReason === 'timeouts') return { text: 'Away · timed out', kind: 'away' };
    return { text: 'Away', kind: 'away' };
  }
  if (s.leaving) return { text: 'Leaving', kind: 'info' };
  // A newcomer to a tournament table may sit out one more hand on the button or small blind, so don't promise the next.
  if (s.waiting && !s.inHand) return { text: s.waitForBigBlind ? 'Waits for big blind' : tournament ? 'Joining' : 'Plays next hand', kind: 'info' };
  return null;
}

export interface DiscardPick {
  selected: number[];
  toggle: (index: number) => void;
}

/**
 * What each phone nameplate showed in a hand's last live view, by seat (#455): who sat there, whether it had the all-in
 * stamp, and each line under the stack that took room (its classes and text).
 */
interface LastLive {
  hand: number;
  seats: Map<number, { playerId: string; allIn: boolean; lines: [string, string][] }>;
}

/** On a phone at the result, how far each hand-name tab slides aside, by seat, to come out from under the dealer button. */
interface TabSlides {
  key: string;
  by: Map<number, number>;
}

/** Chips flying across the felt: bets swept into the pot, the pot pushed to a winner. */
interface Flight {
  id: number;
  from: Point;
  to: Point;
  delay: number;
  kind: 'sweep' | 'award';
}

let flightId = 0;
/** How long a flight takes: keep in step with `.chip-flight` in feel.css. */
const FLIGHT_MS = 550;
/** When the pot sets off for the winners: after the last bets have landed in it, or almost at once when there were none. */
const awardDelay = (sweeps: boolean) => (sweeps ? FLIGHT_MS + 50 : 100);

export function Table({
  view,
  skew,
  fmt,
  compact = false,
  onPickSeat,
  onAddBot,
  onSeatClick,
  discard,
  fill = false,
  wide = false,
  notice = null,
  noticeHidden = false,
  onNoticeRoom,
  games,
  barNamesHand = false,
  handTag = false,
}: {
  view: TableView;
  /** Server clock minus ours. */
  skew: number;
  fmt: Fmt;
  /** Phone layout: a tall table and smaller seats. */
  compact?: boolean;
  onPickSeat?: (seat: number) => void;
  /** Put a practice bot in this empty seat. */
  onAddBot?: (seat: number) => void;
  onSeatClick?: (seat: SeatView) => void;
  discard?: DiscardPick | null;
  /** The table page's own table: on a big window it grows to fill its column. */
  fill?: boolean;
  /** The wide desktop layout (no side column): cards grow a little more than the nameplates. */
  wide?: boolean;
  /**
   * What happens next, in the middle of the table, before a cash game starts or after it stops (#383). There it takes
   * no room from the felt, so the seats don't move when it goes. With `onClick` it opens what it points to.
   */
  notice?: { text: string; onClick?: () => void } | null;
  /** `notice` is shown elsewhere: it is laid out in the middle, unseen, only to tell whether it would fit there. */
  noticeHidden?: boolean;
  /** Whether `notice` fits in the middle of the table without covering a seat (phones: see below). */
  onNoticeRoom?: (room: boolean) => void;
  /**
   * Every game the table deals (a rotation, a Dealer's choice menu, a tournament's games): it is laid out for all of
   * them, so the seats don't move when the game changes (#409). Left out, the game on now.
   */
  games?: readonly string[];
  /**
   * The bar under the table names your own hand (the table page's action bar). On a phone your own losing hand is then
   * named on a tab only on its side, where the bar leaves that line out. Without it (the replayer, a shared hand) your
   * nameplate names it, as before #455.
   */
  barNamesHand?: boolean;
  /** A phone standing up: what your cards make right now goes on a tag on the cards themselves, from the first card. */
  handTag?: boolean;
}) {
  const felt = useRef<HTMLDivElement>(null);
  const prefs = usePrefs();
  const size = useSize(felt);
  const { reach, moving: reachMoving } = useSeatReach(felt);
  // Cards on a phone are placed by the nameplates around them, each held at its widest through a hand (useHeldPlates),
  // until the felt changes size or someone sits down or leaves.
  const plateKey = `${view.hand?.handNumber ?? 0}|${size.w}x${size.h}|${view.seats.map((s) => (s ? 1 : 0)).join('')}`;
  const handFit = useHandFit(felt, compact, plateKey);
  const rowSpots = useRowSpots(felt, compact, plateKey);
  const room = useRoom(felt, fill && !compact);
  // On a small phone table (a narrow phone, an iPhone SE in Safari standing up or on its side) the note in the middle is
  // squeezed between the seats at the sides until it runs onto the nameplates above or below it: there the page shows
  // it under the table instead (#383). The note stays laid out in the middle, unseen (noticeHidden), so this measures
  // where it would be. Showing it under the table doesn't make the felt bigger, so the answer can't flip back and forth.
  useLayoutEffect(() => {
    if (!onNoticeRoom) return;
    const el = felt.current;
    const note = el?.querySelector('.board-notice');
    if (!compact || !el || !note || !size.w) {
      onNoticeRoom(true);
      return;
    }
    const n = note.getBoundingClientRect();
    const covers = [...el.querySelectorAll<HTMLElement>('.seat')].some((s) => {
      const b = (s.classList.contains('empty') ? s : (s.querySelector('.nameplate') ?? s)).getBoundingClientRect();
      return Math.min(n.right, b.right) - Math.max(n.left, b.left) > 2 && Math.min(n.bottom, b.bottom) - Math.max(n.top, b.top) > 2;
    });
    onNoticeRoom(!covers);
  });
  const n = view.seats.length;
  // Rotate so your own seat is at the bottom. Knocked out of a tournament, you have no seat on the server any more, but
  // yours stays on screen until the next deal (#308), and the table stays turned your way until then.
  const offset = view.me.seat ?? Math.max(0, view.seats.findIndex((s) => !!s?.departed && s.playerId === view.me.playerId));
  // Nobody picks a seat at a tournament table, so its empty seats aren't drawn and the players spread evenly round it
  // (#303). Cash tables keep them: people sit down by clicking one, and hosts add bots there.
  const showEmpty = view.mode !== 'tournament';
  const hand = view.hand;
  const done = hand?.phase === 'complete';
  const live = !!hand && !done;
  // On a phone the result adds no line to a nameplate (#455): a shown hand's name goes on a tab over it, and "Knocked out"
  // or "Busted" takes the chip count's place. The server clears each player's last move ("Bet", "Check") when the river's
  // betting ends, so what each nameplate showed in the hand's last live view is kept through the result: its lines, kept
  // unseen, and the all-in stamp's width. It keeps its size, and nothing beside it moves. Recorded for each player, not
  // each seat: someone new can sit down while the result shows. Set before the first paint of the result (a layout effect).
  const seenLive = useRef<LastLive | null>(null);
  const [lastLive, setLastLive] = useState<LastLive | null>(null);
  useLayoutEffect(() => {
    if (!compact || !hand || !felt.current) return;
    if (live) {
      const seats: LastLive['seats'] = new Map();
      for (const el of felt.current.querySelectorAll<HTMLElement>('.seat[data-seat]')) {
        const seat = Number(el.dataset.seat);
        const s = view.seats[seat];
        if (!s) continue;
        // Only lines that take room: the all-in stamp hides a seat's last move (.seat.all-in .last-action), not its clock.
        const lines = [...el.querySelectorAll<HTMLElement>('.nameplate > :is(.last-action, .low-text, .bank-text)')]
          .filter((l) => l.getClientRects().length > 0)
          .map((l): [string, string] => [l.className, l.textContent ?? '']);
        // The stamp, not the hand's history: a shove whose unmatched chips came back is no longer all in.
        const allIn = el.classList.contains('all-in');
        if (lines.length || allIn) seats.set(seat, { playerId: s.playerId, allIn, lines });
      }
      seenLive.current = { hand: hand.handNumber, seats };
    } else if (done) {
      // Follows the last live view whenever it changes, as the replayer steps back to it and on to the result again. A
      // result seen with no live view before it (the page opened then) keeps nothing. Set only when it differs, so the
      // render it causes sets nothing more.
      const next = seenLive.current?.hand === hand.handNumber ? seenLive.current : lastLive?.hand === hand.handNumber ? lastLive : { hand: hand.handNumber, seats: new Map() };
      if (next !== lastLive) setLastLive(next);
    }
  });
  const ticking = !view.paused && (!!view.turn || view.nextHandAt !== null || !!hand?.runItTwice.deadline);
  // While paused the server sends each clock as the time left at the view's own moment, so it stands still.
  const clientNow = useNow(ticking) + skew;
  const now = view.paused ? view.serverNow : clientNow;
  const myTurn = !!view.legal || !!view.canDraw || view.canVoteRunItTwice;
  const seatsClosed = !!view.choice?.closed;

  // Geometry. Before the first measure, assume a typical box so nothing jumps far.
  const w = size.w || (compact ? 320 : 800);
  const h = size.h || (compact ? 520 : 500);
  const center: Point = { x: w / 2, y: h / 2 };
  const perimeter = 2 * Math.abs(w - h) + Math.PI * Math.min(w, h);
  const players = view.seats.filter(Boolean).length;
  // Empty seats that aren't drawn take no room.
  const empties = showEmpty ? n - players : 0;
  // Desktop seats shrink a little when the players and empty seats round the table leave them less room than a
  // nameplate (about 290px a player and 130px a drawn empty seat at full size), and grow a little on a big window. A short
  // felt keeps them smaller too, so seats at the top and bottom leave the board (two boards, the result) room between them.
  const roomy = Math.min(1.1, h / 460, (perimeter * 0.92) / (players * 290 + empties * 130));
  // On a big window the whole table grows with it (#317): k is the table's scale, from the room the felt has. Below k = 1
  // (laptops, and the replayer) the sizes above stay as they were, except in the wide layout (below).
  // A short, very wide window (an ultrawide screen, or a big one with tall browser bars) has the width but not the height:
  // there the wide layout packs the table tighter from top to bottom, so it still grows a little instead of shrinking (#347).
  const kTall = Math.min(1.9, room.h / 560, room.w / 1180);
  const kShort = wide ? Math.min(1.25, room.h / 470, room.w / 1180) : 0;
  // A window just too short for k = 1 keeps that packed table, a little smaller, down to the smallest seats' size (0.72),
  // rather than dropping to the laptop layout and its smallest seats: a few pixels of height (a tournament's strip, a
  // banner over the table) took a 2300x824 window from full-size seats and cards to the smallest (#385).
  const packed = wide && fill && !compact && !!room.w;
  const k = !fill || compact || !room.w ? 1 : Math.round(Math.max(kTall, kShort, packed ? 0.72 : 0) * 100) / 100;
  const grown = k > 1 || packed;
  // The wide layout's bigger cards (styles.css), except on a window so short (under about 620px, or a little taller with
  // a row above the table) that the table is held at that smallest size in less room than it needs: there your own big
  // cards would cover the board, so the seats keep their usual cards.
  const bigCards = grown && wide && Math.max(kTall, kShort) >= 0.72;
  // On such a window the board gives up some height too, so bets in front of the seats above and below don't reach it.
  const short = kShort > kTall && grown;
  // Seats grow with k unless the players round the felt need them smaller. The felt's size is estimated from the room
  // and k, not measured, because its margins grow with the seats and a measured size would feed back.
  // A player's nameplate with its tucked cards, at scale 1: wider with four cards, and with the wide layout's bigger cards.
  // A mixed table is laid out for every game it deals, so neither the felt nor the seats move when the game changes
  // (#409). Games too small for the players seated can't be dealt now, so they're left out.
  // A hand in a game that isn't on the list (a one-off bomb pot from the host's button, or the last hand before the host
  // changed the games) adds its game, unless the list's layout already has room for it (#418).
  // And a hand keeps the layout it was laid out with while that still has room for its game: a change to the table's
  // games between hands takes effect at once, while the last hand is still on the table, and a player sitting down can
  // leave a game out mid-hand. The new layout comes with the next deal, a single move, not one now and one then. A layout
  // made before the page knew the table's games (a tournament's come a moment after the table) isn't kept.
  const gameId = (hand ?? view.upcoming)?.gameId ?? '';
  // A stud hand is a row of cards over the nameplate from its first card, not only from fifth street (#447).
  const rowNow = rowHand(gameId);
  const handNo = hand?.handNumber ?? null;
  const listed = dealableGames(games ?? [], players);
  const covered = !gameId || listed.includes(gameId) || (listed.length > 0 && layoutOf(listed) === layoutOf([...listed, gameId]));
  const laidOut = useRef<{ hand: number | null; key: string; known: boolean }>({ hand: null, key: '', known: false });
  const laid = laidOut.current;
  const laidGames = laid.key ? laid.key.split(',') : [];
  const keep = handNo !== null && laid.hand === handNo && laid.known && !!gameId && layoutOf(laidGames) === layoutOf([...laidGames, gameId]);
  const dealtKey = keep ? laid.key : [...new Set(covered ? listed : [...listed, gameId])].sort().join(',');
  const known = listed.length > 0;
  useLayoutEffect(() => {
    laidOut.current = { hand: handNo, key: dealtKey, known };
  }, [handNo, dealtKey, known]);
  const dealt = useMemo(() => (dealtKey ? dealtKey.split(',') : []), [dealtKey]);
  // Four cards tucked in (four-card Omaha, Badugi) widen the nameplate. Stud's three or four don't: its hand is a row over
  // the nameplate from third street (#447).
  const fourCard = dealt.some((g) => FOUR_CARD_GAMES.includes(g));
  // Stud, triple draw and five- and six-card Omaha show a row of cards over the nameplate. In the wide layout those
  // cards are bigger too (#331), so the row stands taller and the felt leaves more room above the top seats.
  const longGame = wide && dealt.some((g) => LONG_HAND_GAMES.includes(g));
  const topMargin = longGame ? 106 : 84;
  const podWidth = (wide ? 320 : 290) + (fourCard ? 50 : 0);
  // The felt's side margins hold half a side seat's nameplate.
  const sideMargin = 140 + (fourCard ? 30 : 0);
  const estW = room.w - 2 * sideMargin * k;
  const estH = room.h - (topMargin + 46) * k;
  const estPerimeter = 2 * Math.abs(estW - estH) + Math.PI * Math.min(estW, estH);
  const grownScale = Math.round(Math.max(0.72, Math.min(k, (estPerimeter * 0.92) / (players * podWidth + empties * 130))) * 100) / 100;
  const seatScale = compact ? 1 : grown ? grownScale : Math.round(Math.max(0.72, roomy) * 100) / 100;
  // Each player's nameplate and cards, and an empty seat's button, at the biggest they've been (starting from their size once
  // dealt in, in every game the table deals) since the table's games or the seats' size last changed: they shrink when a
  // player folds and between hands, and the seats mustn't move then, when the cards come (#363) or when a mixed game
  // moves on to the next game (#409).
  // Everyone but you shares the biggest of their boxes, so a long name or a folded hand doesn't move anyone either.
  // Before a tournament table's first hand the view has no game yet (its settings say Hold'em whatever the event plays),
  // so there's nothing to size for until the deal, unless the page knows the tournament's games.
  const sizes = useMemo(() => dealtShapes(dealt), [dealt]);
  // Hi-lo games name two hands at a showdown ("… · Eight-Six low"), a longer line to make room for (#427).
  const hiLo = useMemo(() => dealt.some((g) => splitsPot(g)), [dealt]);
  const seating = view.seats.map((s) => s?.playerId ?? '').join(',');
  // The hand sizes, the seats' scale, then the layout (the placement below leaves the scale out of its key).
  const boxKey = (of: readonly number[], split: boolean) => `${of.join('-')}|${seatScale}|${split ? 'hi-lo' : ''}|${bigCards ? 'big-cards' : ''}|${short ? 'short' : ''}`;
  const sizedKey = boxKey(sizes, hiLo);
  const sized = useSeatBoxes(felt, sizedKey, sizes, hiLo, seating, view.me.seat, !compact);
  // A table too full to give every game's hands their room at once is spaced for the game on now instead, as before #409:
  // its seats move when the game changes, but nobody's nameplate covers another's.
  const nowSizes = useMemo(() => dealtShapes(gameId ? [gameId] : []), [gameId]);
  const nowHiLo = useMemo(() => splitsPot(gameId), [gameId]);
  const nowKey = boxKey(nowSizes, nowHiLo);
  // Games with the same hand sizes can still differ in their boxes: one hi-lo, one not (Omaha 5 and Omaha 5 hi-lo).
  const mixed = nowKey !== sizedKey;
  // What the table deals, for the fallback's mark below.
  const allGames = `${sizes.join('-')}${hiLo ? ' hi-lo' : ''}`;
  const sizedNow = useSeatBoxes(felt, nowKey, nowSizes, nowHiLo, seating, view.me.seat, !compact && mixed);
  // Empty seats keep half the widest nameplate (with its cards, so nothing moves on the deal) plus half an empty seat clear of
  // players, and some room between each other, so they never land on someone's nameplate.
  const emptyHalf = compact ? 34 : 58;
  const clearOf = (b: SeatBoxes) =>
    ((compact ? Math.max(60, ...view.seats.map((s, seat) => (s && reach[seat]?.pod ? reach[seat].pod! : 0))) : Math.max(120, b.me?.pod ?? 0, b.others?.pod ?? 0)) + emptyHalf + 6) /
    perimeter;
  const clear = clearOf(sized);
  const clearNow = clearOf(sizedNow);
  const minGap = (compact ? 72 : 120) / perimeter;
  // On a computer that spacing is kept unless it puts one seat on another; then seats are spaced by their real size (#363).
  // Worked out again only when something it depends on changes: the box spacing takes a moment, and the clocks re-render often.
  // Seats already placed from the same measure stay where they are while they have room (see placeSeats and placePlayers).
  const takenKey = view.seats.map((s) => (s ? 1 : 0)).join('');
  const mine = view.me.seat;
  const placed = useRef<{ key: string; w: number; h: number; at: readonly number[] } | null>(null);
  const measured = size.w > 0;
  const spread = useMemo(() => {
    const taken = [...takenKey].map((c) => c === '1');
    // A tournament table's players spread evenly round it, with its empty seats (not drawn) taking no room (#303).
    const even = () => (showEmpty ? seatFractions(taken, offset, { clear, minGap }) : playerFractions(taken, offset));
    if (compact) return even();
    const was = placed.current;
    // They stay through a small change to the felt's size too (the dock or the top bar a few pixels taller mid-hand),
    // since placed afresh, a few pixels could send seats a long way. A bigger change (a banner coming or going, a new
    // window size) or the felt's first measure places them afresh: seats kept from the size before would depend on what
    // happened before, and two players with the same window could see different tables.
    // The seats' scale isn't part of it: a small change to the felt's size can step the scale too, and kept seats still
    // have to fit the boxes at the new scale (placeSeats checks).
    // `fallback` marks the spacing for the game on now that a mixed table falls back to (below), with the games' hand
    // sizes and whether any is hi-lo, so it's never taken for a spacing made before the table dealt those games.
    const place = (b: SeatBoxes, clearing: number, current: string, fallback = '') => {
      // A tournament table draws no empty seats, so they have no box and take no room.
      const boxOf = (seat: number): Extent | undefined => (!taken[seat] ? (showEmpty ? b.empty : undefined) : seat === mine ? b.me : b.others);
      const key = `${b.key.split('|').filter((_, i) => i !== 1).join('|')}|${takenKey}|${offset}${fallback && `|for ${fallback}`}`;
      const near = keepPlaced(was, key, size.w, size.h);
      const keep = near ? was.at : undefined;
      const at = showEmpty
        ? placeSeats(taken, offset, w, h, { clear: clearing, minGap, box: boxOf, gap: 6, keep })
        : placePlayers(taken, offset, w, h, { box: boxOf, gap: 6, keep });
      // Kept seats keep the size they were placed for, so a run of small changes can't carry them across a big one.
      const kept = near && at === was.at;
      const record = kept ? was : { key, w, h, at };
      return { at, record, kept, current: b.key === current, fine: [...taken.keys()].some((seat) => (showEmpty || taken[seat]) && !boxOf(seat)) || seatsFine(at, taken, w, h, boxOf) };
    };
    let at: readonly number[];
    try {
      // A mixed table spaced for the game on now (below) stays that way while its seats are kept: trying every game's
      // boxes first would swap it between the two spacings whenever a few pixels tipped those in or out of fitting.
      const stay = mixed ? place(sizedNow, clearNow, nowKey, allGames) : null;
      let done = stay?.kept && stay.fine ? stay : place(sized, clear, sizedKey);
      if (mixed && !done.fine) done = stay!;
      at = done.at;
      // Seats placed with boxes from before this size and scale (the render before they're measured again) aren't
      // kept: the first measure of the felt would otherwise keep a spacing worked out for boxes at another scale.
      if (!measured) placed.current = null;
      else if (done.current) placed.current = done.record;
    } catch (error) {
      // A slip here mustn't take the table down: report it and fall back to the old spacing.
      reportError(error, 'error');
      at = even();
      placed.current = null;
    }
    return at;
  }, [takenKey, offset, mine, compact, clear, clearNow, minGap, w, h, measured, sized, sizedNow, mixed, allGames, sizedKey, nowKey, showEmpty]);
  // On a phone, no seat sits level with the middle, so the board gets the felt's full width.
  // The band fits the pot, the board rows and a result line, plus the seats either side of it.
  // The band is for the games the table deals, not the hand on it: a table that deals any flop game keeps room for a
  // board all the time, and a stud or draw table never does, so no seat moves at the first deal or when a mix changes
  // game (#449). A flop hand with more boards (run it twice, a bomb pot) still gets its rows.
  const boardRows = useMemo(() => boardRowsFor(dealt, hand), [dealt, hand]);
  const band = 30 + (boardRows > 1 ? boardRows * 52 : boardRows * 68) + 30 + 100;
  const fractions = compact ? clearSideBands(spread, w, h, Math.max(0, Math.min(band, (perimeter - (players + empties) * 100) / 2))) : spread;
  const seatPoint = (seat: number) => stadiumPoint(fractions[seat], w, h);
  // Board cards grow with the felt, so a big window doesn't leave a small board in a sea of green.
  const boardCard = compact
    ? null
    : grown
      ? // With a row of big cards above and below it (#331), the board gives up a little height so bets don't reach it,
        // and a little more on a window too short for the big cards, so your own cards stay off it.
        Math.round(Math.max(short ? (bigCards ? 44 : 38) : 60, Math.min((wide ? 80 : 68) * k, w * 0.085, h * (longGame ? 0.19 : 0.21) * (short ? 0.82 : 1))))
      : Math.round(Math.max(60, Math.min(88, w * 0.062, h * 0.17)));
  // Bets sit just inside each seat's nameplate and cards, on the way to the middle.
  const guess: Reach = compact ? { l: 50, r: 50, u: 55, d: 25 } : { l: 100, r: 100, u: 70, d: 32 };
  // The board sits midway between the seats above it and below it (your own cards are bigger),
  // so on a short window it doesn't run into either.
  let boardShift = 0;
  if (!compact || w > h) {
    let above = 0;
    let below = h;
    view.seats.forEach((s, seat) => {
      if (!s) return;
      const p = seatPoint(seat);
      const r = reach[seat] ?? guess;
      if (Math.abs(p.x - center.x) > w * 0.3) return;
      if (p.y < center.y) above = Math.max(above, p.y + r.d);
      else below = Math.min(below, p.y - r.u);
    });
    boardShift = Math.max(-h * 0.15, Math.min(h * 0.15, (above + below) / 2 - center.y));
  }
  const highest = useRef({ key: '', shift: 0 });
  // The game's lettering stands over the board and must not move with it (John, 2026-12-29): the board shifts a little as
  // seats' cards come and go, so the lettering keeps the highest spot the board has had at this table size with these
  // seats taken. It can step up during the first hand after either changes, and then stays.
  const shiftKey = `${Math.round(w)}x${Math.round(h)}:${compact}:${view.seats.map((s) => (s ? 1 : 0)).join('')}`;
  if (highest.current.key !== shiftKey) highest.current = { key: shiftKey, shift: Math.round(boardShift) };
  else if (boardShift < highest.current.shift) highest.current.shift = Math.round(boardShift);
  const gameShift = highest.current.shift;
  // Where the middle would run onto a player's nameplate or cards (two runs of the board, several winners' lines, a short
  // wide window), it is drawn smaller until it doesn't (#417). The seats don't move for it, and a scale doesn't change the
  // layout this measures, so it can't feed back on itself. Within a hand (at one window size) it only ever gets smaller, as
  // the board and the results come, so it doesn't grow and shrink back and forth. Phones: see #380.
  const stack = useRef<HTMLDivElement>(null);
  const [boardFit, setBoardFit] = useState(1);
  const [stackResults, setStackResults] = useState(false);
  // The fit for this hand and size, and the layout chosen for the winners' lines (by hand, size and how many lines).
  const fitHeld = useRef({ key: '', fit: 1, failed: false, lines: '', stacked: false });
  const fitKey = `${hand?.handNumber ?? ''}|${w}x${h}`;
  useLayoutEffect(() => {
    // The seats' new reach moves the middle in a render that comes before the paint: measure it there, not where it was.
    if (reachMoving.current) return;
    let fit = 1;
    let stacked = false;
    let lines = '';
    try {
      if (!compact && felt.current && stack.current) {
        // Once several lines are laid out one way, they stay that way while they show (#474).
        const several = stack.current.querySelector(':scope > .results.several');
        lines = several ? `${fitKey}|${several.childElementCount}` : '';
        const keep = lines && fitHeld.current.lines === lines ? fitHeld.current.stacked : null;
        ({ fit, stacked } = boardFitOf(felt.current, stack.current, keep));
      }
    } catch (error) {
      // As for the seats: a slip here mustn't take the table down. The middle keeps its full size, as before #417.
      if (!fitHeld.current.failed) reportError(error, 'error');
      fitHeld.current.failed = true;
    }
    if (fitHeld.current.key === fitKey) fit = Math.min(fit, fitHeld.current.fit);
    fitHeld.current = { key: fitKey, fit, failed: fitHeld.current.failed, lines, stacked };
    setBoardFit((f) => (f === fit ? f : fit));
    setStackResults((was) => (was === stacked ? was : stacked));
  });
  const boardMiddle: Point = { x: center.x, y: center.y + boardShift };
  const betHalf = compact ? { w: 22, h: 10 } : { w: 30, h: 13 };
  const betPoint = (seat: number) => inFront(seatPoint(seat), boardMiddle, reach[seat] ?? guess, betHalf, compact ? 4 : 8);
  // The dealer button sits beside where that seat's bet goes, so the two never cover each other.
  const buttonPoint = (seat: number) => besideBet(betPoint(seat), seatPoint(seat), boardMiddle, betHalf, compact ? 18 : 24);

  // Winning cards, per board, and every card any winner used.
  const boardWinners = new Map<string, Set<string>>();
  const winningHole = new Set<string>();
  if (done)
    for (const a of hand!.awards) {
      const key = `${a.run}-${a.board}`;
      if (!boardWinners.has(key)) boardWinners.set(key, new Set());
      a.cards?.forEach((c) => {
        boardWinners.get(key)!.add(c);
        winningHole.add(c);
      });
    }
  const highlight = (card: string, set: Set<string> | undefined) => (!set || set.size === 0 || card === '??' ? '' : set.has(card) ? 'win' : 'dim');

  // One line per winner: total won and each different hand they won with. With two runs or two boards,
  // each hand says which run or board it won, so run 2's full house isn't shown as run 1's two pair.
  const results = new Map<number, { amount: number; handName?: string }>();
  if (done) {
    const twoRuns = hand!.boards.length > 1;
    const twoBoards = (hand!.boards[0]?.length ?? 0) > 1;
    const slots = hand!.boards.length * (hand!.boards[0]?.length ?? 1);
    const names = new Map<number, Map<string, string[]>>();
    for (const a of hand!.awards) {
      const prev = results.get(a.seat);
      results.set(a.seat, { amount: (prev?.amount ?? 0) + a.amount });
      if (!a.handName) continue;
      const where = [twoRuns && `Run ${a.run + 1}`, twoBoards && `Board ${a.board + 1}`].filter(Boolean).join(', ');
      const byName = names.get(a.seat) ?? new Map<string, string[]>();
      names.set(a.seat, byName);
      // A hi-lo scoop is named "Flush and 8-6 low": its halves group with high-only or low-only wins elsewhere.
      for (const name of a.half === 'scoop' ? a.handName.split(' and ') : [a.handName]) {
        const places = byName.get(name) ?? [];
        if (where && !places.includes(where)) places.push(where);
        byName.set(name, places);
      }
    }
    for (const [seat, byName] of names) {
      const list = [...byName.entries()];
      // Places are named unless every hand was won everywhere (or there's only one run and board).
      const everywhere = list.every(([, places]) => places.length === 0 || places.length === slots);
      results.get(seat)!.handName = everywhere
        ? list.map(([name]) => name).join(' and ')
        : list.map(([name, places]) => (places.length ? `${places.join(' & ')}: ${name}` : name)).join(' · ');
    }
  }

  // Chip flights: bets swept in when a betting round ends, the pot pushed to the winners.
  const [flights, setFlights] = useState<Flight[]>([]);
  const lastRound = useRef<{ key: string; hand: number } | null>(null);
  const lastBets = useRef<number[]>([]);
  const flightTimers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => () => flightTimers.current.forEach(clearTimeout), []);
  // Chips fly to the pot pill itself, not the middle of the board, so they land on it rather than on the cards.
  // Once the hand is over the pill is gone and the board has moved up into its room, so the pill's old spot is on a
  // card (#536): the pot is then where the winners' lines are, or failing those the line that counts to the next hand.
  const potSpot = useRef<Point | null>(null);
  useLayoutEffect(() => {
    const el = felt.current;
    const pot = el?.querySelector<HTMLElement>('.board .pot-row .pot') ?? el?.querySelector<HTMLElement>('.board .results') ?? el?.querySelector<HTMLElement>('.board .next-hand');
    if (!el || !pot) return;
    const f = el.getBoundingClientRect();
    const r = pot.getBoundingClientRect();
    potSpot.current = { x: r.left + r.width / 2 - f.left - el.clientLeft, y: r.top + r.height / 2 - f.top - el.clientTop };
  }, [view, w, h, boardFit]);
  const potPoint = (): Point => potSpot.current ?? boardMiddle;
  const geometry = useRef({ betPoint, seatPoint, center, potPoint });
  geometry.current = { betPoint, seatPoint, center: boardMiddle, potPoint };
  const roundKey = hand ? `${hand.handNumber}:${hand.street}:${done ? 'done' : 'live'}` : '';
  // Runs before the effect below stores this view's bets, so lastBets holds the round that just ended.
  useEffect(() => {
    const before = lastRound.current;
    lastRound.current = hand ? { key: roundKey, hand: hand.handNumber } : null;
    if (!hand || !before || before.key === roundKey || before.hand !== hand.handNumber || document.hidden) return;
    const g = geometry.current;
    const pot = g.potPoint();
    const next: Flight[] = [];
    lastBets.current.forEach((amount, seat) => {
      if (amount > 0) next.push({ id: ++flightId, from: g.betPoint(seat), to: pot, delay: 0, kind: 'sweep' });
    });
    if (done) {
      // The pot leaves for the winners once the last bets are in it, not while they are still on their way (#536).
      const delay = awardDelay(next.length > 0);
      const winners = [...new Set(hand.awards.map((a) => a.seat))];
      for (const seat of winners) next.push({ id: ++flightId, from: pot, to: g.seatPoint(seat), delay, kind: 'award' });
    }
    if (!next.length) return;
    setFlights((f) => [...f, ...next]);
    const ids = new Set(next.map((f) => f.id));
    const t = setTimeout(() => {
      flightTimers.current.delete(t);
      setFlights((f) => f.filter((x) => !ids.has(x.id)));
    }, 1400);
    flightTimers.current.add(t);
  }, [roundKey]);
  useEffect(() => {
    lastBets.current = view.seats.map((s) => s?.bet ?? 0);
  }, [view]);

  // A winner's stack counts up when the pot reaches them, not before it has left the middle (#536). In the render that
  // first shows the result, lastBets still holds the round that just ended, which says whether bets are swept in first.
  const winLandsMs = awardDelay(lastBets.current.some((x) => x > 0)) + FLIGHT_MS;
  // The pile in the pot pill grows when the swept bets land on it, not as they leave the seats.
  const potPile = useLanded(hand?.pots[0]?.amount ?? 0, FLIGHT_MS);
  const bets = view.seats.reduce((s, x) => s + (x?.bet ?? 0), 0);
  const runs = hand?.boards ?? [];
  const multiRun = runs.length > 1;
  const multiBoard = (runs[0]?.length ?? 0) > 1;
  const stud = hand?.family === 'stud';
  // A single all-in run's last card waits face down on its board, then turns over where it lies (#308).
  const coming = new Set((hand?.comingNext ?? []).map((c) => `${c.run}-${c.board}`));
  const held = new Set(heldCards(hand));
  // Cash games use casino chips, a cent upwards. In chips, colours follow the stakes: the smallest forced bet sets the white chip.
  const stakes = hand?.stakes ?? view.settings.stakes;
  const dollars = view.settings.stakes.centsMode;
  const chipSet = dollars ? DOLLAR_CHIPS : CHIP_SET;
  // With no forced bet at all (a hold'em bomb pot at a 1-chip stud table, say), the bet step sets it instead of every bet
  // turning into one white chip.
  const forced = [stakes.smallBlind, stakes.ante, stud ? stakes.bringIn : 0].filter((x): x is number => !!x && x > 0);
  const chipBase = dollars ? 1 : baseChip(forced.length ? Math.min(...forced) : betUnit(stakes));
  // Order of seats from the button, so the deal goes round the table.
  const dealOrder = (seat: number) => (hand ? (seat - hand.button - 1 + n) % n : 0);

  // What a player who showed down and lost made. On a phone it goes on a tab over their nameplate (#455), on every seat
  // but your own, and on yours too when the bar under the table names your hand: there the tab shows only on a phone on
  // its side, where the bar leaves that line out (styles.css). With no such bar your nameplate names it, as before.
  const shownOf = (s: SeatView, seat: number) => (done && !results.has(seat) && s.inHand && !s.folded ? shownHand(hand!.gameId, s, hand!.boards[0]?.[0] ?? []) : null);
  const ownLine = (seat: number) => compact && seat === view.me.seat && !barNamesHand;
  // Your own hand's name, on your cards (the phone layout with the slim bar, which doesn't name it).
  const myTag = (s: SeatView, isMe: boolean) => {
    if (!handTag || !isMe || !hand || !s.inHand || s.folded || !s.cards.length) return null;
    const mine = s.cards.map((c) => c.card);
    const board = hand.boards[0]?.[0] ?? [];
    const name = handStrength(hand.gameId, mine, board) ?? earlyHand(hand.gameId, mine, board);
    return name ? <div className="hand-tag">{handKind(name)}</div> : null;
  };
  const tabs = new Map<number, string>();
  if (compact && done)
    view.seats.forEach((s, seat) => {
      const shown = s && !ownLine(seat) ? shownOf(s, seat) : null;
      if (shown) tabs.set(seat, handKind(shown));
    });
  // Standing up, a bunched row's smaller cards end lower over the nameplate: the tab drops to meet their suits, not
  // cover them (a suit ends 3 - 0.34 cw px from the nameplate's top). On its side a phone keeps the tab where it is.
  const tabDrop = (seat: number) => {
    const spot = seat === view.me.seat ? undefined : rowSpots[seat];
    return spot?.margin !== undefined && spot.cw !== undefined ? Math.round(Math.max(5, Math.min(7, 15 - 0.34 * spot.cw)) * 100) / 100 : null;
  };
  // The dealer button is drawn over every seat, so a tab under it slides aside, away from it, just clear (below). That is
  // worked out once for the result, and again only if the felt's size, the button's spot or the tabs change: a tab that
  // moved doesn't move anything it was measured by, so nothing goes back and forth.
  const button = hand && !stud && !notice ? buttonPoint(hand.button) : null;
  const slideKey =
    tabs.size && button
      ? [hand!.handNumber, `${w}x${h}`, `${Math.round(button.x)},${Math.round(button.y)}`, ...[...tabs].map(([seat, text]) => `${seat}:${text}:${tabDrop(seat) ?? ''}:${Math.round(seatPoint(seat).x)},${Math.round(seatPoint(seat).y)}`)].join('|')
      : '';
  const [tabSlides, setTabSlides] = useState<TabSlides | null>(null);
  useLayoutEffect(() => {
    const el = felt.current;
    // Measured with no tab slid: the render before this one applied none for this key.
    if (!slideKey || tabSlides?.key === slideKey || !el) return;
    const by = new Map<number, number>();
    const dealer = el.querySelector<HTMLElement>('.dealer');
    if (dealer) {
      const zoom = feltZoom(el);
      // Where the button and seats are headed, if they are still gliding there.
      const d = headedFor(dealer, zoom)(dealer.getBoundingClientRect());
      const screen = document.documentElement.clientWidth || window.innerWidth;
      for (const tab of el.querySelectorAll<HTMLElement>('.shown-tab')) {
        const seatEl = tab.closest<HTMLElement>('.seat[data-seat]');
        // (Your own tab standing up isn't shown.)
        if (!seatEl || !tab.getClientRects().length) continue;
        const t = headedFor(seatEl, zoom)(tab.getBoundingClientRect());
        if (Math.min(t.right, d.right) <= Math.max(t.left, d.left) || Math.min(t.bottom, d.bottom) <= Math.max(t.top, d.top)) continue;
        // Away from the button's middle, by as much as it covers and 2px more, as far as the screen has room.
        const slide = (d.left + d.right) / 2 > (t.left + t.right) / 2 ? -Math.min(t.right - d.left + 2, Math.max(0, t.left)) : Math.min(d.right - t.left + 2, Math.max(0, screen - t.right));
        if (slide) by.set(Number(seatEl.dataset.seat), Math.round((slide / zoom) * 100) / 100);
      }
    }
    setTabSlides({ key: slideKey, by });
  });

  return (
    <div
      ref={felt}
      className={['felt', compact && 'compact', grown && 'grown', bigCards && 'big-cards', short && 'short', handFit && 'hand-fit', done && hand!.awards.length > 0 && 'showdown', view.me.seat !== null && 'seated-view', myTurn && 'my-turn', view.cardsWatched && 'cards-watched'].filter(Boolean).join(' ')}
      style={{ ...feltStyle(prefs, view.settings.table.felt), '--seat-scale': seatScale, ...(grown ? { '--k': k, '--sk': seatScale, '--side-margin': `${sideMargin}px`, '--top-margin': `${topMargin}px` } : {}), ...(boardCard ? { '--board-cw': `${boardCard}px` } : {}), ...(handFit ? { '--fit-cw': `${handFit.cw}px`, '--fit-overlap': `${-handFit.overlap}px`, '--fit-shift': `${handFit.shift}px` } : {}) } as CSSProperties}
    >
      <FeltEmblem />
      {/* Print on the cloth, in one spot: outside the board, which grows, shrinks and shifts as the cards come. */}
      <FeltGame view={view} shift={gameShift} tall={multiRun || multiBoard} boardOut={runs.some((run) => run.some((cards) => cards.length > 0))} />
      <div className={`board${multiRun || multiBoard ? ' multi' : ''}`} style={boardShift ? { translate: `0 ${Math.round(boardShift)}px` } : undefined}>
        <div className="board-stack" ref={stack} style={boardFit < 1 ? { scale: String(boardFit) } : undefined}>
        {runs.map((run, r) =>
          run.map((cards, b) => {
            // Run it twice: the second run's first cards are the first run's, carried down as the board splits, not dealt again (#372).
            const shared = sharedWithFirstRun(runs, r, b);
            return (
              cards.length > 0 && (
                <div className="cards board-row" key={`${r}-${b}`}>
                  {(multiRun || multiBoard) && <span className="board-label">{multiRun ? `Run ${r + 1}` : `Board ${b + 1}`}</span>}
                  {cards.map((c, i) =>
                    held.has(c) ? (
                      // Takes the face-down card's place and turns over there.
                      <PlayingCard key={`${hand!.handNumber}-${r}-${b}-${c}`} card={c} className={`turn-held ${highlight(c, boardWinners.get(`${r}-${b}`))}`} />
                    ) : i < shared ? (
                      <PlayingCard key={`${hand!.handNumber}-${r}-${b}-${c}`} card={c} className={`copy-board ${highlight(c, boardWinners.get(`${r}-${b}`))}`} />
                    ) : (
                      <PlayingCard
                        key={`${hand!.handNumber}-${r}-${b}-${c}`}
                        card={c}
                        className={`deal-board ${highlight(c, boardWinners.get(`${r}-${b}`))}`}
                        style={{ animationDelay: `${cards.length <= 3 ? i * 160 : 0}ms` }}
                      />
                    ),
                  )}
                  {coming.has(`${r}-${b}`) && (
                    <span className="held-slot" key={`${hand!.handNumber}-${r}-${b}-held`}>
                      <PlayingCard card={null} className="deal-board" />
                    </span>
                  )}
                </div>
              )
            );
          }),
        )}
        {live && (
          <div className="pots">
            <div className="pot-row">
              {hand!.pots.length > 1 ? (
                hand!.pots.map((p, i) => (
                  <div className="pot" key={i}>
                    <ChipStacks amount={p.amount} base={chipBase} set={chipSet} />
                    {i === 0 ? 'Pot' : `Side pot ${i}`} {fmt(p.amount)}
                  </div>
                ))
              ) : (
                // One pot: show everything in play, bets in front of the seats included, so it never reads "Pot 0" with chips out.
                <div className="pot">
                  <ChipStacks amount={potPile} base={chipBase} set={chipSet} />
                  {/* The pot counts as fast as a bet is tossed, so it reads right when the chips land. */}
                  Pot <CountUp value={Math.max(hand!.potTotal, hand!.pots[0]?.amount ?? 0)} fmt={fmt} upMs={380} />
                </div>
              )}
            </div>
            {hand!.pots.length > 1 && bets > 0 && <div className="pot total">Total {fmt(hand!.potTotal)}</div>}
          </div>
        )}
        {/* One line per winner. Several (a split pot, side pots) sit side by side where the felt has the width, so the middle
            doesn't grow taller than the room between the seats above and below it (#417), or stacked where that needs
            less shrinking (#474: see boardFitOf). */}
        {done && results.size > 0 && (
          <div className={`results${results.size > 1 ? ` several${stackResults ? ' stacked' : ''}` : ''}`}>
            {[...results.entries()].map(([seat, w]) => (
              <div className="pot result" key={seat}>
                {view.hand?.names?.[seat] ?? view.seats[seat]?.name ?? 'Player'} wins {fmt(w.amount)}
                {w.handName ? ` · ${w.handName}` : ''}
              </div>
            ))}
          </div>
        )}
        {/* The pot's spot above the board says what happens next between hands. */}
        {!live && view.nextHandAt !== null && view.started && !view.paused && view.choice?.deadline == null && (
          <div className="next-hand">Next hand in {Math.max(0, Math.ceil((view.nextHandAt - now) / 1000))}</div>
        )}
        {/* Dealer's choice: who is picking the next game, in the same spot. */}
        <ChoiceLine view={view} now={now} />
        {view.paused && (view.resumeAt != null ? <ResumingIn at={view.resumeAt} skew={skew} /> : <div className="next-hand">Paused</div>)}
        {!hand && view.upcoming && !(view.choice && !view.choice.current) && <div className="next-hand muted">{view.upcoming.gameName}</div>}
        {notice && (
          <div
            className={['board-notice', hand && 'after-hand', notice.onClick && 'clickable', noticeHidden && 'unseen'].filter(Boolean).join(' ')}
            {...(noticeHidden
              ? { 'aria-hidden': true }
              : notice.onClick
              ? {
                  role: 'button',
                  tabIndex: 0,
                  onClick: notice.onClick,
                  onKeyDown: (e: ReactKeyboardEvent) => {
                    if (e.key !== 'Enter' && e.key !== ' ') return;
                    e.preventDefault();
                    notice.onClick!();
                  },
                }
              : { role: 'status' })}
          >
            {notice.text}
          </div>
        )}
        <BoardExtras view={view} />
        </div>
      </div>

      {view.seats.map((s, seat) => {
        const pos = seatPoint(seat);
        if (!s) {
          if (!showEmpty) return null;
          return (
            <div className="seat empty" style={px(pos)} key={seat}>
              {seatsClosed ? (
                // Dealer's choice: a smaller game has every seat it can deal (D33).
                <span className="closed" title="This game seats no more players. The seat opens after this game.">
                  Closed
                </span>
              ) : onPickSeat ? (
                <button onClick={() => onPickSeat(seat)} aria-label={`Sit in seat ${seat + 1}`}>
                  Sit
                </button>
              ) : (
                !onAddBot && <span>{seat + 1}</span>
              )}
              {onAddBot && !seatsClosed && (
                <button className="add-bot" onClick={() => onAddBot(seat)} title="Add a practice bot to this seat" aria-label={`Add a practice bot to seat ${seat + 1}`}>
                  + Bot
                </button>
              )}
            </div>
          );
        }
        const isMe = seat === view.me.seat;
        const acting = live && hand!.toAct === seat;
        const won = results.get(seat);
        let timeFraction: number | null = null;
        let secondsLeft: number | null = null;
        if (acting && view.turn?.seat === seat && view.turn.deadline) {
          const total = view.turn.deadline - view.turn.startedAt;
          timeFraction = Math.max(0, Math.min(1, (view.turn.deadline - now) / total));
          secondsLeft = Math.max(0, Math.ceil((view.turn.deadline - now) / 1000));
        }
        const badge = seatBadge(s, view.mode === 'tournament');
        // On a phone, a player who goes out says so where their chips were (#455), instead of on a line or pill of its own:
        // "Busted" at the result of the hand they busted in, and from the next deal on, the Busted pill as before.
        const busted = done && s.inHand && s.online && s.sittingOut && s.sitOutReason === 'busted' && s.stack === 0;
        const outMark = !compact ? null : s.departed ? 'Knocked out' : busted ? 'Busted' : null;
        // What this seat's nameplate showed in the hand's last live view, if the same player still sits there.
        const seen = compact && done && lastLive?.hand === hand!.handNumber ? lastLive.seats.get(seat) : undefined;
        const lastSeen = seen?.playerId === s.playerId ? seen : undefined;
        const classes = [
          'seat',
          pos.x < w * 0.18 ? 'edge-left' : pos.x > w * 0.82 ? 'edge-right' : '',
          acting && 'acting',
          s.folded && 'folded',
          s.allIn && live && 'all-in',
          (s.sittingOut || !s.online) && 'away',
          won && 'winner',
          isMe && 'me',
          s.cards.length > 0 && (isMe || !s.folded) && 'has-cards',
          // Stud and five-card draw hands are too long to tuck beside the nameplate. A stud hand is a row over it from its
          // first card, so the cards don't move up and the nameplate doesn't narrow at fifth street (#447).
          (s.cards.length > 4 || (s.cards.length > 0 && rowNow)) && 'long-hand',
          s.departed && 'departed',
          s.departed === 'fading' && 'fading',
          lastSeen?.allIn && 'went-all-in',
          onSeatClick && !s.departed && 'host-click',
        ]
          .filter(Boolean)
          .join(' ');
        const pickable = isMe && !!discard;
        // What the felt shows only by its look (the glow on whoever is to act, the D button, dimmed folded cards), in words.
        const state = [acting && 'to act', live && s.folded && 'folded', hand && !stud && hand.button === seat && 'dealer'].filter(Boolean).join(', ');
        const shown = shownOf(s, seat);
        // Named in the nameplate: on a computer, and on a phone your own hand when no bar names it (see shownOf), where
        // it takes the place of the lines kept, as before #455.
        const shownLine = !!shown && (!compact || ownLine(seat));
        const tab = tabs.get(seat);
        const drop = tab ? tabDrop(seat) : null;
        const slide = tab && tabSlides?.key === slideKey ? tabSlides.by.get(seat) : undefined;
        // Cards come off the dealer button (stud has none, so the middle of the table).
        const toMiddle = fromVars(hand && !stud ? buttonPoint(hand.button) : center, pos);
        const muck = fromVars(lerp(pos, center, 0.5), pos);
        const spot = isMe ? undefined : rowSpots[seat];
        return (
          <div key={seat}>
            <div className={classes} style={px(pos)} data-seat={seat}>
              <div
                className={`hole n${s.cards.length} ${s.folded && !isMe ? 'mucked' : ''} ${spot?.margin !== undefined ? 'bunched' : ''}`}
                style={spot ? ({ ...muck, '--row-shift': `${spot.shift}px`, ...(spot.margin !== undefined ? { '--row-margin': `${spot.margin}px`, '--row-cw': `${spot.cw}px` } : {}) } as CSSProperties) : muck}
              >
                {s.cards.map((c, i) => {
                  const face = c.card !== '??';
                  // Cards turned over at showdown flip; everything else is dealt in from the middle.
                  const flip = face && !isMe && !c.up;
                  return (
                    <PlayingCard
                      key={`${hand?.handNumber}-${i}-${isMe ? c.card : face ? 'f' : 'b'}`}
                      card={c.card}
                      small={!(compact && isMe)}
                      className={[
                        flip ? 'flip-in' : 'deal-hole',
                        highlight(c.card, winningHole),
                        stud && !c.up && 'facedown',
                        pickable && discard!.selected.includes(i) && 'discard',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      style={{ ...toMiddle, animationDelay: flip ? `${i * 80}ms` : hand?.street === 0 ? `${(i * n + dealOrder(seat)) * DEAL_STEP_MS}ms` : '0ms' }}
                      onClick={pickable ? () => discard!.toggle(i) : undefined}
                      title={pickable ? 'Tap to throw this card away' : undefined}
                    />
                  );
                })}
              </div>
              <div
                className="nameplate"
                onClick={onSeatClick && !s.departed ? () => onSeatClick(s) : undefined}
              >
                {/* The nameplate opens the seat's pop-up when clicked; this button, seen only when Tab reaches it, opens
                    it from the keyboard and names it for screen readers. */}
                {onSeatClick && !s.departed && (
                  <button
                    className="sr-only seat-open"
                    aria-label={isMe ? `${s.name}: your seat` : `${s.name}: player menu`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onSeatClick(s);
                    }}
                  />
                )}
                {state && <span className="sr-only">{state}</span>}
                {badge && badge.kind !== 'info' && !outMark && <div className={`pill ${badge.kind}`}>{badge.text}</div>}
                <div className="name" title={s.bot ? `${s.name}, ${botOwnerLabel(s.bot, 'practice bot')}` : undefined}>
                  {s.name}
                  {s.playerId === view.hostId && <span className="tag">host</span>}
                  {/* Dealer's choice: the Pick chip, on whoever picks the next game. */}
                  <PickTag view={view} seat={s} />
                  {/* The bot's own short name comes first, so a long owner name is what gets cut short. */}
                  {s.bot && <span className="bot-owner">· {botPlateLabel(s.bot)}</span>}
                </div>
                <div className="stack">
                  {outMark ? (
                    <span className="out-mark">{outMark}</span>
                  ) : (
                    <>
                      {s.allIn && 'ALL IN'}
                      {/* Kept while "ALL IN" shows in its place, so an all-in winner's stack counts up from nothing when
                          the pot arrives: a count that only appeared at the result would start at the full amount (#536). */}
                      <span hidden={s.allIn}>
                        <CountUp value={s.stack} fmt={fmt} waitMs={won ? winLandsMs : 0} />
                      </span>
                    </>
                  )}
                </div>
                {badge?.kind === 'info' && !outMark && <div className="status">{badge.text}</div>}
                {s.lastAction && live && <div className={`last-action a-${s.lastAction.split(' ')[0].toLowerCase()}`}>{s.lastAction}</div>}
                {!shownLine &&
                  lastSeen?.lines.map(([cls, text], i) => (
                    <div key={`kept-${i}`} className={`${cls} kept`} aria-hidden="true">
                      {text}
                    </div>
                  ))}
                {shownLine && <div className="status">{shown}</div>}
                {timeFraction !== null && (
                  <TurnLine
                    key={`${view.turn!.startedAt}:${view.turn!.deadline}:${view.paused}:${skew}`}
                    turn={view.turn as { startedAt: number; deadline: number }}
                    paused={view.paused}
                    serverNow={view.serverNow}
                    skew={skew}
                    bank={!!view.turn?.usingBank}
                    low={secondsLeft! <= 5}
                  />
                )}
                {timeFraction !== null && (secondsLeft! <= 10 || view.turn?.usingBank) && (
                  <div className={`status ${view.turn?.usingBank ? 'bank-text' : 'low-text'}`}>
                    {view.turn?.usingBank ? 'time bank ' : ''}
                    {clock(secondsLeft! * 1000)}
                  </div>
                )}
                <SeatExtras view={view} seat={s} />
              </div>
              {tab && (
                <div
                  className={`shown-tab${isMe ? ' mine' : ''}`}
                  style={drop !== null || slide ? ({ ...(drop !== null ? { '--tab-drop': `${drop}px` } : {}), ...(slide ? { '--tab-slide': `${slide}px` } : {}) } as CSSProperties) : undefined}
                >
                  {tab}
                </div>
              )}
              {myTag(s, isMe)}
              {won && <div className="win-float">+{fmt(won.amount)}</div>}
            </div>
            {s.bet > 0 && (
              <div className="bet" style={{ ...px(betPoint(seat)), ...fromVars(pos, betPoint(seat)) }}>
                <ChipStacks amount={s.bet} base={chipBase} set={chipSet} max={2} />
                {fmt(s.bet)}
              </div>
            )}
          </div>
        );
      })}

      {/* Not once the game is stopped: the last hand stays on the felt, but its button means nothing, and it would sit on the note (#383).
          Its seat says "dealer" to screen readers instead. */}
      {hand && !stud && !notice && (
        <div className={`dealer ${hand.buttonDead ? 'dead' : ''}`} style={px(buttonPoint(hand.button))} aria-hidden="true">
          D
        </div>
      )}

      <FeltExtras view={view} seatPoint={seatPoint} railPoint={{ x: w / 2, y: h }} />

      {flights.map((f) => (
        <div key={f.id} className={`chip-flight ${f.kind}`} style={{ ...px(f.to), ...fromVars(f.from, f.to), animationDelay: `${f.delay}ms` }}>
          <span className="chip" />
          <span className="chip" />
          <span className="chip" />
        </div>
      ))}
    </div>
  );
}
