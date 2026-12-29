// @vitest-environment jsdom
import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { HandView, TableView } from '@rsdp/engine/wire';
import { drawingOf, FeltGame, letteringLines, LINE_LETTERS, roomFor, tableGame } from './FeltGame';

vi.mock('../../socket', () => ({
  call: vi.fn(),
  socket: { on: () => {}, off: () => {}, emit: () => {}, connected: false },
  currentSession: () => null,
  onSession: () => () => {},
}));

const hand = (gameId: string, betting: string) => ({ handNumber: 1, gameId, betting }) as unknown as HandView;
const viewWith = (over: Partial<TableView>) => ({ id: 't1', tournamentId: null, hand: null, upcoming: null, seats: [], ...over }) as unknown as TableView;
const lettered = (c: HTMLElement) => c.querySelector('.felt-game')?.getAttribute('data-game') ?? null;

describe('the game lettered on the felt (#542)', () => {
  it('names the game of the hand on the table, in capitals, with its betting', () => {
    const { container, rerender } = render(<FeltGame view={viewWith({ hand: hand('nlhe', 'no-limit') })} />);
    expect(lettered(container)).toBe("NO-LIMIT HOLD'EM");
    // A mixed game moves on: the lettering follows the hand, as the top bar does.
    rerender(<FeltGame view={viewWith({ hand: hand('stud8', 'fixed-limit') })} />);
    expect(lettered(container)).toBe('STUD HI-LO');
    rerender(<FeltGame view={viewWith({ hand: hand('plo8', 'pot-limit') })} />);
    expect(lettered(container)).toBe('POT-LIMIT OMAHA HI-LO');
  });

  it('names the next hand\'s game between hands, and a bomb pot\'s own game while it is played', () => {
    const upcoming = { gameId: 'razz', gameName: 'Razz', betting: 'fixed-limit', stakes: {} } as TableView['upcoming'];
    expect(tableGame(viewWith({ upcoming }))).toEqual({ gameId: 'razz', betting: 'fixed-limit' });
    expect(tableGame(viewWith({ upcoming, hand: hand('plo4', 'pot-limit') }))).toEqual({ gameId: 'plo4', betting: 'pot-limit' });
    const { container } = render(<FeltGame view={viewWith({ upcoming })} />);
    expect(lettered(container)).toBe('RAZZ');
  });

  it('is nothing when the game is not known yet, and is hidden from screen readers, which the top bar tells', () => {
    const none = render(<FeltGame view={viewWith({})} />);
    expect(none.container.innerHTML).toBe('');
    const { container } = render(<FeltGame view={viewWith({ hand: hand('td27', 'fixed-limit') })} />);
    expect(container.querySelector('.felt-game')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('keeps a short name on one line and splits a long one near its middle', () => {
    expect(letteringLines("No-Limit Hold'em")).toEqual(["NO-LIMIT HOLD'EM"]);
    expect(letteringLines('Pot-Limit Omaha')).toEqual(['POT-LIMIT OMAHA']);
    expect(letteringLines('Pot-Limit Omaha Hi-Lo')).toEqual(['POT-LIMIT', 'OMAHA HI-LO']);
    expect(letteringLines('Pot-Limit 5-Card Omaha Hi-Lo')).toEqual(['POT-LIMIT 5-CARD', 'OMAHA HI-LO']);
    expect(letteringLines('Seven Card Stud Hi-Lo')).toEqual(['SEVEN CARD', 'STUD HI-LO']);
    for (const l of letteringLines('Pot-Limit 6-Card Omaha Hi-Lo')) expect(l.length).toBeLessThanOrEqual(LINE_LETTERS);
    const { container } = render(<FeltGame view={viewWith({ hand: hand('plo8', 'pot-limit') })} />);
    expect(container.querySelectorAll('.felt-game textPath')).toHaveLength(2);
  });

  it('has a spot of its own on the felt: over a row of board, higher over two, just over the pot in a game with none (#549)', () => {
    const spot = (c: HTMLElement) => c.querySelector('.felt-game')!;
    const flop = render(<FeltGame view={viewWith({ hand: hand('nlhe', 'no-limit') })} shift={-12} />);
    expect(spot(flop.container).getAttribute('class')).toBe('felt-game');
    // Where the board's middle stands, as Table worked it out: the style sheet places the lettering from that.
    expect((spot(flop.container) as SVGElement).style.getPropertyValue('--game-shift')).toBe('-12px');
    flop.rerender(<FeltGame view={viewWith({ hand: hand('nlhe', 'no-limit') })} tall />);
    expect(spot(flop.container).classList.contains('tall')).toBe(true);
    const stud = render(<FeltGame view={viewWith({ hand: hand('stud8', 'fixed-limit') })} />);
    expect(spot(stud.container).classList.contains('boardless')).toBe(true);
    // A full stud table that runs out of cards deals one to the middle: the lettering stands clear of it.
    stud.rerender(<FeltGame view={viewWith({ hand: hand('stud8', 'fixed-limit') })} boardOut />);
    expect(spot(stud.container).classList.contains('boardless')).toBe(false);
  });

  it('can be drawn on a flatter curve, which stands lower: the shape tried where the cloth over the pot is shallow', () => {
    const curved = drawingOf(["NO-LIMIT HOLD'EM"], 16);
    const flat = drawingOf(["NO-LIMIT HOLD'EM"], 0);
    expect(curved.rows[0].sag).toBeGreaterThan(0);
    expect(flat.rows[0].sag).toBe(0);
    expect(flat.h).toBeLessThan(curved.h);
    expect(flat.w).toBe(curved.w);
    // One long line is wider and lower than the same name on two.
    const two = drawingOf(['POT-LIMIT', 'OMAHA HI-LO'], 16);
    const one = drawingOf(['POT-LIMIT OMAHA HI-LO'], 16);
    expect(one.w).toBeGreaterThan(two.w);
    expect(one.h).toBeLessThan(two.h);
  });

  it('is drawn as big as the room between the seats allows, and never under half size', () => {
    const seat = (left: number, top: number, w = 150, h = 60) => ({ left, right: left + w, top, bottom: top + h });
    // Standing on y=300 in the middle (x=500), 300 wide: its middle 40 high, its ends hanging lower at 28.
    const curve = [
      { left: -150, right: -50, height: 28 },
      { left: -50, right: 50, height: 40 },
      { left: 50, right: 150, height: 28 },
    ];
    expect(roomFor(500, 300, curve, [])).toBe(1);
    // Seats well to the sides, or above its top edge, leave it alone.
    expect(roomFor(500, 300, curve, [seat(100, 250), seat(750, 250), seat(425, 150)])).toBe(1);
    // Two nameplates above its ends with a gap over its middle: the curve fits under them at full size.
    expect(roomFor(500, 300, curve, [seat(290, 205), seat(560, 205)])).toBe(1);
    // A seat reaching in from each side: it shrinks until it clears both.
    expect(roomFor(500, 300, curve, [seat(240, 270), seat(610, 270)])).toBe(0.7);
    // A nameplate hanging into its middle: a smaller size is also a lower one, which clears it.
    expect(roomFor(500, 300, curve, [seat(425, 205)])).toBe(0.7);
    // No room at any size: half size, not smaller.
    expect(roomFor(500, 300, curve, [seat(425, 260)])).toBe(0.5);
  });

  it('takes two lines on a phone when that leaves its letters bigger, and measures without a ResizeObserver', () => {
    // A phone: the style sheet caps the lettering at 230px, though its letters would take 318 on one line. Nameplates
    // stand over both ends, so it has to shrink.
    const box = (left: number, top: number, width: number, height: number) => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.classList.contains('felt-game')) {
        const width = Math.min(230, parseFloat((this as SVGElement).style.width));
        return box(195 - width / 2, 300 - width * 0.14, width, width * 0.14);
      }
      if (this.classList.contains('nameplate')) return this.id === 'left' ? box(40, 250, 70, 50) : box(280, 250, 70, 50);
      return box(0, 0, 0, 0);
    });
    const observer = globalThis.ResizeObserver;
    // @ts-expect-error an older browser
    delete globalThis.ResizeObserver;
    try {
      const { container } = render(
        <div className="felt compact">
          <div className="seat"><div className="nameplate" id="left" /></div>
          <div className="seat"><div className="nameplate" id="right" /></div>
          <div className="board-stack">
            <FeltGame view={viewWith({ hand: hand('nlhe', 'no-limit') })} />
          </div>
        </div>,
      );
      const width = parseFloat((container.querySelector('.felt-game') as SVGElement).style.width);
      // Between the plates there are 170px, less the clear cloth. On one line it would be 0.7 of the 230 the phone
      // allows (318 of letters squeezed into 161). On two lines its letters come out far bigger: 174 wide, at 0.9.
      expect(container.querySelectorAll('.felt-game textPath')).toHaveLength(2);
      expect(width).toBeCloseTo(174 * 0.9, 5);
    } finally {
      rect.mockRestore();
      globalThis.ResizeObserver = observer;
    }
  });
});
