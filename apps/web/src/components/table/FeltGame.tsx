import type { BettingKind } from '@rsdp/engine/core';
import type { TableView } from '@rsdp/engine/wire';
import { levelGameNow } from '../../tournament/gameClock';
import { useNow, useTournament } from '../../tournament/hooks';
import { gameHeading } from './gameChange';

/*
 * The game being played, lettered on the felt in the middle of the table, where players are looking (#542). The top bar
 * names the game too, but in a corner of the screen, and players in a mixed game kept forgetting which one was on.
 * It is part of the felt: it takes no room, cards and chips lie over it, and it sits at the same spot in every game,
 * so nothing on the table moves for it.
 */

/** The game a table is playing, or is about to: the hand on the felt, else the next hand's. Null when not known yet. */
export function tableGame(view: Pick<TableView, 'hand' | 'upcoming'>): { gameId: string; betting?: BettingKind } | null {
  if (view.hand) return { gameId: view.hand.gameId, betting: view.hand.betting };
  if (view.upcoming) return { gameId: view.upcoming.gameId, betting: view.upcoming.betting };
  return null;
}

export function FeltGame({ view }: { view: TableView }) {
  const game = tableGame(view);
  if (game) return <Lettering game={game} />;
  // A tournament table before its first hand: the clock says which game the level plays.
  return view.tournamentId ? <FromClock tournamentId={view.tournamentId} /> : null;
}

function FromClock({ tournamentId }: { tournamentId: string }) {
  const { state, skew } = useTournament(tournamentId);
  const now = useNow(500) + skew;
  const game = state ? levelGameNow(state, now) : null;
  return game ? <Lettering game={game} /> : null;
}

/** Hidden from screen readers: the top bar and the announcer already say the game. MOCK-UP: three styles, picked by html[data-fg]. */
function Lettering({ game }: { game: { gameId: string; betting?: BettingKind } }) {
  const name = gameHeading(game.gameId, game.betting);
  const w = Math.max(200, name.length * 21 + 50);
  const dip = Math.min(26, w / 16);
  return (
    <div className="felt-game" aria-hidden="true" data-g={/^(stud|razz)/.test(game.gameId) ? 'stud' : /^(td27|badugi)/.test(game.gameId) ? 'draw' : game.gameId === 'nlhe' ? 'holdem' : 'omaha'}>
      <span className="fg-text">{name}</span>
      <svg className="fg-arc" viewBox={`0 0 ${w} 52`} style={{ width: w }}>
        <path id={`fg-arc-${w}`} d={`M 8 ${24 + dip} Q ${w / 2} ${24 - dip} ${w - 8} ${24 + dip}`} fill="none" />
        <text>
          <textPath href={`#fg-arc-${w}`} startOffset="50%" textAnchor="middle">
            {name.toUpperCase()}
          </textPath>
        </text>
      </svg>
    </div>
  );
}
