import { randomUUID } from 'node:crypto';
import { commitmentOf, cryptoRng, deckFromSeed, FAIR_VERSION, handSeedOf, SEED_RE, shuffle, type Rng } from '@rsdp/engine';
import {
  ActionError,
  blindsPassed,
  engine,
  modifierRegistry,
  planForcedBets,
  runoutMs,
  variants,
  type Action,
  type BettingKind,
  type GameSpec,
  type HandFairness,
  type HandInput,
  type HandState,
  type PlannerSeat,
  type PlayerId,
  type Stakes,
} from '@rsdp/engine/core';
import {
  amountText,
  applyAtNextHand,
  applyImmediate,
  enabledModifiers,
  MAX_CHIPS,
  mergePatches,
  parseSettings,
  SETTINGS_LIMITS,
  SettingsError,
  settingsNotices,
  spectatorsSeeCards,
  type SettingsPatch,
  type TableSettings,
} from '@rsdp/engine/settings';
import { bombPotDue, bombPotSchema, bounty72Schema, nitClears, nitSchema, sevenDeuceWinners } from '@rsdp/engine/modifiers';
import { bringInFor, gameTitle, skipsMixedGameAnte, studAnteForBigBlindAnte } from '@rsdp/engine/variants';
import { BOT_LEVELS, BOT_LOOKS, dealMs, type BotLevel, type BotNote, type CoachTip, type RotationView, type TurnKey } from '@rsdp/engine/wire';
import {
  RUNTIME_VERSION,
  systemClock,
  type BotInfo,
  type ChatMessage,
  type Clock,
  type FairState,
  type HandRecord,
  type PastHand,
  type RuntimeState,
  type SeatOffer,
  type SeatRequest,
  type SideGameState,
  type SeatState,
  type TableLine,
  type TournamentHooks,
  type WaitlistEntry,
} from './types';
import { cleanName as cleanDisplayName } from '../names';
import { handOver, hasPower, isStaff, powersOf, RoleError, withCoHost, withoutCoHost, type HostPower } from '@rsdp/engine/roles';
import { maskProfanity } from './profanity';
import { explainMove, readPlayers, seededRand, seenBy, type MoveWhy } from '../bots/strategy';
import { inThreadTips, type TipWorker } from '../bots/coachWorker';
import { botNote, plainNote } from '../bots/reasons';
import { choiceMenu, DealersChoice } from './choice';

/** Chat and log lines the state keeps, for the side panel; every one is also handed to onLine to be kept for good. */
const CHAT_LIMIT = 200;
const LOG_LIMIT = 300;
const HISTORY_LIMIT = 30;

/**
 * True when two or more people (not practice bots) were dealt in. Who is a bot comes from the table (its bots, or
 * botIdsOf a saved one), never the 'bot-' prefix: a person's id can start with it too.
 */
export const realGameHand = (seats: readonly { playerId: PlayerId }[], isBot: (playerId: PlayerId) => boolean) =>
  seats.filter((x) => !isBot(x.playerId)).length >= 2;
/** Hands become checkable this long after they end, if the host hasn't stopped the game sooner (docs/FAIRNESS.md). */
export const FAIR_REVEAL_AFTER_MS = 12 * 60 * 60 * 1000;
/**
 * Stopping the game opens every hand so far once it has stayed stopped this long (John's call, 2026-11-01): a host
 * who stops and starts again sooner is still in the same game, so folded hands stay private.
 */
export const FAIR_STOP_REVEAL_MS = 30 * 60 * 1000;

/**
 * When hand `handNumber` becomes checkable under `fair`: once the game stopped after it for long enough, or 12 hours
 * after it ended. With `asOf`, a stop made after that time is left out: a spectator on a delay sees the table as it
 * was then, and a reveal time that moved when the live hand ended would tell them it had (#435). A stop lifted since
 * is gone from `fair`: TableRuntime.fairRevealsAt puts it back.
 */
export function fairRevealsAt(
  fair: Pick<FairState, 'revealedThrough' | 'stopped'> | undefined,
  handNumber: number,
  endedAt: number,
  stopRevealMs = FAIR_STOP_REVEAL_MS,
  asOf = Infinity,
): number {
  if (handNumber <= (fair?.revealedThrough ?? 0)) return -Infinity;
  const late = endedAt + FAIR_REVEAL_AFTER_MS;
  const stop = fair?.stopped;
  return stop && stop.at <= asOf && handNumber <= stop.through ? Math.min(late, stop.at + stopRevealMs) : late;
}
/** Production fairLeadMs: browsers send their seeds the moment a commitment appears, so this is ample. */
export const FAIR_LEAD_MS = 2500;
/**
 * A deal also waits, up to this long after the commitment, for the seed of every seated player whose browser is
 * connected: a slow or stalled connection then gets its seed in rather than missing the hand and warning about it.
 */
export const FAIR_SEED_WAIT_MS = 10_000;
const RIT_VOTE_SECONDS = 12;
/** A clock paused with less than this left gets this much on resume, so nobody times out the moment play goes on. */
export const RESUME_MIN_MS = 5_000;
const NAME_MAX = 20;
/** How long a cash table waits for an offline host before handing the table to a seated player. */
export const HOST_HANDOFF_MS = 3 * 60_000;
/** How long a free seat is held for the next person on the waitlist. */
export const SEAT_OFFER_MS = 60_000;
/** A practice bot takes this long, plus up to BOT_THINK_SPREAD_MS, to act. */
export const BOT_THINK_MS = 700;
export const BOT_THINK_SPREAD_MS = 1100;

/** A whole number from a turn key, the same on every server: how long a bot thinks, and the deals behind a coach tip. */
export function hashKey(key: string): number {
  let h = 0;
  for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
}
/** Bots a player who is not the host may have at one table. */
export const BOTS_PER_PLAYER = 3;

type RotationSettings = TableSettings['game']['rotation'];
type RotationState = RuntimeState['rotation'];
/** Dealer's choice, before a host seat change: see chipBefore. */
type ChipHolders = { holder: SeatState | null; tag: SeatState | null; button: SeatState | null };

/**
 * Mixed games: the rotation's progress once a hand is dealt with `button`, the
 * last hand having been dealt with `prevButton`. Counts an orbit when the
 * button reaches or passes the seat where the step began, and moves to the
 * next step once this one has had its hands or orbits. Changes nothing: the
 * deal keeps the result only once the hand is really dealt.
 */
export function nextRotation(rot: RotationSettings, r: RotationState, prevButton: number | null, button: number, seatCount: number): { state: RotationState; switched: boolean } {
  if (!rot.enabled || !rot.steps.length) return { state: r, switched: false };
  const next = { ...r };
  if (next.anchor === null) next.anchor = button;
  else if (prevButton !== null && prevButton !== button) {
    const d = (from: number, to: number) => (to - from + seatCount) % seatCount;
    if (d(prevButton, next.anchor) > 0 && d(prevButton, next.anchor) <= d(prevButton, button)) next.orbits++;
  }
  const step = rot.steps[next.step % rot.steps.length];
  const done = step.unit === 'hands' ? next.hands >= step.length : next.orbits >= step.length;
  if (!done) return { state: next, switched: false };
  return { state: { step: (next.step + 1) % rot.steps.length, hands: 0, orbits: 0, anchor: button }, switched: true };
}

export interface RuntimeDeps {
  clock?: Clock;
  rng?: Rng;
  tournament?: TournamentHooks;
  /** Failures nobody is there to be told about (timers, a level that can't be dealt). Default console.error. */
  log?: (message: string, err?: unknown) => void;
  /**
   * Fair dealing: the least time between publishing a hand's commitment and
   * dealing from it, so every browser's seed can arrive (FAIR_LEAD_MS in
   * production; tests that deal at once leave it 0).
   */
  fairLeadMs?: number;
  /** How long a stopped game waits before its hands open (FAIR_STOP_REVEAL_MS unless a test says otherwise). */
  fairStopRevealMs?: number;
  /** Works out coach tips: the server passes the coach's own thread (coachWorker.ts); without it, tips are worked out here. */
  tips?: TipWorker;
}

/** What a spectator on a delay is shown of the seats (#435). */
export interface ShownTable {
  /** Who sits in each seat in the view they are shown (as many seats as that view has). */
  seats: (PlayerId | null)[];
  /** The table time of the seats shown: before any moment is old enough to show, the time of the oldest kept. */
  at: number;
  /** The seat their view shows held for them from the waitlist, if any (#452). */
  offer?: number;
  /** Seats their view shows held from the waitlist for someone else. */
  held?: number[];
  /** How far behind the table that view runs, in ms. */
  behindMs: number;
  /**
   * How long until what happens now shows in that view, in ms. Usually the delay; after the host lengthens it, the
   * new one, which their view reaches at the first hand dealt under it (D39).
   */
  showsNowInMs: number;
}

/** The one answer a spectator on a delay gets for a seat the live table won't give them, whatever the reason (#435). */
const SEAT_CLOSED = 'that seat is closed for now';

/** The game, betting and stakes the next hand is dealt with. */
interface HandSetup {
  game: GameSpec;
  betting: BettingKind;
  stakes: Stakes;
}

/**
 * One table: seats, the between-hands pipeline, clocks, host controls and
 * the hand in progress. All state lives in `state` (plain JSON); timers are
 * derived from the deadlines stored there, so a restored table carries on.
 */
export class TableRuntime {
  state: RuntimeState;
  /** Called after every change; the server pushes fresh views and saves a snapshot. */
  onChange: () => void = () => {};
  /** Called with each finished hand, for hand history storage. */
  onHandFinished: (record: HandRecord) => void = () => {};
  /**
   * The players whose latest buy-in and cash-out totals haven't gone in the public record yet: they changed as a hand
   * ended, and wait until spectators on a delay see it end (#471). The app sets this; seated players' ledger checks
   * wait for those rows.
   */
  ledgerWaiting: () => ReadonlySet<PlayerId> = () => new Set();
  /** Called with each new log or chat line, to keep them all: the state keeps only the latest few. */
  onLine: (line: TableLine) => void = () => {};
  /**
   * For someone watching on a delay (#435): what their view shows, or null when they see the table live. app.ts keeps
   * the delayed feed and replaces this when it attaches the table. Without it (unit tests), anyone unseated and not
   * staff at a table with a delay is shown the live seats, as they are now, with the delay's clocks.
   */
  shownTo: (playerId: PlayerId) => ShownTable | null = (playerId) => {
    const delayMs = this.settings.spectators.delaySeconds * 1000;
    if (delayMs <= 0 || this.seatOf(playerId) || this.isStaff(playerId)) return null;
    const offers = this.state.offers ?? [];
    const offer = offers.find((o) => o.playerId === playerId)?.seat;
    const held = offers.filter((o) => o.playerId !== playerId).map((o) => o.seat);
    return { seats: this.state.seats.map((x) => x?.playerId ?? null), at: this.clock.now(), behindMs: delayMs, showsNowInMs: delayMs, held, ...(offer === undefined ? {} : { offer }) };
  };

  private readonly clock: Clock;
  private readonly rng: Rng;
  private readonly fairLeadMs: number;
  private readonly fairStopRevealMs: number;
  readonly tournament: TournamentHooks | null;
  private readonly logError: (message: string, err?: unknown) => void;
  private readonly connections = new Map<PlayerId, number>();
  /** Names people go by before they sit (their session name), for chat. Set by the server. */
  readonly guestNames = new Map<PlayerId, string>();
  private readonly offlineSince = new Map<PlayerId, number>();
  /** When this runtime came up: players it has never seen get their grace from here. */
  private readonly upSince: number;
  private timers: Record<TimerKey, unknown> = { turn: null, next: null, rit: null, upkeep: null, bot: null, reveal: null, pick: null };
  /** Hands the table to someone else when the host has been gone a while. */
  private hostTimer: unknown = null;
  /** The next deal was put back to wait for a connected player's seed (fairReadyAt); it may come forward when it arrives. */
  private seedWait = false;
  /**
   * Players a tournament has just put at this table, and how long the next deal waits for each one's seed whether or
   * not their browser has got here yet (#526): placed by the event, not by their own click, they are still on the lobby
   * page or at their old table. Kept in memory only, and cleared at the deal.
   */
  private readonly seedGrace = new Map<PlayerId, number>();
  /**
   * The coach tip for one turn, so asking again (or from another tab) costs nothing, even while it is still being
   * worked out. Never saved.
   */
  private tipCache: { key: string; playerId: PlayerId; tip: Promise<CoachTip> } | null = null;
  private readonly tips: TipWorker;
  /** Why the last tournament deal failed: the table retries on every poke, so each reason is logged once. */
  private dealFailure: string | null = null;
  /**
   * Stops the host has lifted lately, oldest first, as they stood before the game went on. A spectator on a delay
   * sees the table as it was up to the longest delay ago, so their reveal times come from these (fairAsOf) and don't
   * move when the game starts again live (#435). Kept in memory only: a restart starts the delayed feed afresh too.
   */
  private fairLifts: { through: number; at: number; liftedAt: number; revealedBefore: number }[] = [];
  /**
   * Who added each bot that has left in the last few minutes, so its owner watching on a delay, still shown it, is
   * answered as if it were here (goneOwnBotShown, #435). In memory only, like the delayed feed.
   */
  private goneBots = new Map<PlayerId, { ownerId: PlayerId; at: number }>();
  /** When each seat last had someone in it, as this server saw it (see takenSince). */
  private seatTakenAt: number[] = [];
  /**
   * Who left as hand `handNumber` ended because they had said they would before the result (leaveAfterHand: they
   * stood up, were removed, or had their seat released while offline). While that hand's runout is dealt out,
   * Dealer's choice can count them as gone (comingCount): that gives nothing away. Never saved: after a restart they
   * are counted like the runout's other players until it has been shown.
   */
  private leftAfterHand: { handNumber: number; players: Set<PlayerId> } | null = null;
  /** Dealer's choice: the Pick chip and the pick clock (choice.ts). */
  readonly choice: DealersChoice;

  constructor(state: RuntimeState, deps: RuntimeDeps = {}) {
    this.state = state;
    this.clock = deps.clock ?? systemClock;
    this.rng = deps.rng ?? cryptoRng;
    this.fairLeadMs = deps.fairLeadMs ?? 0;
    this.fairStopRevealMs = deps.fairStopRevealMs ?? FAIR_STOP_REVEAL_MS;
    this.tournament = deps.tournament ?? null;
    this.logError = deps.log ?? ((m, e) => console.error(m, e ?? ''));
    this.tips = deps.tips ?? inThreadTips;
    this.upSince = this.clock.now();
    this.choice = new DealersChoice({
      state,
      now: () => this.clock.now(),
      rng: (n) => this.rng(n),
      isBot: (id) => this.isBot(id),
      canPick: (seat) => this.canPick(seat),
      tableCount: () => this.tableCount(),
      seatRoom: () => this.seatRoom(null),
      comingCount: (next) => this.comingCount(next),
      log: (text) => this.log(text),
    });
    // Dealer's choice: a snapshot from before #421 can have the first hand's button on the empty seat of a first chooser
    // who picked and left. It goes on to the next player round, as a leaver's does now, so whoever sits there doesn't
    // take it; at a new table nobody is left at, it starts afresh, without waiting out the old pick clock.
    const c = state.choice;
    if (c && c.firstButton !== null && !state.seats[c.firstButton]) {
      const next = this.seatedFrom(c.firstButton);
      if (next) c.firstButton = next.seat;
      else this.freshChoice();
    }
    // Older snapshots could queue spectators seeing every card for the next hand. It now applies at once and only
    // between hands, so a queued "on" is dropped (the host turns it on again, announced) and a queued "off" applies now.
    const queued = state.pendingSettings?.spectators;
    if (queued && 'seeAllCards' in queued) {
      if (queued.seeAllCards === false) state.settings = { ...state.settings, spectators: { ...state.settings.spectators, seeAllCards: false } };
      delete queued.seeAllCards;
      if (!Object.keys(queued).length) delete state.pendingSettings!.spectators;
      if (!Object.keys(state.pendingSettings!).length) state.pendingSettings = null;
    }
  }

  static create(args: { id?: string; hostId: PlayerId; hostName?: string; settings: TableSettings }, deps: RuntimeDeps = {}) {
    const clock = deps.clock ?? systemClock;
    const settings = parseSettings(args.settings);
    const state: RuntimeState = {
      version: RUNTIME_VERSION,
      id: args.id ?? randomUUID().slice(0, 10),
      hostId: args.hostId,
      createdAt: clock.now(),
      settings,
      pendingSettings: null,
      settingsLog: [],
      seats: Array.from({ length: settings.table.maxSeats }, () => null),
      requests: [],
      ledger: {},
      departures: {},
      started: false,
      stopAfterHand: false,
      paused: false,
      pausedLeft: null,
      handNumber: 0,
      hand: null,
      handStartedAt: null,
      positions: null,
      turn: null,
      nextHandAt: null,
      ritDeadline: null,
      level: { index: 0, elapsedMs: 0, runningSince: null, hands: 0 },
      rotation: { step: 0, hands: 0, orbits: 0, anchor: null },
      chat: [],
      log: [],
      history: [],
      realGame: false,
      // On from the start: everyone who sits agrees first, so there's nobody to warn (at 0).
      seeAll: spectatorsSeeCards(settings) ? { since: 0, at: 0 } : null,
    };
    return new TableRuntime(state, deps);
  }

  /** Re-arms clocks after construction from a snapshot. */
  resume() {
    // A crash can lose the save made after the last deal; a fresh seed keeps a restart from dealing that deck again.
    if (this.state.fair) {
      this.state.fair.next = this.newServerSeed();
      this.state.fair.clientSeeds = {};
    }
    this.restartClocks();
    this.giveBotsLooks();
    this.watchHost();
    this.sync();
  }

  /**
   * Nobody could act while the server was down (a deploy or a crash), and the clocks saved with the table kept
   * running in the meantime: the player to act gets a fresh decision clock, and an open run-it-twice vote a fresh
   * vote clock, instead of being timed out the moment the table comes back. A paused game keeps its time left.
   * resume() does this; a tournament also does it as each table is loaded, since its catch-up runs before resume().
   */
  restartClocks() {
    const s = this.state;
    const hand = s.hand;
    this.choice.restart();
    if (s.paused || !hand || hand.phase === 'complete') return;
    if (s.turn) s.turn = this.newTurn(s.turn.key, s.turn.seat);
    if (hand.phase === 'rit-vote' && s.ritDeadline !== null) s.ritDeadline = this.clock.now() + RIT_VOTE_SECONDS * 1000;
  }

  dispose() {
    for (const key of TIMER_KEYS) this.clearTimer(key);
    this.clock.clearTimeout(this.hostTimer);
    this.hostTimer = null;
  }

  get settings() {
    return this.state.settings;
  }

  get isTournament() {
    return this.state.settings.table.mode === 'tournament';
  }

  isHost(playerId: PlayerId) {
    return playerId === this.state.hostId;
  }

  /** The host, or a co-host the host gave this power. */
  can(playerId: PlayerId, power: HostPower) {
    return hasPower(this.staff(), playerId, power);
  }

  /** The host or any co-host. */
  isStaff(playerId: PlayerId) {
    return isStaff(this.staff(), playerId);
  }

  powersOf(playerId: PlayerId): HostPower[] {
    return powersOf(this.staff(), playerId);
  }

  private staff() {
    return { hostId: this.state.hostId, coHosts: this.state.coHosts };
  }

  seatOf(playerId: PlayerId): SeatState | null {
    return this.state.seats.find((s) => s?.playerId === playerId) ?? null;
  }

  /**
   * Hand-history downloads are closed to this person for now (no live HUDs):
   * while the game runs, for anyone seated, and for anyone who hasn't played
   * here, and in a tournament for anyone still in the event. This hides the
   * buttons and refuses the full log; the hands themselves still reach the
   * browser for replays and the Stats tab (see docs/FAIRNESS.md).
   * They open once you leave your seat or the game stops; the host and
   * co-hosts off their seat keep them, and a practice table nobody but bots has
   * played against you at never closes them. Replaying hands in the app is never closed.
   */
  recordsLocked(playerId: PlayerId): boolean {
    const s = this.state;
    const running = this.tournament ? !this.tournament.over?.() : s.started || this.handLive();
    if (!running) return false;
    // Practice against bots only (no hand here has had two people in it): a HUD on bots costs nobody anything.
    if (!this.tournament && !s.realGame) return false;
    // A tournament player moved to another table is still playing against this one's players.
    if (this.seatOf(playerId) || this.tournament?.stillPlaying?.(playerId)) return true;
    // A tournament's co-hosts are named in the lobby, so the event is asked as well as the table.
    if (this.isStaff(playerId) || this.tournament?.isStaff?.(playerId)) return false;
    return this.neverPlayedHere(playerId);
  }

  /** Never dealt a hand here and never sat down here: neither handNames nor the ledger has them. */
  neverPlayedHere(playerId: PlayerId): boolean {
    const s = this.state;
    return !(s.handNames && Object.hasOwn(s.handNames, playerId)) && !Object.hasOwn(s.ledger, playerId);
  }

  /** Bots are always there. */
  isOnline(playerId: PlayerId) {
    return this.isBot(playerId) || (this.connections.get(playerId) ?? 0) > 0;
  }

  isBot(playerId: PlayerId) {
    return !!this.state.bots && Object.hasOwn(this.state.bots, playerId);
  }

  botInfo(playerId: PlayerId): BotInfo | null {
    return this.isBot(playerId) ? this.state.bots![playerId] : null;
  }

  /**
   * The one person dealt into this hand against nothing but practice bots, for
   * coach tips and the bots' reasons, or null. It is decided from hand.seats,
   * the list dealt in at the start, which never changes during the hand, and
   * it fails closed: a bot the table has forgotten counts as a person, so does
   * anyone dealt in while away, and a table where two people have been dealt
   * into a hand (realGame) never gets tips again, so nobody gets help at a
   * table where people play each other. It does not keep chips won from bots
   * with help out of the ledger: those count when people settle up, as all
   * chips won from bots do. Membership of state.bots decides, never the 'bot-'
   * prefix: a person's id could start with it.
   */
  private soloPersonOf(hand: HandState): PlayerId | null {
    if (this.isTournament || this.state.realGame || hand.seats.length < 2) return null;
    const people = hand.seats.filter((x) => !this.isBot(x.playerId));
    return people.length === 1 ? people[0].playerId : null;
  }

  // ---------------------------------------------------------------- connections

  connect(playerId: PlayerId) {
    this.connections.set(playerId, (this.connections.get(playerId) ?? 0) + 1);
    this.offlineSince.delete(playerId);
    // Back before the hand ended: the seat release that was waiting for it is off.
    const seat = this.seatOf(playerId);
    if (seat?.released) {
      seat.leaveAfterHand = false;
      seat.released = false;
    }
    // The host back stops the handoff; anyone else arriving may be the one to take over.
    if (this.isHost(playerId) || this.hostTimer !== null) this.watchHost();
    this.sync();
  }

  disconnect(playerId: PlayerId) {
    const n = (this.connections.get(playerId) ?? 1) - 1;
    if (n > 0) {
      this.connections.set(playerId, n);
      return;
    }
    this.connections.delete(playerId);
    this.offlineSince.set(playerId, this.clock.now());
    if (this.isHost(playerId)) this.watchHost();
    this.sync();
  }

  // ---------------------------------------------------------------- seating

  requestSeat(playerId: PlayerId, input: { seat: number; name: string; stack: number; consent?: boolean }) {
    if (this.isTournament) throw new ActionError('the tournament seats players');
    // Nobody sits at a table where spectators see their cards without being told and agreeing.
    if (spectatorsSeeCards(this.settings) && !input.consent) throw new ActionError('spectators at this table see every hole card: agree to that to sit down');
    const name = cleanName(input.name);
    let { seat } = input;
    const { stack } = input;
    // A spectator on a delay is answered from the seats they are shown. Someone holding a seat offered from the
    // waitlist takes that seat, as below, once their view shows them that offer and they ask for it: before, the offer
    // would tell them it came free. An offer their view still shows after the live table let it go (a smaller table,
    // the seat given to someone else) is answered from the seats shown, so its Take it doesn't seat them in the seat
    // the live table offers now, or tell them it has gone.
    const offer = this.state.offers?.find((o) => o.playerId === playerId);
    const view = this.shownTo(playerId);
    const live = offer && view && seat === offer.seat && view.offer === offer.seat && offer.seat < view.seats.length && !view.seats[offer.seat] && !this.takenSince(offer.seat, view.at);
    const shown = live ? null : view;
    if (shown) seat = this.shownSeat(playerId, seat, stack, shown);
    else {
      if (!Number.isInteger(seat) || seat < 0 || seat >= this.state.seats.length) throw new ActionError('no such seat');
      if (this.seatOf(playerId)) throw new ActionError('you already have a seat');
      const offered = this.offers().find((o) => o.playerId === playerId);
      if (offered) seat = offered.seat;
      else if (this.settings.seating.randomSeats && !this.can(playerId, 'players')) {
        const open = this.openSeats(playerId);
        if (!open.length) throw new ActionError('every seat is taken');
        seat = open[this.rng(open.length)];
      }
      // Someone who needs the host's OK taking their waitlist offer only asks for the seat. Dealer's choice didn't count
      // the offer (tableCount), so the request waits while a smaller game is on, and the host's approval checks the room.
      this.checkSeatLive(playerId, seat, !(offered && this.needsApproval(playerId)));
      this.checkBuyIn(playerId, stack);
    }
    // A new request replaces your earlier one (which never holds a seat against you).
    this.state.requests = this.state.requests.filter((r) => !(r.playerId === playerId && r.kind === 'seat'));
    // Sitting (or asking to) takes you off the waitlist; an offered seat is yours now.
    this.leaveQueue(playerId);
    const request: SeatRequest = { id: randomUUID().slice(0, 8), kind: 'seat', playerId, name, seat, amount: stack, at: this.clock.now(), consent: !!input.consent };
    if (!this.settings.seating.requireApproval || this.can(playerId, 'approve')) {
      this.seatPlayer(request);
    } else {
      this.state.requests.push(request);
      this.log(`${name} asked for seat ${seat + 1} with ${this.money(stack)}`);
    }
    this.sync();
  }

  /** A seat against the live table: empty, nobody else waiting on it, not dropped or kept by a smaller table, room to sit. */
  private checkSeatLive(playerId: PlayerId, seat: number, room = true) {
    if (this.state.seats[seat]) throw new ActionError('that seat is taken');
    this.checkSeatFree(playerId, seat);
    this.checkSeatKept(seat, playerId);
    if (room) this.checkRoom(playerId);
  }

  /**
   * The seat a spectator on a delay gets (#435). Their view runs behind the table, so they are answered from the seats
   * it shows: an answer worked out against the live seats could tell them early that the live hand has ended (a
   * player leaving after it has gone, a smaller table has taken effect). Checks of their own come first; then the seat
   * against what they are shown; then anything the live table refuses gets one answer, the same whatever the reason.
   */
  private shownSeat(playerId: PlayerId, asked: number, stack: number, shown: ShownTable): number {
    // Someone who has just left live is still shown in their seat, so they hear what they heard before it.
    if (this.seatOf(playerId) || shown.seats.includes(playerId)) throw new ActionError('you already have a seat');
    this.checkBuyIn(playerId, stack);
    if (!Number.isInteger(asked) || asked < 0 || asked >= shown.seats.length) throw new ActionError('no such seat');
    const free = (i: number) => i < shown.seats.length && !shown.seats[i];
    let seat = asked;
    if (this.settings.seating.randomSeats && !this.can(playerId, 'players')) {
      if (!shown.seats.some((x) => !x)) throw new ActionError('every seat is taken');
      // Only a seat free both live and in their view: one they can see is free, that the live table can give.
      const open = this.openSeats(playerId).filter((i) => free(i) && !shown.held?.includes(i) && !this.takenSince(i, shown.at));
      if (!open.length) throw new ActionError(SEAT_CLOSED);
      seat = open[this.rng(open.length)];
    } else if (!free(seat)) throw new ActionError('that seat is taken');
    // Held in their view for someone else from the waitlist: closed, as when it is held live, though the live table
    // may have offered it to them since (the one it was held for has turned it down).
    if (shown.held?.includes(seat)) throw new ActionError(SEAT_CLOSED);
    // Someone has sat there live since the moment they are shown, though it may be free again: it stays closed until
    // their view gets there, or a yes now would tell them that player has gone.
    if (seat >= this.state.seats.length || this.takenSince(seat, shown.at)) throw new ActionError(SEAT_CLOSED);
    try {
      this.checkSeatLive(playerId, seat);
    } catch (e) {
      throw e instanceof ActionError ? new ActionError(SEAT_CLOSED) : e;
    }
    return seat;
  }

  cancelRequest(playerId: PlayerId) {
    this.state.requests = this.state.requests.filter((r) => r.playerId !== playerId);
    this.sync();
  }

  /** Approves a request; for a seat request the host may put the player in another open seat. */
  approve(by: PlayerId, requestId: string, seat?: number) {
    this.requirePower(by, 'approve');
    const r = this.state.requests.find((x) => x.id === requestId);
    if (!r) throw new ActionError('request not found');
    if (r.kind === 'seat') {
      if (this.seatOf(r.playerId)) throw new ActionError('already seated');
      this.checkRoom(r.playerId, by);
      // Asked before spectators could see every card: they haven't agreed to it, so they must ask again.
      if (spectatorsSeeCards(this.settings) && !r.consent && !this.botInfo(r.playerId)) {
        throw new ActionError(`${r.name} asked to sit before spectators could see every card; they need to ask again and agree to it`);
      }
      let target = seat ?? r.seat!;
      if (seat !== undefined) {
        if (!Number.isInteger(seat) || seat < 0 || seat >= this.state.seats.length) throw new ActionError('no such seat');
        if (this.state.seats[seat]) throw new ActionError('that seat is taken');
        this.checkSeatFree(r.playerId, seat);
        this.checkSeatKept(seat, r.playerId);
      } else if (target >= this.seatLimit() || (this.movers() > 0 && !this.state.seats[target] && !this.openSeats(r.playerId).includes(target))) {
        // The table is getting smaller and drops the seat they asked for: any open seat will do.
        const open = this.openSeats(r.playerId);
        if (!open.length) throw new ActionError('the table is getting smaller, and every seat it keeps is taken or kept for a player moving into it');
        target = open[this.rng(open.length)];
      } else if (this.state.seats[target]) {
        // Random seating: any open seat will do.
        const open = this.settings.seating.randomSeats ? this.openSeats(r.playerId) : [];
        if (!open.length) throw new ActionError('that seat has been taken');
        target = open[this.rng(open.length)];
      }
      this.state.requests = this.state.requests.filter((x) => x !== r);
      this.seatPlayer({ ...r, seat: target });
    } else {
      this.state.requests = this.state.requests.filter((x) => x !== r);
      this.addChips(r.playerId, r.amount, 'rebuy');
    }
    this.sync();
  }

  reject(by: PlayerId, requestId: string) {
    this.requirePower(by, 'approve');
    const r = this.state.requests.find((x) => x.id === requestId);
    this.state.requests = this.state.requests.filter((x) => x.id !== requestId);
    if (r) this.log(`${r.name}'s ${r.kind === 'seat' ? 'seat request' : 'rebuy'} was declined`);
    if (r) this.forgetBot(r.playerId);
    this.sync();
  }

  private checkBuyIn(playerId: PlayerId, stack: number) {
    if (!Number.isInteger(stack) || stack <= 0 || stack > MAX_CHIPS) throw new ActionError('the stack must be a positive whole number');
    const { minBuyIn, maxBuyIn, ratholeMinutes } = this.settings.seating;
    if (minBuyIn > 0 && stack < minBuyIn) throw new ActionError(`the minimum buy-in is ${this.money(minBuyIn)}`);
    if (maxBuyIn > 0 && stack > maxBuyIn) throw new ActionError(`the maximum buy-in is ${this.money(maxBuyIn)}`);
    const left = this.state.departures[playerId];
    if (ratholeMinutes > 0 && left && this.clock.now() - left.at < ratholeMinutes * 60_000 && stack < left.stack) {
      throw new ActionError(`you left with ${this.money(left.stack)} less than ${ratholeMinutes} ${ratholeMinutes === 1 ? 'minute' : 'minutes'} ago; come back with at least that`);
    }
  }

  /** A seat someone else is waiting on: held for a waitlisted player, or asked for and awaiting the host. */
  private checkSeatFree(playerId: PlayerId, seat: number) {
    // Browsers still show it taken (see revealSeats), whether or not its player busted or left.
    if (this.revealSeats().has(seat)) throw new ActionError('that seat is taken');
    const offer = this.offers().find((o) => o.seat === seat);
    if (offer && offer.playerId !== playerId) throw new ActionError(`that seat is being held for ${this.queueName(offer.playerId)} from the waitlist`);
    const asked = this.state.requests.find((r) => r.kind === 'seat' && r.seat === seat && r.playerId !== playerId);
    if (asked) throw new ActionError(`${asked.name} has asked for that seat`);
  }

  /**
   * Seats the table will still have at the next hand: a smaller table the host
   * asked for mid-hand drops the last seats then, and nobody may sit in them.
   */
  private seatLimit(): number {
    const next = this.state.pendingSettings?.table?.maxSeats;
    return typeof next === 'number' ? Math.min(next, this.state.seats.length) : this.state.seats.length;
  }

  /** Players sitting in seats a smaller table is about to drop: they move down into free seats when it does. */
  private movers(): number {
    const limit = this.seatLimit();
    // A player in an all-in runout still being dealt out counts where browsers still show them, bust or not (#437).
    const reveal = this.revealSeats();
    return this.state.seats.filter((x, i) => i >= limit && (x || reveal.has(i))).length;
  }

  /** `newcomer`: someone sitting down, who must not take a free seat a mover needs; null for a move. */
  private checkSeatKept(seat: number, newcomer: PlayerId | null) {
    const limit = this.seatLimit();
    if (seat >= limit) throw new ActionError(`the table is going down to ${limit} seats after this hand; pick seat ${limit} or lower`);
    // Tested on the kept seats themselves: openSeats is empty while a smaller Dealer's choice game has no room, which
    // checkRoom reports (or, for someone taking a waitlist offer as a seat request, lets wait).
    if (newcomer !== null && this.movers() > 0 && this.moverSeats(limit, this.movers()).includes(seat)) {
      const open = this.openSeats(newcomer);
      throw new ActionError(
        `the table is going down to ${limit} seats after this hand, and that seat is kept for a player moving into it${open.length ? `; seat ${open.map((i) => i + 1).join(', ')} is free` : ''}`,
      );
    }
  }

  /** Empty seats nobody else is waiting on. None while a smaller Dealer's choice game has every seat it can deal. */
  private openSeats(playerId: PlayerId | null = null): number[] {
    const room = this.seatRoom(playerId);
    if (room !== null && room <= 0) return [];
    const held = new Set([
      ...this.offers().filter((o) => o.playerId !== playerId).map((o) => o.seat),
      ...this.state.requests.filter((r) => r.kind === 'seat' && r.playerId !== playerId).map((r) => r.seat!),
    ]);
    const limit = this.seatLimit();
    const reveal = this.revealSeats();
    const open = this.state.seats.flatMap((x, i) => (x || held.has(i) || reveal.has(i) || i >= limit ? [] : [i]));
    // Players in the seats a smaller table drops need somewhere to go: the seats they will take
    // (see moveIntoKeptSeats) aren't open to anyone else.
    const kept = new Set(this.moverSeats(limit, this.movers()));
    return open.filter((i) => !kept.has(i));
  }

  /** Seats held for someone not yet sitting: waitlist offers and seat requests (not `except`'s own). */
  private heldSeats(except: PlayerId | null = null): number {
    const ids = new Set([...this.offers().map((o) => o.playerId), ...this.state.requests.filter((r) => r.kind === 'seat').map((r) => r.playerId)]);
    if (except !== null) ids.delete(except);
    const gone = this.goneInRunout();
    return [...ids].filter((id) => !this.seatOf(id) && !gone.has(id)).length;
  }

  /**
   * Dealer's choice counts these when checking a game fits: everyone sitting down, and anyone offered a seat from
   * the waitlist (counted offers). A seat request isn't counted, since only the host sees it; like the waitlist, it
   * waits while a smaller game is on (seatRoom counts it). Nor is an offer to someone who still needs the host's OK:
   * taking it only asks for the seat, so it counts as the request it becomes (#453). Otherwise a spectator the host
   * hasn't let sit could keep a smaller game off the menu by joining the waitlist.
   */
  private tableCount(): number {
    return this.seatedCount() + this.countedOffers(null);
  }

  /** The players offered a seat from the waitlist whom tableCount counts, not counting `except`. */
  private countedOffers(except: PlayerId | null): number {
    const ids = new Set(this.offers().map((o) => o.playerId));
    if (except !== null) ids.delete(except);
    const gone = this.goneInRunout();
    return [...ids].filter((id) => !this.seatOf(id) && !gone.has(id) && !this.needsApproval(id)).length;
  }

  /** Someone who can only ask for a seat: the table needs the host's OK and they can't give it themselves. */
  private needsApproval(playerId: PlayerId): boolean {
    return this.settings.seating.requireApproval && !this.can(playerId, 'approve');
  }

  /** Everyone sitting down, and anyone who busted or left in an all-in runout browsers are still dealing out. */
  private seatedCount(): number {
    return this.state.seats.filter(Boolean).length + this.goneInRunout().size;
  }

  /**
   * The players in the last hand who busted or left, while browsers still deal out its all-in runout and show them
   * seated. Counted as sitting down until then (seatedCount), and only that way: an offer or a seat request one of
   * them makes meanwhile doesn't count them again.
   */
  private goneInRunout(): Set<PlayerId> {
    const last = this.state.history.at(-1);
    if (!last || !this.revealSeats().size) return new Set();
    return new Set(last.hand.seats.map((hs) => hs.playerId).filter((id) => !this.seatOf(id)));
  }

  /**
   * Dealer's choice: tableCount once the host's change waiting for the next hand (`next`) applies, as the table will
   * be when a missed pick is dealt (#459). The deal applies the change before the pick clock starts, and upkeep then
   * offers the seats a bigger table opens to the waitlist: one for each online player waiting without an offer, while
   * there are free seats nobody holds and the game being played has room, in queue order. As in tableCount, an offer to
   * someone who still needs the host's OK isn't counted, though it takes a seat. Players leaving after this hand are
   * gone by then, and their seats are offered too. (The waitlist itself is switched at once, never with the next hand; a
   * smaller table has already let go of offers in the seats it drops.) While an all-in runout is still being dealt
   * out, its players' seats stay taken, as tableCount still counts them (revealSeats): the answer doesn't change with
   * whether one of them busted. Only those who said before the result that they were leaving count as gone then,
   * and one of them who has asked for a seat again since counts as holding it. Anyone in the runout who has since
   * sat down elsewhere, or been offered or asked for another seat, leaves their seat in it free, and counts once where
   * they are now, if tableCount will count them there.
   */
  private comingCount(next: TableSettings): number {
    const s = this.state;
    const count = this.tableCount();
    if (!next.seating.waitlist || next.table.maxSeats <= s.seats.length) return count;
    const reveal = this.revealSeats();
    const last = s.history.at(-1);
    const left = this.leftAfterHand;
    const gone = reveal.size && last && left?.handNumber === last.handNumber ? last.hand.seats.filter((hs) => left.players.has(hs.playerId) && !this.seatOf(hs.playerId)) : [];
    const leaving = new Set([...s.seats.flatMap((x, i) => (x?.leaveAfterHand ? [i] : [])), ...gone.map((hs) => hs.seat)]);
    const offered = new Set(this.offers().map((o) => o.playerId));
    const requested = new Set(s.requests.filter((r) => r.kind === 'seat').map((r) => r.playerId));
    // A runout seat whose player has since sat down in another seat, or been offered or asked for one, is free once
    // the runout has been dealt out.
    const movedOn = new Set(
      reveal.size && last
        ? last.hand.seats.filter((hs) => s.seats[hs.seat]?.playerId !== hs.playerId && (this.seatOf(hs.playerId) || offered.has(hs.playerId) || requested.has(hs.playerId))).map((hs) => hs.seat)
        : [],
    );
    const held = new Set([
      ...this.offers().map((o) => o.seat),
      ...s.requests.filter((r) => r.kind === 'seat').map((r) => r.seat!),
      ...[...reveal].filter((i) => !leaving.has(i) && !movedOn.has(i)),
    ]);
    let open = 0;
    for (let i = 0; i < next.table.maxSeats; i++) if ((!s.seats[i] || leaving.has(i)) && !held.has(i)) open++;
    const waiting = this.queue().filter((w) => !offered.has(w.playerId) && this.isOnline(w.playerId));
    // A leaver gone in the runout who has since been offered a seat, or asked for one, holds it once the runout has
    // been dealt out: tableCount counts their offer then, if it counts, and seatRoom takes their hold off the room.
    // Until then goneInRunout hides both, and counts them as sitting down instead.
    const back = gone.filter((hs) => offered.has(hs.playerId) && !this.needsApproval(hs.playerId)).length;
    const holding = gone.filter((hs) => offered.has(hs.playerId) || requested.has(hs.playerId)).length;
    // Anyone else in the runout who has stood up since and holds only what tableCount won't count once it is over (a
    // seat request, or an offer while they need the host's OK) counts as gone too. A bot never holds either, so this
    // doesn't depend on whether one busted.
    const leavers = new Set(gone.map((hs) => hs.playerId));
    const stray =
      reveal.size && last
        ? last.hand.seats.filter((hs) => !leavers.has(hs.playerId) && !this.seatOf(hs.playerId) && (requested.has(hs.playerId) || offered.has(hs.playerId)) && !(offered.has(hs.playerId) && !this.needsApproval(hs.playerId))).length
        : 0;
    // Leavers count toward the room the game being played leaves (seatRoom) until they go.
    const room = this.seatRoom(null);
    const fill = Math.max(0, Math.min(open, waiting.length, room === null ? Infinity : room + leaving.size - holding));
    // Seats are offered in queue order, and one offered to someone who still needs the host's OK isn't counted (#453).
    return count - leaving.size + back - stray + waiting.slice(0, fill).filter((w) => !this.needsApproval(w.playerId)).length;
  }

  /**
   * Dealer's choice: how many more people may sit (or be promised a seat) while a smaller game is picked or played,
   * not counting `playerId`'s own held seat. Someone taking a seat held for them (a waitlist offer, or a seat request
   * the host approves) counts only the other counted waitlist offers, as the check that the game fits did
   * (tableCount): seat requests, and offers to people who still need the host's OK, wait, so they can't take the room
   * the game was picked with. Null when there is no limit.
   */
  private seatRoom(playerId: PlayerId | null): number | null {
    const cap = this.isTournament ? null : this.choice.seatCap();
    if (!cap) return null;
    const holds = playerId !== null && (this.offers().some((o) => o.playerId === playerId) || this.state.requests.some((r) => r.kind === 'seat' && r.playerId === playerId));
    const others = holds ? this.countedOffers(playerId) : this.heldSeats(playerId);
    return cap.cap - this.seatedCount() - others;
  }

  /** `asker` gets the error: a spectator on the delay isn't told which game was picked before their view shows it. */
  private checkRoom(playerId: PlayerId | null, asker: PlayerId | null = playerId) {
    const room = this.seatRoom(playerId);
    if (room === null || room > 0) return;
    if (asker !== null && this.shownTo(asker) !== null) throw new ActionError(SEAT_CLOSED);
    const cap = this.choice.seatCap()!;
    throw new ActionError(`${gameTitle(cap.gameId, cap.betting)} seats at most ${cap.cap} players, so the other seats are closed until the next game`);
  }

  /** Dealer's choice: who may pick the next game. Seated, playing, with chips (bots rebuy) and not gone. */
  private canPick(seat: SeatState): boolean {
    if (seat.sittingOut || seat.leaveAfterHand) return false;
    if (seat.stack <= 0 && !this.isBot(seat.playerId)) return false;
    return this.isOnline(seat.playerId) || this.offlineFor(seat) <= this.state.settings.seating.offlineGraceSeconds * 1000;
  }

  /**
   * Dealer's choice: the chooser picks the next game from the menu. `handNumber` is the hand they saw, and
   * `gameId`/`betting` the game they tapped, so a pick sent just before the hand or the menu changed is refused.
   */
  chooseGame(playerId: PlayerId, input: { index: number; handNumber?: number; gameId?: string; betting?: BettingKind }) {
    if (this.isTournament) throw new ActionError("tournaments don't play Dealer's choice");
    // Only a seated player can hold the chip. Refused first, as liveHandFor does, so a spectator on the delay can't
    // learn from the other answers when each live hand ends or a game is picked.
    if (!this.seatOf(playerId)) throw new ActionError("it isn't your pick");
    if (input.handNumber !== undefined && input.handNumber !== this.state.handNumber) throw new ActionError('that pick was for an earlier hand');
    const asked = input.gameId !== undefined && input.betting !== undefined ? { gameId: input.gameId, betting: input.betting } : undefined;
    const why = this.choice.pick(playerId, input.index, asked);
    if (why) throw new ActionError(why);
    this.sync();
  }

  /**
   * The free seats the players in a smaller table's dropped seats will move into: the highest
   * seats nobody is waiting on, then held ones if there aren't enough.
   */
  private moverSeats(limit: number, count: number, moving = false): number[] {
    if (count <= 0) return [];
    const held = new Set([...this.offers().map((o) => o.seat), ...this.state.requests.filter((r) => r.kind === 'seat').map((r) => r.seat!)]);
    // The seat of a player in an all-in runout still being dealt out isn't free yet, bust or not (#437), except to
    // players actually moving now, who must not be left without a seat.
    const reveal = moving ? new Set<number>() : this.revealSeats();
    const free = this.state.seats.slice(0, limit).flatMap((x, i) => (x || reveal.has(i) ? [] : [i])).reverse();
    return [...free.filter((i) => !held.has(i)), ...free.filter((i) => held.has(i))].slice(0, count);
  }

  private queue(): WaitlistEntry[] {
    return (this.state.waitlist ??= []);
  }

  private offers() {
    return (this.state.offers ??= []);
  }

  private queueName(playerId: PlayerId) {
    return this.state.waitlist?.find((w) => w.playerId === playerId)?.name ?? this.nameOf(playerId);
  }

  /** Takes a player off the waitlist and lets go of any seat held for them. */
  private leaveQueue(playerId: PlayerId) {
    if (this.state.waitlist?.some((w) => w.playerId === playerId)) this.state.waitlist = this.state.waitlist.filter((w) => w.playerId !== playerId);
    if (this.state.offers?.some((o) => o.playerId === playerId)) this.state.offers = this.state.offers.filter((o) => o.playerId !== playerId);
  }

  /** Join a cash table's waitlist, with the buy-in to sit with when a seat comes up. */
  joinWaitlist(playerId: PlayerId, input: { name: string; stack: number }) {
    if (this.isTournament) throw new ActionError('the tournament seats players');
    if (!this.settings.seating.waitlist) throw new ActionError('this table has no waitlist');
    const name = cleanName(input.name);
    if (this.seatOf(playerId)) throw new ActionError('you already have a seat');
    if (this.queue().some((w) => w.playerId === playerId)) throw new ActionError("you're already on the waitlist");
    if (this.state.requests.some((r) => r.playerId === playerId && r.kind === 'seat')) throw new ActionError('you have already asked for a seat');
    // Queued even when a seat is free: upkeep offers it straight away (a seat someone had in an all-in runout once the
    // runout has been dealt out, see revealSeats). Refusing would tell someone pressing "Join the waitlist" during the
    // runout that a player in it had busted and left before the cards were out (#437). The browser also holds back any
    // offer made since the result until the result shows (holdBack in runout.ts), in case its runout ends a little
    // later than the server's.
    this.checkBuyIn(playerId, input.stack);
    this.queue().push({ playerId, name, stack: input.stack, at: this.clock.now() });
    this.log(`${name} joined the waitlist`);
    this.sync();
  }

  leaveWaitlist(playerId: PlayerId) {
    const entry = this.state.waitlist?.find((w) => w.playerId === playerId);
    if (!entry) return;
    this.leaveQueue(playerId);
    this.log(`${entry.name} left the waitlist`);
    this.sync();
  }

  /** Turns down a held seat: off the waitlist, and the seat goes to the next person. */
  declineOffer(playerId: PlayerId) {
    this.leaveWaitlist(playerId);
  }

  private seatPlayer(r: SeatRequest) {
    const { settings } = this;
    // Dealer's choice: a Pick chip left on an empty seat (everyone had left the table) is the first seated player's
    // round from it, before this one sits; at an empty table, this one's. So someone who sits down in that seat later
    // doesn't take it from a player already waiting (D33).
    const c = this.state.choice;
    const holder = c && !this.state.seats[c.chip] ? this.seatedFrom(c.chip) : undefined;
    this.state.seats[r.seat!] = {
      seat: r.seat!,
      playerId: r.playerId,
      name: r.name,
      stack: r.amount,
      sittingOut: false,
      sitOutReason: null,
      // Before anyone has played there is nothing to post for.
      isNew: this.activePlayers().length >= 2 && this.state.handNumber > 0,
      missedSmallBlind: false,
      missedBigBlind: false,
      waitForBigBlind: false,
      straddle: false,
      timeouts: 0,
      timeBank: settings.timing.timeBankSeconds,
      handsSinceRefill: 0,
      leaveAfterHand: false,
      pendingChips: 0,
      pendingStack: null,
    };
    const row = this.state.ledger[r.playerId];
    if (row) {
      row.buyIn += r.amount;
      row.name = r.name;
    } else {
      const bot = this.botInfo(r.playerId);
      this.state.ledger[r.playerId] = { playerId: r.playerId, name: r.name, buyIn: r.amount, cashOut: 0, ...(bot ? { bot: true as const, owner: bot.ownerName, look: bot.look } : {}) };
    }
    delete this.state.departures[r.playerId];
    if (c && holder !== undefined) c.chip = holder?.seat ?? r.seat!;
    const bot = this.botInfo(r.playerId);
    this.log(`${bot ? `${bot.ownerName}'s practice bot ` : ''}${r.name} sat down in seat ${r.seat! + 1} with ${this.money(r.amount)}`);
    if (!bot) this.giveWayTo(r.name);
  }

  /**
   * A person who sits down keeps their name; a bot that has it (here, waiting, or gone
   * but still in the ledger) takes another, so nobody gets mixed up. Only on sitting
   * down, so asking for a seat never renames anyone's bot.
   */
  private giveWayTo(name: string) {
    const bots = new Set([...Object.keys(this.state.bots ?? {}), ...Object.values(this.state.ledger).flatMap((row) => (row.bot ? [row.playerId] : []))]);
    for (const id of bots) {
      const botName = this.seatOf(id)?.name ?? this.state.requests.find((r) => r.playerId === id)?.name ?? this.state.ledger[id]?.name;
      if (botName?.toLowerCase() === name.toLowerCase()) this.relookBot(id);
    }
  }

  /** Leave the table: folds a live hand now, or with `afterHand` plays it out first. */
  stand(playerId: PlayerId, opts: { afterHand?: boolean } = {}) {
    // The director would keep them seated with chips the table no longer has.
    if (this.isTournament) throw new ActionError('leave through the tournament');
    const seat = this.seatOf(playerId);
    if (!seat) return;
    if (this.inHand(playerId)) {
      seat.leaveAfterHand = true;
      if (!opts.afterHand) this.leaveHand(playerId);
    } else {
      this.removeSeat(seat);
    }
    this.sync();
  }

  private removeSeat(seat: SeatState) {
    this.nitLeaves(seat.playerId);
    const row = this.state.ledger[seat.playerId];
    const stack = seat.stack + seat.pendingChips;
    if (row) row.cashOut += stack;
    this.state.departures[seat.playerId] = { stack, at: this.clock.now() };
    this.state.seats[seat.seat] = null;
    // Dealer's choice: leaving gives up the Pick chip. It goes on to the next player round from the seat, who would
    // pick in their place anyway, so whoever sits down there later, or a bot the host adds, doesn't take it (D33). With
    // nobody left it waits for the first to sit down (seatPlayer). At a new table the first hand's button goes the same
    // way, whether or not they still had the chip. A new table that everyone leaves before its first hand starts
    // afresh: the next deal draws a new first chooser, with a fresh clock as soon as two are seated.
    const c = this.state.choice;
    if (c && c.firstButton !== null && !this.state.seats.some(Boolean)) this.freshChoice();
    else if (c && (c.chip === seat.seat || c.firstButton === seat.seat)) {
      const next = this.seatedFrom(seat.seat);
      if (c.firstButton === seat.seat) c.firstButton = next?.seat ?? null;
      if (c.chip === seat.seat && next) c.chip = next.seat;
    }
    // A rebuy they asked for has nobody to go to now.
    this.state.requests = this.state.requests.filter((r) => r.playerId !== seat.playerId);
    this.log(`${seat.name} left the table with ${this.money(stack)}`);
    this.forgetBot(seat.playerId);
  }

  /** Has chips to sit back in with: some in front of them, or some on the way after this hand. The view shows the seat bar's I'm back by this. */
  canSitIn(playerId: PlayerId): boolean {
    const seat = this.seatOf(playerId);
    return !!seat && (seat.stack + seat.pendingChips > 0 || seat.pendingStack !== null);
  }

  sitOut(playerId: PlayerId, value: boolean) {
    const seat = this.seatOf(playerId);
    if (!seat) throw new ActionError('you are not seated');
    if (!value && !this.canSitIn(playerId)) throw new ActionError('rebuy before sitting back in');
    seat.sittingOut = value;
    seat.sitOutReason = value ? 'player' : null;
    if (!value) seat.timeouts = 0;
    this.sync();
  }

  setPreferences(playerId: PlayerId, prefs: { waitForBigBlind?: boolean; straddle?: boolean; nitGame?: boolean; mood?: string | null }) {
    const seat = this.seatOf(playerId);
    if (!seat) throw new ActionError('you are not seated');
    if (prefs.mood !== undefined) seat.mood = cleanMood(prefs.mood);
    if (prefs.nitGame !== undefined) seat.nitOptIn = !!prefs.nitGame;
    if (prefs.waitForBigBlind !== undefined) seat.waitForBigBlind = !!prefs.waitForBigBlind;
    if (prefs.straddle !== undefined) seat.straddle = !!prefs.straddle;
    this.sync();
  }

  rebuy(playerId: PlayerId, amount: number) {
    if (this.isTournament) throw new ActionError('use the tournament rebuy');
    const seat = this.seatOf(playerId);
    if (!seat) throw new ActionError('you are not seated');
    if (!this.settings.seating.allowRebuys) throw new ActionError('rebuys are off at this table');
    if (!Number.isInteger(amount) || amount <= 0 || amount > MAX_CHIPS) throw new ActionError('the amount must be a positive whole number');
    const { maxBuyIn } = this.settings.seating;
    if (maxBuyIn > 0 && seat.stack + seat.pendingChips + amount > maxBuyIn) throw new ActionError(`you can have at most ${this.money(maxBuyIn)} in front of you`);
    if (this.settings.seating.rebuyRequiresApproval && !this.can(playerId, 'approve')) {
      this.state.requests = this.state.requests.filter((r) => !(r.playerId === playerId && r.kind === 'rebuy'));
      this.state.requests.push({ id: randomUUID().slice(0, 8), kind: 'rebuy', playerId, name: seat.name, seat: seat.seat, amount, at: this.clock.now() });
      this.log(`${seat.name} asked to add ${this.money(amount)}`);
    } else {
      this.addChips(playerId, amount, 'rebuy');
    }
    this.sync();
  }

  /** Adds chips now between hands, or queues them for the next hand. */
  private addChips(playerId: PlayerId, amount: number, why: 'rebuy' | 'host') {
    const seat = this.seatOf(playerId);
    if (!seat) throw new ActionError('that player is not seated');
    const row = this.state.ledger[playerId];
    if (row) row.buyIn += amount;
    if (this.inHand(playerId)) seat.pendingChips += amount;
    else {
      seat.stack += amount;
      if (seat.sitOutReason === 'busted') {
        seat.sittingOut = false;
        seat.sitOutReason = null;
      }
    }
    this.log(`${seat.name} ${why === 'rebuy' ? 'added' : 'was given'} ${this.money(amount)}`);
  }

  // ---------------------------------------------------------------- host controls

  private requireHost(by: PlayerId) {
    if (!this.isHost(by)) throw new ActionError('only the host can do that');
  }

  private requirePower(by: PlayerId, power: HostPower) {
    if (!this.can(by, power)) throw new ActionError(this.isStaff(by) ? "the host hasn't given you that power" : 'only the host can do that');
  }

  /** Co-hosts act on players, never on the host or another co-host. */
  private notTheHost(by: PlayerId, playerId: PlayerId) {
    if (by !== this.state.hostId && by !== playerId && this.isStaff(playerId)) throw new ActionError('only the host can do that to the host or a co-host');
  }

  /** The host names a co-host (or changes one's powers). Cash tables; tournaments have their own. */
  setCoHost(by: PlayerId, playerId: PlayerId, powers: unknown) {
    this.requireHost(by);
    if (this.isTournament) throw new ActionError('tournament co-hosts are set in the lobby');
    const was = this.state.coHosts?.some((c) => c.playerId === playerId);
    if (!was && !this.seatOf(playerId) && !this.isOnline(playerId)) throw new ActionError('that player is not at the table');
    if (this.isBot(playerId)) throw new ActionError("bots can't be co-hosts");
    this.state.coHosts = this.roles(() => withCoHost(this.staff(), { playerId, name: this.queueName(playerId), powers }));
    if (!was) this.log(`${this.nameOf(by)} made ${this.queueName(playerId)} a co-host`);
    this.sync();
  }

  /** The host removes a co-host, or a co-host steps down. */
  removeCoHost(by: PlayerId, playerId: PlayerId) {
    if (by !== playerId) this.requireHost(by);
    this.state.coHosts = this.roles(() => withoutCoHost(this.staff(), playerId));
    this.log(by === playerId ? `${this.queueName(playerId)} stepped down as co-host` : `${this.queueName(playerId)} is no longer a co-host`);
    this.sync();
  }

  private roles<T>(fn: () => T): T {
    try {
      return fn();
    } catch (e) {
      if (e instanceof RoleError) throw new ActionError(e.message);
      throw e;
    }
  }

  start(by: PlayerId) {
    this.requirePower(by, 'run');
    if (this.isTournament) throw new ActionError('the tournament starts this table');
    if (this.activePlayers().length < 2) throw new ActionError('need at least two players with chips');
    this.state.started = true;
    this.state.stopAfterHand = false;
    this.state.paused = false;
    this.state.pausedLeft = null;
    this.fairResumed();
    if (!this.state.hand || this.state.hand.phase === 'complete') this.state.nextHandAt = this.clock.now();
    this.log('The host started the game');
    this.sync();
  }

  /**
   * Throws unless `by` may delete this table for good: only the host of a cash
   * table nobody has played a real game at (see RuntimeState.realGame).
   */
  checkDeletable(by: PlayerId) {
    if (this.isTournament) throw new ActionError('tournament tables are kept with their tournament');
    if (!this.isHost(by)) throw new ActionError('only the host can delete the table');
    if (this.state.realGame || (this.handLive() && realGameHand(this.state.hand!.seats, (id) => !!this.botBadge(id)))) {
      throw new ActionError("people have played real hands here, so the table stays: everyone's records and the ledger depend on it. You can hide it from your profile instead.");
    }
  }

  /** Cash tables: no new hands after the current one. */
  stop(by: PlayerId) {
    this.requirePower(by, 'run');
    if (this.isTournament) throw new ActionError('the tournament runs this table');
    // Between hands the game stops now; otherwise after this hand.
    this.state.stopAfterHand = this.handLive();
    if (!this.handLive()) {
      this.state.started = false;
      this.revealHands();
    }
    this.state.nextHandAt = null;
    // Dealer's choice: the chooser's time doesn't run out while the game is stopped; Start gives a fresh clock.
    this.choice.hold();
    this.log(`${this.nameOf(by)} stopped the game`);
    this.sync();
  }

  // ------------------------------------------------------------ provably fair dealing (docs/FAIRNESS.md)

  /** The next hand's seed and who has sent a client seed for it; made on first use. */
  private fairState() {
    this.state.fair ??= { next: this.newServerSeed(), clientSeeds: {}, revealedThrough: 0, committedAt: this.clock.now() };
    return this.state.fair;
  }

  private newServerSeed() {
    const bytes = Array.from({ length: 32 }, () => this.rng(256));
    const serverSeed = bytes.map((b) => b.toString(16).padStart(2, '0')).join('');
    if (this.state.fair) this.state.fair.committedAt = this.clock.now();
    return { serverSeed, commit: commitmentOf(serverSeed) };
  }

  /** What everyone may see before the deal: the commitment to the next hand's server seed. */
  nextCommit(): string {
    return this.fairState().next.commit;
  }

  /** A seated player's browser adds its own randomness to the next hand, against the commitment it saw. */
  addClientSeed(playerId: PlayerId, input: { commit: unknown; seed: unknown }) {
    const f = this.fairState();
    if (!this.seatOf(playerId)) throw new ActionError('only seated players add to the shuffle');
    if (typeof input.seed !== 'string' || !SEED_RE.test(input.seed)) throw new ActionError('a seed is 16 to 64 hex characters');
    if (input.commit !== f.next.commit) throw new ActionError('that hand has already been dealt');
    f.clientSeeds[playerId] = input.seed;
    // The deal may have been waiting for this one.
    if (this.seedWait) this.sync();
  }

  /**
   * The earliest the next hand may be dealt: FAIR_LEAD_MS after its commitment appeared, or later, up to
   * FAIR_SEED_WAIT_MS, while a seated player who is connected (not a bot) hasn't sent a seed yet.
   * A player a tournament has just seated here (its first hand, a late entry, a move from another table) is waited
   * for as long, counted from when they were seated, even before their browser has opened this table.
   */
  private fairReadyAt(): number {
    const committedAt = this.state.fair?.committedAt ?? 0;
    const lead = committedAt + this.fairLeadMs;
    if (this.fairLeadMs === 0) return lead;
    const seeds = this.state.fair?.clientSeeds ?? {};
    const waiting = this.state.seats.some((x) => x && !this.isBot(x.playerId) && (this.connections.get(x.playerId) ?? 0) > 0 && !seeds[x.playerId]);
    let ready = waiting ? Math.max(lead, committedAt + FAIR_SEED_WAIT_MS) : lead;
    // Someone the tournament has just seated here gets the same wait from when they were seated, connected yet or not.
    for (const x of this.state.seats) {
      const until = x && !this.isBot(x.playerId) && !seeds[x.playerId] ? this.seedGrace.get(x.playerId) : undefined;
      if (until !== undefined) ready = Math.max(ready, until);
    }
    return ready;
  }

  /**
   * The hand's fairness record: the committed server seed plus the client
   * seeds of the players dealt in. The commitment stays the next one until the
   * hand has really started (fairDealt), so a deal that fails never spends one:
   * browsers warn about a commitment replaced without a hand dealt from it.
   */
  private fairDeal(dealtIn: PlayerId[]): HandFairness {
    const f = this.fairState();
    const { serverSeed, commit } = f.next;
    const clientSeeds = dealtIn.filter((p) => f.clientSeeds[p]).map((playerId) => ({ playerId, seed: f.clientSeeds[playerId] }));
    return { version: FAIR_VERSION, commit, serverSeed, clientSeeds, handSeed: handSeedOf(serverSeed, clientSeeds.map((c) => c.seed)) };
  }

  /** The hand is dealt: commit a new server seed for the hand after, so players have this whole hand to send theirs. */
  private fairDealt() {
    const f = this.fairState();
    f.next = this.newServerSeed();
    f.clientSeeds = {};
    this.seedGrace.clear();
  }

  /** The host stopped the game: every hand so far may be checked once it stays stopped FAIR_STOP_REVEAL_MS. */
  private revealHands() {
    const f = this.fairState();
    // Stopped again with nothing dealt since: the half hour still counts from the first stop.
    if (f.stopped && f.stopped.through >= this.state.handNumber) return;
    this.fairResumed();
    if (this.state.handNumber > f.revealedThrough) f.stopped = { through: this.state.handNumber, at: this.clock.now() };
  }

  /** The game goes on: hands the last stop has already opened stay open; the rest stay private. */
  private fairResumed() {
    const f = this.state.fair;
    if (!f?.stopped) return;
    const now = this.clock.now();
    // Kept while a spectator on a delay may still be shown the game stopped (see fairLifts).
    const shownSince = now - SETTINGS_LIMITS.spectatorDelaySeconds.max * 1000;
    this.fairLifts = [...this.fairLifts.filter((l) => l.liftedAt >= shownSince), { ...f.stopped, liftedAt: now, revealedBefore: f.revealedThrough }];
    if (now >= f.stopped.at + this.fairStopRevealMs) f.revealedThrough = Math.max(f.revealedThrough, f.stopped.through);
    delete f.stopped;
  }

  /** The stop and the hands opened as they stood at `asOf`: from before the first stop lifted since, if any (#435). */
  private fairAsOf(asOf: number): Pick<FairState, 'revealedThrough' | 'stopped'> | undefined {
    const lift = this.fairLifts.find((l) => l.liftedAt > asOf);
    return lift ? { revealedThrough: lift.revealedBefore, stopped: { through: lift.through, at: lift.at } } : this.state.fair;
  }

  /** When the hands the last stop covers open, while that's still to come. */
  private fairStopDue(): number | null {
    const stop = this.state.fair?.stopped;
    if (!stop) return null;
    const due = stop.at + this.fairStopRevealMs;
    return due > this.clock.now() ? due : null;
  }

  /** The highest hand number anyone may check now through a stop (12-hour reveals aside). Views send it so browsers fetch again. */
  fairOpenThrough(): number {
    const f = this.state.fair;
    if (!f) return 0;
    const stopOpen = f.stopped && this.clock.now() >= f.stopped.at + this.fairStopRevealMs ? f.stopped.through : 0;
    return Math.max(f.revealedThrough, stopOpen);
  }

  /**
   * When a finished hand's server seed may be shown (see fairRevealsAt). With `asOf`, as the table stood then: a stop
   * made later is left out, and one lifted later still counts (#435). Compare that answer with `asOf`, not now: a stop
   * lifted before its half hour was up still shows that half hour, and the live table keeps those hands private.
   */
  fairRevealsAt(handNumber: number, endedAt: number, asOf?: number): number {
    const fair = asOf === undefined ? this.state.fair : this.fairAsOf(asOf);
    return fairRevealsAt(fair, handNumber, endedAt, this.fairStopRevealMs, asOf);
  }

  fairRevealed(handNumber: number, endedAt: number): boolean {
    return this.now() >= this.fairRevealsAt(handNumber, endedAt);
  }

  /** The table's clock. */
  now(): number {
    return this.clock.now();
  }

  /** Deal now (when the next hand doesn't start by itself). */
  dealNext(by: PlayerId) {
    this.requirePower(by, 'run');
    if (this.isTournament) throw new ActionError('the tournament runs this table');
    if (this.handLive()) throw new ActionError('a hand is still being played');
    this.state.started = true;
    this.fairResumed();
    this.state.nextHandAt = this.clock.now();
    this.sync();
  }

  /** Cash tables: make the next hand a bomb pot (or take that back). */
  requestBombPot(by: PlayerId, value: boolean) {
    this.requirePower(by, 'run');
    if (this.isTournament) throw new ActionError('bomb pots are for cash games');
    const sg = this.sideGames();
    if (sg.bombPotNext === value) return;
    sg.bombPotNext = value;
    this.log(value ? 'The host made the next hand a bomb pot' : 'The host cancelled the bomb pot');
    this.sync();
  }

  /** Bomb pot counters; tables saved before they existed start fresh. */
  sideGames(): SideGameState {
    this.state.sideGames ??= { handsSinceBombPot: 0, bombPotNext: false };
    return this.state.sideGames;
  }

  /** Rake and the Nit game after a cash hand, once stacks are back on the seats. */
  private settleSideGames(hand: HandState) {
    const sg = this.sideGames();
    this.feeAndBounty(hand);

    const round = sg.nit;
    if (!round || !this.nitStillOn()) return;
    const seatOfPlayer = new Map(hand.seats.map((x) => [x.playerId, x.seat]));
    const inHand = round.holders.filter((id) => seatOfPlayer.has(id));
    const cleared = new Set(nitClears(hand, inHand.map((id) => seatOfPlayer.get(id)!)).map((seat) => hand.seats.find((x) => x.seat === seat)!.playerId));
    if (!cleared.size) return;
    round.holders = round.holders.filter((id) => !cleared.has(id));
    for (const id of cleared) this.log(`${this.nameOf(id)} is off the nit`);
    if (round.holders.length === 1) this.nitPays(round.holders[0], 'is the last nit');
  }

  /** A finished cash hand's house fee joins the fee total, and its 7-2 bounties go in the table log. */
  private feeAndBounty(hand: { events: HandState['events']; seats: { seat: number; playerId: PlayerId }[] }) {
    const sg = this.sideGames();
    const rake = hand.events.reduce((n, e) => n + (e.t === 'transfer' && e.kind === 'rake' ? e.amount : 0), 0);
    if (rake) sg.rakeTotal = (sg.rakeTotal ?? 0) + rake;
    this.logBounty(hand, 0);
  }

  /** A line in the table log for each 7-2 bounty paid, so the whole table sees it. */
  private logBounty(hand: { events: HandState['events']; seats: { seat: number; playerId: PlayerId }[] }, fromEvent: number) {
    const collected = new Map<number, number>();
    for (const e of hand.events.slice(fromEvent)) {
      if (e.t === 'transfer' && e.kind === 'bounty-72' && e.to !== 'house') collected.set(e.to, (collected.get(e.to) ?? 0) + e.amount);
    }
    for (const [seatNo, amount] of collected) {
      const playerId = hand.seats.find((x) => x.seat === seatNo)?.playerId;
      if (playerId && amount > 0) this.log(`${this.nameOf(playerId)} wins with 7-2 and collects ${this.money(amount)} in bounties`);
    }
  }

  /** Starts a Nit game round when enough opted-in players are dealt in. */
  private maybeStartNitRound(dealtIn: number[], bigBlind: number) {
    const sg = this.sideGames();
    const cfg = nitSchema.get(this.settings);
    if (!cfg.enabled) {
      if (sg.nit) this.log('The Nit game is off; the round is cancelled');
      sg.nit = null;
      return;
    }
    if (sg.nit) return;
    const players = dealtIn.map((n) => this.state.seats[n]!).filter((x) => x.nitOptIn).map((x) => x.playerId);
    if (players.length < cfg.minPlayers) return;
    const prize = cfg.prizeBigBlinds * bigBlind;
    sg.nit = { participants: players, holders: [...players], prize };
    this.log(`Nit game: ${players.length} players are in. The last one to win a pot pays ${this.money(prize)} to each of the others.`);
  }

  /** A participant leaves: a holder forfeits (pays everyone); anyone else just drops out. */
  private nitLeaves(playerId: PlayerId) {
    const round = this.state.sideGames?.nit;
    if (!round || !round.participants.includes(playerId) || !this.nitStillOn()) return;
    if (round.holders.includes(playerId)) {
      this.nitPays(playerId, 'left holding the nit');
      return;
    }
    round.participants = round.participants.filter((id) => id !== playerId);
    if (round.participants.length < 2) {
      this.sideGames().nit = null;
      this.log('The Nit game round ended: not enough players');
    }
  }

  /** Turning the Nit game off cancels a running round straight away, so nobody pays after that. */
  private nitStillOn(): boolean {
    const { pendingSettings } = this.state;
    // A change still waiting for the hand to end counts already.
    const settings = pendingSettings ? applyAtNextHand(this.settings, pendingSettings).settings : this.settings;
    if (nitSchema.get(settings).enabled) return true;
    if (this.state.sideGames?.nit) {
      this.sideGames().nit = null;
      this.log('The Nit game is off; the round is cancelled');
    }
    return false;
  }

  /**
   * The loser pays the full prize to every other participant and the round ends.
   * The prize is guaranteed, as PokerNow's escrow guarantees it: what their
   * stack can't cover is added to their buy-in, as chips brought from outside
   * and paid straight on, so settle-up collects it.
   */
  private nitPays(loserId: PlayerId, why: string) {
    const sg = this.sideGames();
    const round = sg.nit!;
    sg.nit = null;
    const loser = this.seatOf(loserId);
    if (!loser) return;
    const payees = round.participants.filter((id) => id !== loserId).flatMap((id) => this.seatOf(id) ?? []);
    const owed = round.prize * payees.length;
    const fromStack = Math.min(loser.stack, owed);
    const shortfall = owed - fromStack;
    loser.stack -= fromStack;
    if (shortfall > 0) this.ledgerEdit(loserId, shortfall);
    for (const to of payees) {
      // A payee in a live hand gets the chips when it ends, or finishing the hand would overwrite them.
      if (this.inHand(to.playerId)) to.pendingChips += round.prize;
      else to.stack += round.prize;
      if (to.sitOutReason === 'busted') {
        to.sittingOut = false;
        to.sitOutReason = null;
      }
    }
    if (loser.stack === 0 && loser.pendingChips === 0 && !loser.leaveAfterHand) {
      loser.sittingOut = true;
      loser.sitOutReason = 'busted';
    }
    const extra = shortfall > 0 ? ` (${this.money(shortfall)} of it added to their buy-in)` : '';
    this.log(`${this.nameOf(loserId)} ${why} and pays ${this.money(owed)} in all${extra} (Nit game)`);
  }

  pause(by: PlayerId, value: boolean) {
    this.requirePower(by, 'run');
    // Tournament tables hold through the director's gate when the tournament pauses.
    if (this.isTournament) throw new ActionError('pause the tournament from its lobby');
    this.setPaused(value);
  }

  /**
   * A tournament table after the server had been away (#493): every clock stops where it is, as in a pause, until
   * the tournament resumes play: at `resumeAt` at the latest, sooner when everyone is back or the host says so.
   */
  holdForOutage(resumeAt: number) {
    if (!this.isTournament) return;
    this.state.resumeAt = resumeAt;
    if (this.state.paused) this.sync();
    else this.setPaused(true);
  }

  /** Play resumes after holdForOutage; nothing for a table that wasn't held. */
  releaseOutageHold() {
    if (this.state.resumeAt == null) return;
    this.state.resumeAt = null;
    if (this.state.paused) this.setPaused(false);
    else this.sync();
  }

  /** Freezes every clock where it is; resuming gives back the same time. */
  setPaused(value: boolean) {
    const s = this.state;
    if (s.paused === value) return;
    const now = this.clock.now();
    if (value) {
      s.pausedLeft = {
        at: now,
        turn: s.turn?.deadline != null ? Math.max(RESUME_MIN_MS, s.turn.deadline - now) : null,
        nextHand: s.nextHandAt != null ? Math.max(0, s.nextHandAt - now) : null,
        rit: s.ritDeadline != null ? Math.max(RESUME_MIN_MS, s.ritDeadline - now) : null,
        pick: this.choice.pause(RESUME_MIN_MS),
      };
      if (s.level.runningSince !== null) {
        s.level.elapsedMs += now - s.level.runningSince;
        s.level.runningSince = null;
      }
      s.paused = true;
      this.log('Game paused');
    } else {
      const left = s.pausedLeft;
      if (left && s.turn && left.turn !== null) {
        // The turn started that much later too, so the clock's bar picks up where it stopped.
        if (s.turn.deadline !== null) s.turn.startedAt += now + left.turn - s.turn.deadline;
        s.turn.deadline = now + left.turn;
        // The bank starts where the extended deadline less the whole bank falls (it may still be ahead).
        const banked = s.seats[s.turn.seat];
        if (s.turn.bankFrom !== null) s.turn.bankFrom = banked ? s.turn.deadline - banked.timeBank * 1000 : now;
      }
      if (left?.nextHand != null) s.nextHandAt = now + left.nextHand;
      if (left?.rit != null && s.hand?.phase === 'rit-vote') s.ritDeadline = now + left.rit;
      this.choice.resume(left?.pick);
      s.pausedLeft = null;
      s.paused = false;
      for (const id of this.offlineSince.keys()) this.offlineSince.set(id, now);
      this.watchHost();
      if (s.settings.blindSchedule.enabled && s.handNumber > 0) s.level.runningSince = now;
      this.log('Game resumed');
    }
    this.sync();
  }

  /**
   * While paused: how far the clocks would move on if play resumed now. Views add it to
   * every deadline so the clocks show the time left and stand still.
   */
  pausedFor(now = this.clock.now()): number {
    const s = this.state;
    const left = s.paused ? s.pausedLeft : null;
    if (!left) return 0;
    // Snapshots from before the pause time was kept: the turn clock still tells it.
    const at = left.at ?? (s.turn?.deadline != null && left.turn !== null ? s.turn.deadline - left.turn : null);
    return at === null ? 0 : Math.max(0, now - at);
  }

  /** The run-it-twice vote's deadline as shown: while paused, what resuming now would give. */
  ritDeadlineShown(now = this.clock.now()): number | null {
    const s = this.state;
    if (s.paused && s.pausedLeft?.rit != null) return now + s.pausedLeft.rit;
    return s.ritDeadline;
  }

  /** Host edit: some fields apply now, the rest at the next hand. */
  updateSettings(by: PlayerId, patch: SettingsPatch) {
    this.requirePower(by, 'settings');
    if (this.isTournament) throw new ActionError('change tournament settings in its lobby');
    const s = this.state;
    const merged = s.pendingSettings ? mergePatches(s.pendingSettings, patch) : patch;
    let result;
    let target: TableSettings;
    try {
      // Validate the end result now so the host sees errors immediately.
      target = applyAtNextHand(s.settings, merged).settings;
      this.checkSettings(target);
      result = applyImmediate(s.settings, merged);
    } catch (e) {
      if (e instanceof SettingsError) throw new ActionError(e.issues.map((i) => `${i.path}: ${i.message}`).join('; '));
      throw e;
    }
    // A hand is played under the card visibility it was dealt with: nobody can open it up partway through.
    if (!spectatorsSeeCards(s.settings) && spectatorsSeeCards(target) && this.handLive()) {
      throw new ActionError('spectators can only be shown every hole card between hands; try again when this hand ends');
    }
    // Against what was already on its way, so a change queued earlier in the hand isn't announced again.
    const before = s.pendingSettings ? applyAtNextHand(s.settings, s.pendingSettings).settings : s.settings;
    for (const n of settingsNotices(before, target, this.nameOf(by), this.handLive())) {
      this.log(n.text);
      if (n.loud) this.dealerSays(n.text);
    }
    s.settings = result.settings;
    s.pendingSettings = result.deferred;
    this.trackSeeAll();
    const now = this.clock.now();
    if (result.diff.length) s.settingsLog.push({ at: now, by, when: 'now', changes: result.diff });
    if (result.deferred) {
      const later = applyAtNextHand(s.settings, result.deferred).diff;
      if (later.length) s.settingsLog.push({ at: now, by, when: 'next-hand', changes: later });
    }
    if (s.settingsLog.length > LOG_LIMIT) s.settingsLog.splice(0, s.settingsLog.length - LOG_LIMIT);
    // Between hands, queued changes can take effect straight away.
    if (!this.handLive()) this.applyPendingSettings();
    // Turning the Nit game off ends any round now, mid-hand or not.
    this.nitStillOn();
    this.sync();
  }

  /** Server-side checks the schema can't make: games exist, seats fit, mode fixed. */
  private checkSettings(next: TableSettings) {
    const cur = this.state.settings;
    if (next.table.mode !== cur.table.mode) throw new ActionError('a table cannot switch between cash and tournament');
    // Every amount here, the ledger and everyone's records are in the table's unit, so it stays the one the table was made with.
    if (next.stakes.centsMode !== cur.stakes.centsMode) throw new ActionError(cur.stakes.centsMode ? 'cash games are played in dollars and cents' : 'this table plays in chips; start a new table to play in dollars and cents');
    const seated = this.state.seats.filter(Boolean).length;
    // Dealer's choice keeps the table's seats: games that seat fewer are greyed out in the picker (D33). No game on
    // the menu may seat fewer than are sitting down.
    const menu = choiceMenu(next);
    if (menu) {
      const biggest = TableRuntime.menuBiggest(menu.games);
      if (seated > biggest.maxPlayers) {
        const extra = seated - biggest.maxPlayers;
        throw new ActionError(
          `No game on the menu seats ${seated}: the biggest, ${biggest.name}, seats at most ${biggest.maxPlayers}. ${extra} ${extra === 1 ? 'player needs' : 'players need'} to leave the table (or remove ${extra === 1 ? 'a bot' : 'some bots'}), or add a bigger game.`,
        );
      }
    }
    const specs = TableRuntime.gameSpecs(next);
    // The game with the fewest seats sets the size of the whole table, even in a mixed-game rotation.
    const tightest = specs.length ? specs.reduce((a, b) => (b.maxPlayers < a.maxPlayers ? b : a)) : null;
    if (tightest && seated > tightest.maxPlayers) {
      const extra = seated - tightest.maxPlayers;
      const which = specs.length > 1 ? `${tightest.name}, one of the games in the rotation,` : tightest.name;
      throw new ActionError(
        `${which} seats at most ${tightest.maxPlayers} players and ${seated} are sitting down. ${extra} ${extra === 1 ? 'player needs' : 'players need'} to leave the table (or remove ${extra === 1 ? 'a bot' : 'some bots'}) before you can switch.`,
      );
    }
    TableRuntime.checkGameSettings(next);
    // Fewer seats than people sitting: someone would have to go. Players in the seats that go move into free ones instead.
    if (next.table.maxSeats < seated) throw new ActionError(`${seated} players are sitting down, so the table needs at least ${seated} seats`);
  }

  /**
   * The checks on the settings alone, which a new table gets too (a preset can ask for anything): every game is
   * one there is, no game has fewer seats than the table, and a bomb pot game has a flop.
   */
  static checkGameSettings(next: TableSettings): void {
    for (const spec of TableRuntime.gameSpecs(next)) if (next.table.maxSeats > spec.maxPlayers) throw new ActionError(`${spec.name} seats at most ${spec.maxPlayers}`);
    const bombGame = bombPotSchema.get(next).gameId;
    if (bombGame) {
      let spec: GameSpec;
      try {
        spec = variants.get(bombGame).spec;
      } catch {
        throw new ActionError(`unknown bomb pot game ${bombGame}`);
      }
      if (spec.family !== 'flop' || spec.forcedBets !== 'blinds') throw new ActionError(`bomb pots need a game with a flop, not ${spec.name}`);
    }
    // Dealer's choice: the table has no more seats than the menu's biggest game.
    const menu = choiceMenu(next);
    if (menu) {
      // The table's own game is still dealt before the first pick at a table that was already playing, so it has to exist.
      try {
        variants.get(next.game.gameId);
      } catch {
        throw new ActionError(`unknown game ${next.game.gameId}`);
      }
      const biggest = TableRuntime.menuBiggest(menu.games);
      if (next.table.maxSeats > biggest.maxPlayers) throw new ActionError(`the biggest game on the menu, ${biggest.name}, seats at most ${biggest.maxPlayers}: lower the table to ${biggest.maxPlayers} seats or add a bigger game`);
    }
  }

  /**
   * The games the settings deal (the rotation's when it is on); a game there isn't is refused. None for Dealer's
   * choice: the table keeps its seats, and games that seat fewer are greyed out when picking (checkGameSettings
   * checks the menu).
   */
  private static gameSpecs(next: TableSettings): GameSpec[] {
    if (choiceMenu(next)) return [];
    const games = next.game.rotation.enabled ? next.game.rotation.steps.map((st) => st.gameId) : [next.game.gameId];
    return games.map((id) => {
      try {
        return variants.get(id).spec;
      } catch {
        throw new ActionError(`unknown game ${id}`);
      }
    });
  }

  /** Dealer's choice: the menu's biggest game. A game on the menu there isn't is refused. */
  private static menuBiggest(games: readonly { gameId: string }[]): GameSpec {
    const specs = games.map((g) => {
      try {
        return variants.get(g.gameId).spec;
      } catch {
        throw new ActionError(`unknown game ${g.gameId}`);
      }
    });
    return specs.reduce((a, b) => (b.maxPlayers > a.maxPlayers ? b : a));
  }

  private applyPendingSettings() {
    const s = this.state;
    if (!s.pendingSettings) return;
    const before = s.settings;
    s.settings = applyAtNextHand(s.settings, s.pendingSettings).settings;
    s.pendingSettings = null;
    this.trackSeeAll();
    const seats = s.settings.table.maxSeats;
    if (seats !== s.seats.length) {
      // The seat where the current game's orbit began goes with its player (moveIntoKeptSeats), so the orbit keeps
      // its length. An empty one stands for the next player round from it (the button reaches the seat as it
      // reaches them), so it follows that player: otherwise a mover sitting down there would end the orbit early.
      // If the button is on an empty seat in between, it has just gone past the start, so the orbit counts from there.
      const r = s.rotation;
      // Dealer's choice: the Pick chip goes with its player, as when the host moves them (D33). An empty seat holding
      // it stands for the next player round from it, who would pick anyway.
      const c = s.choice;
      const chip = this.chipBefore();
      if (r.anchor !== null && !s.seats[r.anchor]) {
        const n = s.seats.length;
        const round = Array.from({ length: n }, (_, i) => (r.anchor! + i) % n);
        const to = round.findIndex((i) => s.seats[i]);
        const passed = round.slice(0, to < 0 ? n : to);
        const button = s.positions?.button ?? null;
        r.anchor = button !== null && passed.includes(button) ? button : to < 0 ? null : round[to];
      }
      this.moveIntoKeptSeats(seats);
      // Nobody should be left in a dropped seat, but if someone is, they cash out rather than vanish with their chips.
      for (const seat of s.seats.slice(seats)) if (seat) this.removeSeat(seat);
      s.seats = Array.from({ length: seats }, (_, i) => s.seats[i] ?? null);
      this.chipAfter(chip);
      // The blinds move on from where they were, as after any hand; they start afresh only if one of them sat in a
      // seat that is gone (redrawing them anyway could give the last big blind the big blind again).
      const p = s.positions;
      if (p && [p.button, p.smallBlind, p.bigBlind].some((x) => x !== null && x >= seats)) s.positions = null;
      // With nobody to follow, or the blinds drawn afresh (which can't carry on an orbit), the orbit starts again
      // from the next button.
      if (r.anchor !== null && (r.anchor >= seats || !s.positions)) r.anchor = null;
      if (c && c.chip >= seats) c.chip = 0;
      if (c && c.firstButton !== null && c.firstButton >= seats) c.firstButton = null;
    }
    if (!before.blindSchedule.enabled && s.settings.blindSchedule.enabled) {
      s.level = { index: 0, elapsedMs: 0, runningSince: s.handNumber > 0 && !s.paused ? this.clock.now() : null, hands: 0 };
    }
    // Dealer's choice turned on: it starts afresh (D33), never with a pick left from before it was last turned off. At a
    // table already playing, the game it was dealing (a rotation's step, say) is the current game until the first pick.
    if (!choiceMenu(before) && choiceMenu(s.settings)) {
      s.choice = undefined;
      const rot = before.game.rotation;
      const step = rot.enabled && rot.steps.length ? rot.steps[s.rotation.step % rot.steps.length] : before.game;
      s.choiceWas = s.handNumber > 0 ? { gameId: step.gameId, betting: step.betting } : null;
    }
    if (JSON.stringify(before.game.rotation) !== JSON.stringify(s.settings.game.rotation)) {
      s.rotation = { step: 0, hands: 0, orbits: 0, anchor: null };
    }
    // Dealer's choice turned off: a pick made for the next game isn't dealt (#423), unless the game dealt now is it.
    if (choiceMenu(before) && !choiceMenu(s.settings)) {
      const rot = s.settings.game.rotation;
      this.choice.ended(rot.enabled && rot.steps.length ? rot.steps[s.rotation.step % rot.steps.length] : s.settings.game);
    }
  }

  /**
   * A smaller table (a game with fewer seats, or the host asking for fewer): players in the seats
   * that go move into free ones. The blinds carry on from where they were (a mover takes the button
   * or a blind they had with them); a player who moves is forgiven any blinds they had missed.
   */
  private moveIntoKeptSeats(limit: number) {
    const s = this.state;
    const moving = s.seats.slice(limit).filter((x): x is SeatState => !!x);
    if (!moving.length) return;
    const free = this.moverSeats(limit, moving.length, true).sort((a, b) => a - b);
    for (const seat of moving) {
      const to = free.shift();
      if (to === undefined) return;
      const from = seat.seat;
      s.seats[from] = null;
      seat.seat = to;
      seat.missedBigBlind = false;
      seat.missedSmallBlind = false;
      s.seats[to] = seat;
      // The button or a blind they had goes with them, so the blinds carry on from where they were.
      const p = s.positions;
      if (p) for (const k of ['button', 'smallBlind', 'bigBlind'] as const) if (p[k] === from) p[k] = to;
      // So does the seat where the current game's orbit began, so a mixed game's step keeps its length.
      if (s.rotation.anchor === from) s.rotation.anchor = to;
      // And the Pick chip, so the same player picks next (D33).
      const c = s.choice;
      if (c?.chip === from) c.chip = to;
      if (c?.firstButton === from) c.firstButton = to;
      for (const r of s.requests) if (r.playerId === seat.playerId) r.seat = to;
      this.log(`${seat.name} moved from seat ${from + 1} to seat ${to + 1}: the table now has ${limit} seats`);
    }
  }

  setStack(by: PlayerId, playerId: PlayerId, stack: number) {
    this.requirePower(by, 'chips');
    this.notTheHost(by, playerId);
    if (this.isTournament) throw new ActionError('stacks are set by the tournament');
    if (!Number.isInteger(stack) || stack < 0 || stack > MAX_CHIPS) throw new ActionError('the stack must be a whole number');
    const seat = this.seatOf(playerId);
    if (!seat) throw new ActionError('that player is not seated');
    if (this.inHand(playerId)) {
      seat.pendingStack = stack;
    } else {
      this.ledgerEdit(playerId, stack - seat.stack);
      seat.stack = stack;
      // Chips from the host bring a busted player back in, as a rebuy does.
      if (stack > 0 && seat.sitOutReason === 'busted') {
        seat.sittingOut = false;
        seat.sitOutReason = null;
      }
    }
    this.log(`The host set ${seat.name}'s stack to ${this.money(stack)}${this.inHand(playerId) ? ' after this hand' : ''}`);
    this.sync();
  }

  kick(by: PlayerId, playerId: PlayerId) {
    this.requirePower(by, 'players');
    this.notTheHost(by, playerId);
    if (this.isTournament) throw new ActionError('remove players through the tournament');
    const seat = this.seatOf(playerId);
    this.state.requests = this.state.requests.filter((r) => r.playerId !== playerId);
    // Someone removed from the table stops helping run it.
    if (this.state.coHosts?.some((c) => c.playerId === playerId)) this.state.coHosts = this.roles(() => withoutCoHost(this.staff(), playerId));
    if (!seat) {
      const waiting = this.state.waitlist?.find((w) => w.playerId === playerId);
      if (waiting) this.log(`The host took ${waiting.name} off the waitlist`);
      this.leaveQueue(playerId);
      this.forgetBot(playerId);
      return this.sync();
    }
    this.log(`The host removed ${seat.name}`);
    if (this.inHand(playerId)) {
      seat.leaveAfterHand = true;
      this.leaveHand(playerId);
    } else this.removeSeat(seat);
    this.sync();
  }

  hostSitOut(by: PlayerId, playerId: PlayerId) {
    this.requirePower(by, 'players');
    this.notTheHost(by, playerId);
    const seat = this.seatOf(playerId);
    if (!seat) throw new ActionError('that player is not seated');
    if (this.isBot(playerId)) throw new ActionError('remove the bot instead');
    seat.sittingOut = true;
    seat.sitOutReason = 'host';
    this.sync();
  }

  /**
   * Dealer's choice, before a host seat change: who the Pick chip sits with, who the PICK tag is on, and at a new
   * table who has the first hand's button (D33).
   */
  private chipBefore(): ChipHolders | null {
    const c = this.state.choice;
    if (!c) return null;
    return { holder: this.seatedFrom(c.chip), tag: this.choice.chooser(), button: c.firstButton === null ? null : this.state.seats[c.firstButton] };
  }

  /**
   * After it: the chip stays with its holder in their new seat. If that would put the PICK tag on someone else (its
   * holder is sitting out or away, so whoever picks in their place depends on the seating), it goes for good to
   * whoever had the tag. Either way no seat change gives the next pick to someone else. The first hand's button stays
   * with its player too, and goes with the chip when the chip moves on for good, as it does when the clock starts.
   */
  private chipAfter(before: ChipHolders | null) {
    const c = this.state.choice;
    if (!c || !before) return;
    // Still at the table (making it smaller cashes out anyone it can't seat, and leaving passes the chip on).
    const here = (x: SeatState | null) => !!x && this.state.seats[x.seat] === x;
    if (here(before.holder)) c.chip = before.holder!.seat;
    if (c.firstButton !== null && here(before.button)) c.firstButton = before.button!.seat;
    if (here(before.tag) && this.choice.chooser()?.playerId !== before.tag!.playerId) {
      c.chip = before.tag!.seat;
      if (c.firstButton !== null && before.button === before.holder) c.firstButton = before.tag!.seat;
    }
  }

  /** The first player round from `from` (to the left), that seat itself included. */
  private seatedFrom(from: number): SeatState | null {
    const s = this.state;
    const n = s.seats.length;
    for (let i = 0; i < n; i++) {
      const seat = s.seats[(from + i) % n];
      if (seat) return seat;
    }
    return null;
  }

  /**
   * Dealer's choice starts afresh at a new table everyone has left (D33). The table may have been waiting for the first
   * pick, its next deal due when that clock ran out (or kept for when a pause ends): it stops waiting, so the deal tried
   * next, which finds nobody to deal to, clears it, and the next sit-down deals at once, drawing a new first chooser
   * with a fresh clock.
   */
  private freshChoice() {
    const s = this.state;
    s.choice = undefined;
    if (s.nextHandAt !== null) s.nextHandAt = this.clock.now();
    if (s.pausedLeft) {
      if (s.pausedLeft.nextHand !== null) s.pausedLeft.nextHand = 0;
      s.pausedLeft.pick = null;
    }
  }

  /**
   * Cash tables, between hands: deals everyone seated a random seat among the
   * seats already taken. The button is drawn again and missed blinds are
   * forgiven, as when a game starts.
   */
  shuffleSeats(by: PlayerId) {
    this.requirePower(by, 'players');
    if (this.isTournament) throw new ActionError('the tournament seats players');
    if (this.handLive()) throw new ActionError('shuffle between hands');
    const s = this.state;
    const taken = s.seats.flatMap((x, i) => (x ? [i] : []));
    if (taken.length < 2) throw new ActionError('need at least two players to shuffle');
    // Dealer's choice: the Pick chip stays with the player who holds it, so a shuffle never changes who picks next (D33).
    const chip = this.chipBefore();
    const players = shuffle(taken.map((i) => s.seats[i]!), this.rng);
    taken.forEach((seatNo, i) => {
      const seat = players[i];
      seat.seat = seatNo;
      seat.isNew = false;
      seat.missedBigBlind = false;
      seat.missedSmallBlind = false;
      s.seats[seatNo] = seat;
    });
    for (const r of s.requests) if (r.kind === 'rebuy') r.seat = this.seatOf(r.playerId)?.seat ?? r.seat;
    s.positions = null;
    s.rotation.anchor = null;
    this.chipAfter(chip);
    this.log('The host shuffled the seats');
    this.sync();
  }

  /** Cash tables: the host moves a player who is not in the hand to an empty seat. */
  moveSeat(by: PlayerId, playerId: PlayerId, to: number) {
    this.requirePower(by, 'players');
    this.notTheHost(by, playerId);
    if (this.isTournament) throw new ActionError('the tournament seats players');
    const seat = this.seatOf(playerId);
    if (!seat) throw new ActionError('that player is not seated');
    if (!Number.isInteger(to) || to < 0 || to >= this.state.seats.length) throw new ActionError('no such seat');
    this.checkSeatKept(to, null);
    if (this.state.seats[to]) throw new ActionError('that seat is taken');
    this.checkSeatFree(playerId, to);
    if (this.inHand(playerId)) throw new ActionError('move them once this hand is over');
    const from = seat.seat;
    // Dealer's choice: the Pick chip stays with the player who holds it, wherever the host moves them or anyone else (D33).
    const chip = this.chipBefore();
    this.state.seats[from] = null;
    seat.seat = to;
    // A new place at the table: like someone sitting down, they post or wait for the big blind.
    if (this.activePlayers().length >= 2 && this.state.handNumber > 0) seat.isNew = true;
    seat.missedBigBlind = false;
    seat.missedSmallBlind = false;
    this.state.seats[to] = seat;
    this.chipAfter(chip);
    for (const r of this.state.requests) if (r.playerId === playerId) r.seat = to;
    this.log(`The host moved ${seat.name} from seat ${from + 1} to seat ${to + 1}`);
    this.sync();
  }

  /** The host mutes (or unmutes) someone's chat for the whole table. */
  mute(by: PlayerId, playerId: PlayerId, value: boolean) {
    this.requirePower(by, 'players');
    this.notTheHost(by, playerId);
    if (playerId === by) throw new ActionError("you can't mute yourself");
    const muted = (this.state.muted ??= []);
    if (muted.includes(playerId) === value) return;
    this.state.muted = value ? [...muted, playerId] : muted.filter((id) => id !== playerId);
    this.log(`The host ${value ? 'muted' : 'unmuted'} ${this.queueName(playerId)} in chat`);
    this.sync();
  }

  transferHost(by: PlayerId, to: PlayerId) {
    this.requireHost(by);
    if (to === by) throw new ActionError('you are already the host');
    if (this.isBot(to)) throw new ActionError("a bot can't be the host");
    if (!this.seatOf(to) && !this.isOnline(to)) throw new ActionError('that player is not at the table');
    // An offline host would be handed straight on again.
    if (!this.isOnline(to)) throw new ActionError('that player is offline');
    // The old host stays on as a co-host with every power, so it can be handed back.
    Object.assign(this.state, this.roles(() => handOver(this.staff(), to, this.nameOf(by))));
    this.log(`${this.nameOf(by)} made ${this.nameOf(to)} the host`);
    this.watchHost();
    this.sync();
  }

  /** A host stack edit: chips added count as brought in, chips removed as taken out. */
  private ledgerEdit(playerId: PlayerId, change: number) {
    const row = this.state.ledger[playerId];
    if (!row) return;
    if (change > 0) row.buyIn += change;
    else row.cashOut -= change;
  }

  /**
   * A cash table whose host has been offline for HOST_HANDOFF_MS passes to an
   * online co-host, or else a seated player who is online and playing, starting
   * from the seat after the host's, so nobody is stuck waiting for approvals. Tournament tables are run
   * by the lobby and have no host to hand off.
   */
  private watchHost(retry: number | null = null) {
    this.clock.clearTimeout(this.hostTimer);
    this.hostTimer = null;
    const host = this.state.hostId;
    if (this.isTournament || this.isOnline(host)) return;
    const since = this.offlineSince.get(host) ?? this.upSince;
    const wait = retry ?? Math.max(0, since + HOST_HANDOFF_MS - this.clock.now());
    this.hostTimer = this.clock.setTimeout(() => {
      this.hostTimer = null;
      if (this.state.hostId !== host || this.isOnline(host)) return;
      const seats = this.state.seats;
      const from = this.seatOf(host)?.seat ?? -1;
      const order = seats.map((_, i) => seats[(from + 1 + i + seats.length) % seats.length]);
      // An online co-host first, then a seated person who is playing, then any seated person online.
      const coHost = this.state.coHosts?.find((c) => c.playerId !== host && this.isOnline(c.playerId));
      const human = (x: SeatState | null): x is SeatState => !!x && x.playerId !== host && !this.isBot(x.playerId) && this.isOnline(x.playerId);
      const next = coHost?.playerId ?? (order.find((x) => human(x) && !x.sittingOut) ?? order.find(human))?.playerId;
      if (!next) {
        // Nobody to take over yet: look again in a while (or as soon as someone connects).
        this.watchHost(HOST_HANDOFF_MS);
        return;
      }
      // The host keeps every power as a co-host, so they can carry on when they are back.
      Object.assign(this.state, this.roles(() => handOver(this.staff(), next, this.nameOf(host))));
      this.log(`${this.nameOf(host)} has been away for ${Math.round(HOST_HANDOFF_MS / 60_000)} minutes, so ${this.queueName(next)} is now the host`);
      this.sync();
    }, wait);
  }

  chat(playerId: PlayerId | null, text: string) {
    // No lone UTF-16 surrogates (Postgres refuses them, and the table could no longer be saved), and cut by whole
    // characters so a long line never splits an emoji into one.
    let clean = Array.from(String(text).replace(/\p{Cs}/gu, '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim())
      .slice(0, 300)
      .join('')
      .trim();
    if (!clean) return;
    if (playerId) {
      if (this.state.muted?.includes(playerId)) throw new ActionError('the host has muted you');
      if (!this.settings.chat.guestChat && !this.seatOf(playerId) && !this.isStaff(playerId)) throw new ActionError('only players at the table can chat here');
      if (this.settings.chat.profanityFilter) clean = maskProfanity(clean);
    }
    this.addChat({ at: this.clock.now(), playerId, name: playerId ? this.nameOf(playerId) : 'Dealer', text: clean });
    this.onChange();
  }

  /** An amount as players see it at this table: dollars and cents at a cash table, chips in a tournament. */
  money(chips: number) {
    return amountText(chips, this.state.settings.stakes.centsMode);
  }

  nameOf(playerId: PlayerId) {
    return (
      this.seatOf(playerId)?.name ??
      this.state.ledger[playerId]?.name ??
      this.state.handNames?.[playerId] ??
      this.state.waitlist?.find((w) => w.playerId === playerId)?.name ??
      this.guestNames.get(playerId) ??
      'Guest'
    );
  }

  /**
   * Who may throw a gesture at whom: anyone with the table open, at a seated player other than themselves. A
   * spectator on a delay may throw at whoever their view shows seated, so the answer never tells them early that
   * someone has left the live table (#435).
   */
  checkGesture(from: PlayerId, to: PlayerId) {
    if (this.state.settings.chat.gestures === false) throw new ActionError('the host has turned gestures off');
    if (from === to) throw new ActionError('pick another player');
    const shown = this.shownTo(from);
    if (shown ? !shown.seats.includes(to) : !this.seatOf(to)) throw new ActionError('that player is not seated');
  }

  // ---------------------------------------------------------------- practice bots

  /**
   * Seats a practice bot with a short name and picture of its own ("Ace",
   * "Chip"), so bots are easy to tell apart. The host can always add one; seated players can unless the host turned
   * that off, and they wait for approval like anyone else when the table
   * approves seats. Cash tables only.
   */
  addBot(by: PlayerId, input: { ownerName?: string; seat?: number; stack?: number; level?: BotLevel } = {}) {
    if (this.isTournament) throw new ActionError("bots can't play in tournaments");
    if (this.isBot(by)) throw new ActionError("bots can't add bots");
    const level = input.level ?? 'normal';
    if (!BOT_LEVELS.includes(level)) throw new ActionError('no such level');
    // Staff who manage players add bots freely; anyone with approve seats them straight away.
    const host = this.can(by, 'players');
    if (!host) {
      if (!this.seatOf(by)) throw new ActionError('take a seat before adding a bot');
      if (this.settings.seating.allowPlayerBots === false) throw new ActionError('the host has turned off bots for players');
      const mine = Object.values(this.state.bots ?? {}).filter((b) => b.ownerId === by).length;
      if (mine >= BOTS_PER_PLAYER) throw new ActionError(`you can have at most ${BOTS_PER_PLAYER} bots here`);
    }
    this.checkRoom(null);
    const open = this.openSeats();
    let seat = input.seat;
    if (seat === undefined) {
      if (!open.length) throw new ActionError('every seat is taken');
      seat = open[0];
    } else {
      if (!Number.isInteger(seat) || seat < 0 || seat >= this.state.seats.length) throw new ActionError('no such seat');
      if (this.state.seats[seat]) throw new ActionError('that seat is taken');
      this.checkSeatFree(by, seat);
      this.checkSeatKept(seat, by);
    }
    const stack = input.stack ?? this.defaultBuyIn();
    const ownerName = cleanDisplayName(input.ownerName ?? '', NAME_MAX) || this.nameOf(by);
    const playerId = `bot-${randomUUID().slice(0, 8)}`;
    this.checkBuyIn(playerId, stack);
    const { look, name } = this.botLook();
    (this.state.bots ??= {})[playerId] = { ownerId: by, ownerName, buyIn: stack, look, level };
    const request: SeatRequest = { id: randomUUID().slice(0, 8), kind: 'seat', playerId, name, seat, amount: stack, at: this.clock.now() };
    if (!this.settings.seating.requireApproval || this.can(by, 'approve')) this.seatPlayer(request);
    else {
      this.state.requests.push(request);
      this.log(`${ownerName} asked to add a practice bot, ${name}, in seat ${seat + 1}`);
    }
    this.sync();
    return playerId;
  }

  /** The bot's owner or the host takes a bot away (after folding its hand). */
  removeBot(by: PlayerId, botId: PlayerId) {
    const bot = this.botInfo(botId);
    // Someone who sees the table live can see it has gone. A spectator on a delay who may not remove it hears that
    // whether or not it is still here: they could otherwise learn early that a bot left the live table (busted out
    // when its hand ended, say) (#435). Its owner, whose view still shows it, is answered as if it were: removed.
    if (!bot && this.shownTo(by) === null) throw new ActionError('no such bot');
    if (!bot && this.goneOwnBotShown(by, botId)) return;
    if (bot?.ownerId !== by && !this.can(by, 'players')) throw new ActionError('only its owner or the host can remove a bot');
    if (!bot) throw new ActionError('no such bot');
    if (bot.ownerId !== by && by !== this.state.hostId && this.isStaff(bot.ownerId)) throw new ActionError("only the host can remove a bot the host or a co-host added");
    if (this.state.requests.some((r) => r.playerId === botId)) {
      this.state.requests = this.state.requests.filter((r) => r.playerId !== botId);
      this.forgetBot(botId);
      return this.sync();
    }
    const seat = this.seatOf(botId);
    if (!seat) return;
    this.log(`${this.nameOf(by)} removed ${seat.name}`);
    if (this.inHand(botId)) {
      seat.leaveAfterHand = true;
      this.leaveHand(botId);
    } else this.removeSeat(seat);
    this.sync();
  }

  /** The bot's owner or the host changes how well it plays, from its next move on. */
  setBotLevel(by: PlayerId, botId: PlayerId, level: BotLevel) {
    const bot = this.botInfo(botId);
    // As removeBot: a spectator on a delay who may not change it hears the same whether or not it is still here (#435).
    const allowed = bot?.ownerId === by || this.can(by, 'players');
    if (!bot && (allowed || this.shownTo(by) === null)) throw new ActionError('no such bot');
    if (!BOT_LEVELS.includes(level)) throw new ActionError('no such level');
    if (!bot && this.goneOwnBotShown(by, botId)) return;
    if (!allowed || !bot) throw new ActionError("only its owner or the host can change a bot's level");
    if (bot.ownerId !== by && by !== this.state.hostId && this.isStaff(bot.ownerId)) throw new ActionError("only the host can change a bot the host or a co-host added");
    if ((bot.level ?? 'normal') === level) return;
    bot.level = level;
    const name = this.seatOf(botId)?.name ?? this.state.requests.find((r) => r.playerId === botId)?.name ?? 'The bot';
    this.log(`${this.nameOf(by)} set ${name} to ${level[0].toUpperCase()}${level.slice(1)}`);
    this.sync();
  }

  /**
   * A bot gone from the live table that its owner, watching on a delay, is still shown seated: what they do to it is
   * answered as if it were still there, so the answer can't tell them it has left (#435).
   */
  private goneOwnBotShown(by: PlayerId, botId: PlayerId): boolean {
    const shown = this.shownTo(by);
    return !!shown && shown.seats.includes(botId) && this.goneBots.get(botId)?.ownerId === by;
  }

  /** A sensible stack (what a bot sits with): the table's minimum or maximum buy-in if set, else 100 big blinds. */
  defaultBuyIn() {
    const { stakes } = this.handSetup();
    const { minBuyIn, maxBuyIn } = this.settings.seating;
    const base = Math.max(stakes.bigBlind, stakes.bigBet / 2, stakes.bringIn * 5, 1) * 100;
    return maxBuyIn > 0 ? Math.min(maxBuyIn, Math.max(base, minBuyIn)) : Math.max(base, minBuyIn);
  }

  /**
   * The first of BOT_LOOKS that no other bot here has and nobody here goes by, now or
   * earlier (the ledger keeps everyone who played, so old hands stay clear too). Once
   * every name has been used at this table, names get a number: "Ace 2".
   */
  private botLook() {
    const names = [
      ...this.state.seats.flatMap((x) => (x ? [x.name] : [])),
      ...this.state.requests.map((r) => r.name),
      ...(this.state.waitlist ?? []).map((w) => w.name),
      ...Object.values(this.state.ledger).map((row) => row.name),
    ];
    const taken = new Set(names.map((n) => n.toLowerCase()));
    const used = new Set(Object.values(this.state.bots ?? {}).map((b) => b.look));
    // Looks no bot here has come first, even once names need numbers, so two robots never match while there's a choice.
    const order = BOT_LOOKS.map((_, look) => look).sort((a, b) => Number(used.has(a)) - Number(used.has(b)));
    for (let n = 1; ; n++) {
      for (const look of order) {
        if (n === 1 && used.has(look)) continue;
        const name = n === 1 ? BOT_LOOKS[look].name : `${BOT_LOOKS[look].name} ${n}`;
        if (!taken.has(name.toLowerCase())) return { look, name };
      }
    }
  }

  /** Bots saved before bots had looks were all "Ann's Poker Bot": each gets its own name and picture. */
  private giveBotsLooks() {
    for (const [playerId, bot] of Object.entries(this.state.bots ?? {})) {
      if (bot.look === undefined) this.relookBot(playerId);
    }
  }

  /**
   * A player changed the name on their profile (#491): the seat they hold here, a seat request or waitlist place, and
   * their ledger row take the new name, and the log says so. Tournament tables keep the name the player registered
   * with, as the lobby does. Returns whether anything changed.
   */
  renamePlayer(playerId: PlayerId, name: string): boolean {
    if (this.isTournament || this.isBot(playerId)) return false;
    const clean = cleanName(name);
    const s = this.state;
    const seat = this.seatOf(playerId);
    // Every place this table keeps the player's name beside their id, as [the thing, the field that holds the name].
    const held: [object, string][] = [
      ...(seat ? [[seat, 'name'] as [object, string]] : []),
      ...s.requests.filter((r) => r.playerId === playerId).map((r) => [r, 'name'] as [object, string]),
      ...(s.waitlist ?? []).filter((w) => w.playerId === playerId).map((w) => [w, 'name'] as [object, string]),
      ...(s.ledger[playerId] ? [[s.ledger[playerId], 'name'] as [object, string]] : []),
    ];
    // The same name where it is shown second-hand: the co-host list, a Dealer's choice pick, and their practice bots.
    const also: [object, string][] = [
      ...(s.coHosts ?? []).filter((c) => c.playerId === playerId).map((c) => [c, 'name'] as [object, string]),
      ...[s.choice?.current, s.choice?.next].flatMap((pick) => (pick && pick.byId === playerId && pick.by !== null ? [[pick, 'by'] as [object, string]] : [])),
      ...Object.values(s.bots ?? {}).filter((bot) => bot.ownerId === playerId).map((bot) => [bot, 'ownerName'] as [object, string]),
      ...Object.values(s.ledger).filter((row) => row.bot && row.owner !== undefined && s.bots?.[row.playerId]?.ownerId === playerId).map((row) => [row, 'owner'] as [object, string]),
    ];
    const read = ([o, k]: [object, string]) => (o as Record<string, string>)[k];
    const old = held.map(read).find((n) => n !== clean);
    const dealtAs = s.handNames?.[playerId];
    const names = new Set([...held, ...also].map(read));
    if (dealtAs !== undefined) names.add(dealtAs);
    names.delete(clean);
    if (!names.size) return false;
    // The log's earlier lines keep the old name, so the table keeps it beside the player's id (see formerNames).
    const former = (s.formerNames ??= []);
    for (const was of names) if (!former.some((f) => f.playerId === playerId && f.name === was)) former.push({ playerId, name: was });
    // Someone changing their name over and over only ever pushes out their own earlier names.
    const mine = former.filter((f) => f.playerId === playerId);
    if (mine.length > FORMER_NAMES_EACH) {
      const drop = new Set(mine.slice(0, mine.length - FORMER_NAMES_EACH));
      s.formerNames = former.filter((f) => !drop.has(f));
    }
    for (const [o, k] of [...held, ...also]) (o as Record<string, string>)[k] = clean;
    if (dealtAs !== undefined) s.handNames![playerId] = clean;
    // A bot that already has this name takes another, as when a person of that name sits down.
    if (seat) this.giveWayTo(clean);
    if (old !== undefined) this.log(`${old} is now ${clean}`);
    this.sync();
    return true;
  }

  /** Gives a bot (here, or gone but still in the ledger) a fresh name and picture, everywhere its name shows. */
  private relookBot(playerId: PlayerId) {
    const bot = this.botInfo(playerId);
    if (bot) delete bot.look;
    const { look, name } = this.botLook();
    if (bot) bot.look = look;
    const seat = this.seatOf(playerId);
    const request = this.state.requests.find((r) => r.playerId === playerId);
    const row = this.state.ledger[playerId];
    const old = seat?.name ?? request?.name ?? row?.name;
    if (seat) seat.name = name;
    if (request) request.name = name;
    if (row) Object.assign(row, { name, look, ...(bot ? { owner: bot.ownerName } : {}) });
    if (old) this.log(`${old} is now ${name}`);
  }

  /** A bot's owner and look, for its live seat or for hands it played before it left. */
  botBadge(playerId: PlayerId): { ownerName: string; look: number } | null {
    const bot = this.botInfo(playerId);
    if (bot) return { ownerName: bot.ownerName, look: bot.look ?? 0 };
    const row = this.state.ledger[playerId];
    return row?.bot ? { ownerName: row.owner ?? '', look: row.look ?? 0 } : null;
  }

  /** A bot gone from the table entirely leaves no trace but its ledger row. */
  private forgetBot(playerId: PlayerId) {
    if (!this.isBot(playerId) || this.seatOf(playerId) || this.state.requests.some((r) => r.playerId === playerId)) return;
    const now = this.clock.now();
    const keepMs = SETTINGS_LIMITS.spectatorDelaySeconds.max * 1000;
    for (const [id, g] of this.goneBots) if (now - g.at > keepMs) this.goneBots.delete(id);
    this.goneBots.set(playerId, { ownerId: this.state.bots![playerId].ownerId, at: now });
    delete this.state.bots![playerId];
  }

  /** A busted bot buys back in for what it started with, or leaves when rebuys are off. */
  private botBusted(seat: SeatState) {
    const bot = this.botInfo(seat.playerId)!;
    if (!this.settings.seating.allowRebuys) {
      this.removeSeat(seat);
      return;
    }
    const row = this.state.ledger[seat.playerId];
    if (row) row.buyIn += bot.buyIn;
    seat.stack = bot.buyIn;
    // However it lost its last chips (a hand, a late 7-2 claim, the Nit game), it plays on.
    seat.sittingOut = false;
    seat.sitOutReason = null;
    this.log(`${seat.name} bought back in for ${this.money(bot.buyIn)}`);
  }

  /** When the bot whose turn it is acts: a moment after its turn starts, so people can follow the play. */
  private botDue(): number | null {
    const s = this.state;
    const hand = s.hand;
    if (s.paused || !hand || hand.phase === 'complete' || hand.phase === 'rit-vote' || hand.toAct === null || !s.turn) return null;
    const seat = s.seats[hand.toAct];
    if (!seat || !this.isBot(seat.playerId) || s.turn.seat !== hand.toAct) return null;
    return s.turn.startedAt + BOT_THINK_MS + (hashKey(s.turn.key) % BOT_THINK_SPREAD_MS);
  }

  private botMove(seatNo: number) {
    const s = this.state;
    const hand = s.hand!;
    const level = this.botInfo(s.seats[seatNo]?.playerId ?? '')?.level ?? 'normal';
    // The event the note explains, taken before the move so it points at the move itself.
    const seq = hand.events.length;
    let why: MoveWhy | null = null;
    try {
      // Hard bots learn how each player plays from the hands the table keeps.
      const players = level === 'hard' ? readPlayers(s.history.map((r) => r.hand)) : undefined;
      const chosen = explainMove(hand, seatNo, seededRand(this.rng(0x7fffffff)), { level, players });
      if (chosen.move.kind === 'draw') engine.draw(hand, seatNo, chosen.move.discard);
      else engine.act(hand, seatNo, chosen.move.action);
      why = chosen.why;
    } catch (e) {
      // A bot must never hold up the table: check or fold instead.
      this.logError(`table ${s.id}: bot in seat ${seatNo + 1} failed to act`, e);
      engine.timeout(hand, seatNo);
    }
    // Only once the move is in, and outside the try: a fault in a reason loses that note, never changes or repeats the move.
    const made = why;
    this.addNote(hand, made ? (person) => botNote(seq, seatNo, level, made, hand, person) : () => plainNote(seq, seatNo, level, 'fallback'));
    s.turn = null;
    this.afterEngine(false);
  }

  /** Keeps why a bot moved, but only in a hand one person is playing against nothing but bots, and only for them. */
  private addNote(hand: HandState, make: (person: PlayerId) => BotNote) {
    const coach = this.state.coach;
    if (coach?.handNumber !== hand.input.handNumber) return;
    // A reason is only words: a fault in one is logged and the note is lost, and play goes on as it would have.
    try {
      coach.notes.push(make(coach.person));
    } catch (e) {
      this.logError(`table ${this.state.id}: a bot's reason failed`, e);
    }
  }

  // ---------------------------------------------------------------- tournament seating

  /** Tournament: put a player in a seat with a stack (start, late registration, moves). */
  placePlayer(input: { seat: number; playerId: PlayerId; name: string; stack: number; mood?: string | null; timeBank?: { seconds: number; handsSinceRefill: number } }) {
    if (this.state.seats[input.seat]) throw new Error(`seat ${input.seat} is taken`);
    this.state.seats[input.seat] = {
      seat: input.seat,
      playerId: input.playerId,
      name: input.name,
      stack: input.stack,
      sittingOut: false,
      sitOutReason: null,
      // Arriving at a table that has already dealt: the planner keeps them out of the button and small blind for a hand.
      isNew: this.state.handNumber > 0,
      missedSmallBlind: false,
      missedBigBlind: false,
      waitForBigBlind: false,
      straddle: false,
      timeouts: 0,
      // A player moved from another table of the tournament keeps what is left of their time bank.
      timeBank: Math.min(input.timeBank?.seconds ?? Infinity, this.settings.timing.timeBankSeconds),
      handsSinceRefill: input.timeBank?.handsSinceRefill ?? 0,
      leaveAfterHand: false,
      pendingChips: 0,
      pendingStack: null,
      ...(input.mood ? { mood: input.mood } : {}),
    };
    // A moved or newly seated player is still on their way to the table.
    if (!this.isOnline(input.playerId)) this.offlineSince.set(input.playerId, this.clock.now());
    // So the next deal waits a little for their browser's seed (fairReadyAt). The commitment is made now if the table
    // has none yet, so it has aged its lead time by the time they get here.
    if (this.fairLeadMs > 0) {
      this.fairState();
      this.seedGrace.set(input.playerId, this.clock.now() + FAIR_SEED_WAIT_MS);
    }
    this.sync();
  }

  /** Tournament: take a player off this table (moved, eliminated, quit). */
  unseatPlayer(playerId: PlayerId) {
    const seat = this.seatOf(playerId);
    if (!seat) return;
    if (this.inHand(playerId)) {
      seat.leaveAfterHand = true;
      this.foldIfLive(playerId);
    } else this.state.seats[seat.seat] = null;
    this.sync();
  }

  /** Tournament: rebuy or add-on chips, applied before the next hand. */
  tournamentChips(playerId: PlayerId, chips: number) {
    const seat = this.seatOf(playerId);
    if (!seat) return;
    if (this.inHand(playerId)) seat.pendingChips += chips;
    else seat.stack += chips;
    this.sync();
  }

  /** Tournament: a host stack edit. The director sends it between this player's hands; during one it waits for the end. */
  tournamentSetStack(playerId: PlayerId, stack: number) {
    const seat = this.seatOf(playerId);
    if (!seat) return;
    if (this.inHand(playerId)) seat.pendingStack = stack;
    else seat.stack = stack;
    this.log(`${seat.name}'s stack was set to ${this.money(stack)}`);
    this.sync();
  }

  /** A hand is being played here. */
  get handInProgress() {
    return this.handLive();
  }

  /**
   * Tournament, after a crash: this snapshot is behind the director, which has
   * already closed the hand saved here as in progress (or later ones). Drops
   * that hand without playing it again and takes the hand number, button and
   * every stack from the director. Call before resume().
   */
  alignWithDirector(input: { handNumber: number; button: number | null; stacks: Record<PlayerId, number> }) {
    const s = this.state;
    for (const key of ['turn', 'next', 'rit', 'bot'] as const) this.clearTimer(key);
    if (this.handLive()) {
      s.hand = null;
      s.handStartedAt = null;
      s.turn = null;
      s.ritDeadline = null;
    }
    s.handNumber = input.handNumber;
    if (input.button !== null && s.positions?.button !== input.button) s.positions = { button: input.button, smallBlind: null, bigBlind: null };
    for (const seat of s.seats) {
      const stack = seat ? input.stacks[seat.playerId] : undefined;
      if (!seat || stack === undefined) continue;
      seat.stack = stack;
      seat.pendingChips = 0;
      seat.pendingStack = null;
      seat.leaveAfterHand = false;
    }
  }

  /** Tournament: the director may now let this table deal. */
  poke() {
    this.sync();
  }

  // ---------------------------------------------------------------- playing

  act(playerId: PlayerId, action: Action, sentFor: TurnKey = {}) {
    this.checkTurn(playerId, sentFor, 'That move arrived too late: the turn it was for is over.');
    const hand = this.liveHandFor(playerId);
    const seat = this.seatOf(playerId)!;
    this.spendBank(seat);
    engine.act(hand, seat.seat, action);
    seat.timeouts = 0;
    this.afterEngine();
  }

  draw(playerId: PlayerId, discard: number[], sentFor: TurnKey = {}) {
    this.checkTurn(playerId, sentFor, 'That move arrived too late: the turn it was for is over.');
    const hand = this.liveHandFor(playerId);
    const seat = this.seatOf(playerId)!;
    this.spendBank(seat);
    engine.draw(hand, seat.seat, discard);
    seat.timeouts = 0;
    this.afterEngine();
  }

  voteRunItTwice(playerId: PlayerId, yes: boolean, sentFor: Pick<TurnKey, 'handNumber'> = {}) {
    // Refused the same way whether or not a vote is open: see liveHandFor.
    if (!this.seatOf(playerId)) throw new ActionError('you are not in this hand');
    // A vote that lands after the vote closed (timed out, decided, or the hand ended) has nothing left to change,
    // and neither does one for an earlier hand's vote: it must not count in this one. Only the hand is sent (each
    // vote adds an event, so the count is no turn); a page from before sends none and votes as it always did.
    const current = this.state.hand;
    if (!current || current.phase !== 'rit-vote') return;
    if (sentFor.handNumber !== undefined && sentFor.handNumber !== current.input.handNumber) return;
    const hand = this.liveHandFor(playerId);
    engine.voteRunItTwice(hand, this.seatOf(playerId)!.seat, yes);
    this.afterEngine();
  }

  show(playerId: PlayerId, cardIndexes: number[], sentFor: Pick<TurnKey, 'handNumber'> = {}) {
    // Only the hand: shows (anyone's) add events after it ends, so its event count is no turn.
    this.checkTurn(playerId, sentFor, 'Too late to show those cards: a new hand has been dealt.');
    const hand = this.state.hand;
    // By player, not seat: seats may have been shuffled since the hand.
    const hs = this.seatOf(playerId) ? hand?.seats.find((x) => x.playerId === playerId) : undefined;
    if (!hand || !hs) throw new ActionError('you were not in the last hand');
    const from = hand.events.length;
    engine.show(hand, hs.seat, cardIndexes);
    if (hand.phase === 'complete' && this.state.handStartedAt === null) {
      this.applyLateTransfers(hand, from);
      this.logBounty(hand, from);
      // Store the hand again so its history (here and in the database) has the show.
      const record = this.state.history.find((r) => r.handNumber === hand.input.handNumber);
      if (record && hand.events.length > from) {
        record.hand = hand;
        this.onHandFinished(record);
      }
    }
    this.onChange();
  }

  /**
   * Transfers a show earned after the hand was settled (a 7-2 bounty claimed
   * late) move chips between the table's stacks as they are now: a payer
   * whose stack changed since the hand pays at most what they have, a player
   * who has left pays out of what they cashed out, and the winner gets only
   * what was collected.
   */
  private applyLateTransfers(hand: HandState, fromEvent: number) {
    const s = this.state;
    const playerAt = (seatNo: number) => hand.seats.find((x) => x.seat === seatNo)?.playerId;
    const take = (seatNo: number, amount: number): number => {
      const playerId = playerAt(seatNo);
      if (!playerId) return 0;
      const seat = this.seatOf(playerId);
      if (seat) {
        const paid = Math.min(amount, seat.stack);
        seat.stack -= paid;
        if (seat.stack === 0 && seat.pendingChips === 0 && !seat.sittingOut) {
          seat.sittingOut = true;
          seat.sitOutReason = 'busted';
        }
        return paid;
      }
      const row = s.ledger[playerId];
      const gone = s.departures[playerId];
      if (!row || !gone) return 0;
      const paid = Math.min(amount, gone.stack, row.cashOut);
      row.cashOut -= paid;
      gone.stack -= paid;
      return paid;
    };
    const give = (seatNo: number, amount: number) => {
      const playerId = playerAt(seatNo);
      if (!playerId || amount <= 0) return;
      const seat = this.seatOf(playerId);
      if (seat) {
        seat.stack += amount;
        if (seat.sitOutReason === 'busted') {
          seat.sittingOut = false;
          seat.sitOutReason = null;
        }
      } else if (s.ledger[playerId]) {
        s.ledger[playerId].cashOut += amount;
        const gone = s.departures[playerId];
        if (gone) gone.stack += amount;
      }
    };
    for (const e of hand.events.slice(fromEvent)) {
      if (e.t !== 'transfer') continue;
      const paid = e.from === 'house' ? e.amount : take(e.from, e.amount);
      if (e.to !== 'house') give(e.to, paid);
      // The hand records what really moved, so its history matches the ledger.
      if (paid !== e.amount) {
        const short = e.amount - paid;
        for (const hs of hand.seats) {
          if (hs.seat === e.from) hs.stack += short;
          if (hs.seat === e.to) hs.stack -= short;
        }
        e.amount = paid;
      }
    }
  }

  /**
   * A move sent with the turn it was for (TurnKey: the hand's number and event
   * count, as the player's view showed them) is refused once that turn has
   * passed, before the move itself is checked: a tap that arrives after its turn
   * (on a slow connection, usually the second of two) must not be played on a
   * later street. A part left out is not checked, so a page from before they
   * were sent plays as it always did; one that isn't a number (NaN) matches no
   * turn. Only a seated player's key is checked: they see the live table, but
   * a spectator may watch it running behind, and the answer must not tell them
   * where the live hand is (they are refused further on, whatever they send).
   */
  private checkTurn(playerId: PlayerId, sentFor: TurnKey, message: string) {
    if (!this.seatOf(playerId)) return;
    const hand = this.state.hand;
    if (sentFor.handNumber !== undefined && sentFor.handNumber !== hand?.input.handNumber) throw new ActionError(message);
    if (sentFor.at !== undefined && sentFor.at !== hand?.events.length) throw new ActionError(message);
  }

  /**
   * The live hand, for a move by someone dealt into it. Someone without a seat
   * is refused first, with the same answer whatever the live hand is doing: a
   * spectator may watch the table running behind, and "no hand is being played"
   * against "you are not in this hand" would tell them, as it happens, when
   * each live hand ends.
   */
  private liveHandFor(playerId: PlayerId): HandState {
    const seat = this.seatOf(playerId);
    // The same for someone who sat down while watching on a delay and isn't dealt in yet (#472).
    if (!seat || this.shownTo(playerId) !== null) throw new ActionError('you are not in this hand');
    const hand = this.state.hand;
    if (!hand || hand.phase === 'complete') throw new ActionError('no hand is being played');
    if (this.state.paused) throw new ActionError('the game is paused');
    if (!hand.seats.some((x) => x.seat === seat.seat)) throw new ActionError('you are not in this hand');
    return hand;
  }

  handLive() {
    return !!this.state.hand && this.state.hand.phase !== 'complete';
  }

  /** In the live hand with cards (not folded out of it). */
  private inHand(playerId: PlayerId) {
    const seat = this.seatOf(playerId);
    if (!seat || !this.handLive()) return false;
    return this.state.hand!.seats.some((x) => x.seat === seat.seat);
  }

  /**
   * A cash player leaving (or removed) mid-hand folds, unless they are all in
   * or the betting is over (the run-it-twice vote): their chips are already in
   * the pot and they have no more decisions to make, so
   * the hand plays out for them and they go when it ends (a run-it-twice vote
   * counts as once).
   */
  private leaveHand(playerId: PlayerId) {
    const seat = this.seatOf(playerId);
    const hand = this.state.hand;
    const hs = seat && hand ? hand.seats.find((x) => x.seat === seat.seat) : undefined;
    // Someone who called an all-in with chips behind has nothing left to decide during the vote either.
    if (!hand || !hs || hs.folded || !(hs.allIn || hand.phase === 'rit-vote')) return this.foldIfLive(playerId);
    if (hand.phase === 'rit-vote' && hs.ritVote === null) {
      engine.voteRunItTwice(hand, hs.seat, false);
      this.afterEngine(false);
    }
  }

  private foldIfLive(playerId: PlayerId) {
    const seat = this.seatOf(playerId);
    const hand = this.state.hand;
    if (!seat || !hand || hand.phase === 'complete') return;
    engine.foldOutOfTurn(hand, seat.seat);
    this.afterEngine(false);
  }

  /** The player turns their time bank on: it is added to their clock now and spent only past the normal time. */
  useTimeBank(playerId: PlayerId, sentFor: TurnKey = {}) {
    this.checkTurn(playerId, sentFor, "Your time bank wasn't started: the turn it was for is over.");
    const hand = this.liveHandFor(playerId);
    const seat = this.seatOf(playerId)!;
    const turn = this.state.turn;
    if (!turn || hand.toAct !== seat.seat || turn.seat !== seat.seat) throw new ActionError('not your turn');
    if (turn.deadline === null) throw new ActionError('there is no clock at this table');
    if (turn.usingBank) return;
    if (seat.timeBank <= 0) throw new ActionError('your time bank is empty');
    turn.usingBank = true;
    turn.bankFrom = turn.deadline;
    turn.deadline += seat.timeBank * 1000;
    this.sync();
  }

  /**
   * A coach tip for this player's decision now (hand:tip). It is for the one
   * person dealt into a hand against nothing but practice bots, and every
   * check is made again here, so an edited browser gets nothing: the rule as
   * it stood at the deal, the rule as it stands now, the seat, the turn and
   * the exact decision asked about. It changes no state, tells nobody, and
   * never touches the table's randomness, so the hand plays out exactly as it
   * would have. `beforeWork` runs only when a tip is about to be worked out
   * (every check passed, nothing cached), so limits count real work only; it
   * refuses by throwing.
   *
   * Every refusal throws at once. The tip itself comes back as a promise: it
   * is worked out on the coach's own thread (`deps.tips`), from the hand as
   * this seat sees it and nothing else, and it fails with "the coach is busy"
   * when that thread can't answer in time.
   */
  coachTip(playerId: PlayerId, handNumber: number, at: number, beforeWork: () => void = () => {}): Promise<CoachTip> {
    const s = this.state;
    if (this.isTournament) throw new ActionError('no tips in tournaments');
    const hand = this.liveHandFor(playerId);
    if (s.coach?.handNumber !== hand.input.handNumber || s.coach.person !== playerId || this.soloPersonOf(hand) !== playerId)
      throw new ActionError('tips are only for hands where everyone else is a bot');
    // By player and by seat: a seat shuffled or taken over since the deal is not this hand's.
    const seat = this.seatOf(playerId)!;
    const hs = hand.seats.find((x) => x.playerId === playerId);
    const turn = s.turn;
    const drawing = hand.phase === 'drawing';
    if (!hs || !turn || hs.seat !== seat.seat || turn.seat !== hs.seat || hand.toAct !== hs.seat || (!drawing && hand.phase !== 'betting')) throw new ActionError('not your turn');
    if (handNumber !== hand.input.handNumber || at !== hand.events.length) throw new ActionError('that turn is over');
    const cached = this.tipCache;
    if (cached?.key === turn.key && cached.playerId === playerId) return cached.tip;
    const legal = drawing ? null : engine.legalActions(hand, hs.seat);
    if (!drawing && !legal) throw new ActionError('not your turn');
    beforeWork();
    const tip = this.tips.work({
      seen: seenBy(hand, hs.seat),
      seat: hs.seat,
      legal,
      drawMax: drawing ? (hand.input.game.streets[hand.street]?.drawMaxDiscard ?? 0) : 0,
      // Its own stream, from the turn and the player: the table's randomness is for the deal and the bots.
      seed: hashKey(`${turn.key}|${playerId}`),
      handNumber,
      at,
    });
    const entry = { key: turn.key, playerId, tip };
    this.tipCache = entry;
    // One that couldn't be worked out (the coach was busy) is asked for afresh next time.
    tip.catch(() => {
      if (this.tipCache === entry) this.tipCache = null;
    });
    return tip;
  }

  /** Anyone at the table may peek at the cards a hand that ended early would have dealt. Only they see them. */
  rabbitHunt(playerId: PlayerId) {
    const s = this.state;
    const hand = s.hand;
    if (!hand || hand.phase !== 'complete') throw new ActionError('you can rabbit hunt once the hand is over');
    if (!rabbitCards(hand, s.settings.play.rabbitHunt)) throw new ActionError('there are no cards to rabbit hunt');
    const r = s.rabbit && s.rabbit.handNumber === hand.input.handNumber ? s.rabbit : (s.rabbit = { handNumber: hand.input.handNumber, playerIds: [] });
    if (r.playerIds.includes(playerId)) return;
    r.playerIds.push(playerId);
    this.onChange();
  }

  /** The time bank pays for whatever time was used past the normal clock. */
  private spendBank(seat: SeatState) {
    const turn = this.state.turn;
    if (!turn || turn.seat !== seat.seat || !turn.usingBank || turn.bankFrom === null) return;
    // Acting before a bank turned on early has started costs nothing.
    const used = Math.max(0, Math.ceil((this.clock.now() - turn.bankFrom) / 1000));
    seat.timeBank = Math.max(0, seat.timeBank - used);
  }

  /** After any engine call: finish the hand or restart the turn clock. */
  private afterEngine(notify = true) {
    const hand = this.state.hand;
    if (hand?.phase === 'complete' && this.state.handStartedAt !== null) this.finishHand();
    if (notify) this.sync();
  }

  // ---------------------------------------------------------------- between hands

  /** Everyone who could be dealt in: seated, not sitting out, with chips. */
  private activePlayers() {
    return this.state.seats.filter((s): s is SeatState => !!s && !s.sittingOut && s.stack > 0);
  }

  private finishHand() {
    const s = this.state;
    const hand = s.hand!;
    const now = this.clock.now();
    this.autoShowBounty(hand);
    // The bots' reasons go with the hand they explain. s.coach stays until the next deal, so the view keeps the flag
    // that shows the button for them.
    const coach = s.coach?.handNumber === hand.input.handNumber ? { person: s.coach.person, notes: [...s.coach.notes] } : undefined;
    const record: HandRecord = { handNumber: s.handNumber, startedAt: s.handStartedAt!, endedAt: now, hand, ...(coach ? { coach } : {}) };
    s.history.push(record);
    if (s.history.length > HISTORY_LIMIT) s.history.splice(0, s.history.length - HISTORY_LIMIT);
    if (realGameHand(hand.seats, (id) => !!this.botBadge(id))) s.realGame = true;
    s.handStartedAt = null;
    s.turn = null;
    s.ritDeadline = null;

    for (const hs of hand.seats) {
      const seat = s.seats[hs.seat];
      if (seat && seat.playerId === hs.playerId) seat.stack = hs.stack;
    }

    this.queuedChipsLand();
    if (!this.isTournament) this.settleSideGames(hand);
    const report = this.tournament ? handReport(record, s.seats) : null;
    this.leaversGo();

    this.onHandFinished(record);
    if (this.tournament && report) this.tournament.handEnded(report);

    // An all-in runout is shown a street at a time (runoutMs), so the next hand waits for it too.
    this.afterHand(now, (hand.showdown ? s.settings.timing.showdownSeconds : s.settings.timing.nextHandDelaySeconds) * 1000 + runoutMs(hand.events));
  }

  /**
   * Cash, after a crash: the table was saved while hand `past` was being played, and the hand was saved as
   * finished before the server went down (a table is saved up to half a second after it changes; a hand at
   * once). Closes the hand with its saved result instead of playing it again (issue #224): every stack is
   * as the hand left it, then queued chips, leavers, busted players and the next deal go on as after any
   * hand. Its house fee joins the fee total and its 7-2 bounties are logged, as after any hand. The hand
   * itself isn't kept to show again here (its history has it), and a Nit round isn't settled from it. False, changing nothing, when `past` is not the hand saved in progress. Call before resume().
   */
  closeSavedHand(past: PastHand): boolean {
    const s = this.state;
    const hand = s.hand;
    if (this.isTournament || !hand || !this.handLive() || past.handNumber !== s.handNumber) return false;
    if (past.handId && hand.input.handId && past.handId !== hand.input.handId) return false;
    // Stacks at the end of the hand, then whatever a show after it moved (as the replayer reads them).
    let end: Record<number, number> | null = null;
    for (const e of past.events) {
      if (e.t === 'hand-end') end = { ...e.stacks };
      else if (e.t === 'transfer' && end) {
        if (e.from !== 'house' && end[e.from] !== undefined) end[e.from] -= e.amount;
        if (e.to !== 'house' && end[e.to] !== undefined) end[e.to] += e.amount;
      }
    }
    if (!end) return false;
    for (const x of past.seats) {
      const seat = s.seats[x.seat];
      if (seat && seat.playerId === x.playerId && end[x.seat] !== undefined) seat.stack = end[x.seat];
    }
    for (const key of ['turn', 'next', 'rit', 'bot'] as const) this.clearTimer(key);
    s.hand = null;
    s.handStartedAt = null;
    s.turn = null;
    s.ritDeadline = null;
    if (realGameHand(past.seats, (id) => !!this.botBadge(id))) s.realGame = true;
    this.log(`Hand #${past.handNumber} had already ended when the server stopped, so it was closed with its saved result`);
    this.queuedChipsLand();
    this.feeAndBounty(past);
    this.leaversGo();
    this.afterHand(this.clock.now(), s.settings.timing.nextHandDelaySeconds * 1000);
    return true;
  }

  /** After a hand: queued chips and stack edits land, and time banks refill. */
  private queuedChipsLand() {
    const s = this.state;
    for (const seat of s.seats) {
      if (!seat) continue;
      if (seat.pendingStack !== null) {
        this.ledgerEdit(seat.playerId, seat.pendingStack - seat.stack);
        seat.stack = seat.pendingStack;
        seat.pendingStack = null;
        if (seat.stack > 0 && seat.sitOutReason === 'busted') {
          seat.sittingOut = false;
          seat.sitOutReason = null;
        }
      }
      if (seat.pendingChips) {
        seat.stack += seat.pendingChips;
        seat.pendingChips = 0;
      }
      seat.handsSinceRefill++;
      const refill = s.settings.timing.timeBankRefillHands;
      if (refill > 0 && seat.handsSinceRefill >= refill) {
        seat.timeBank = s.settings.timing.timeBankSeconds;
        seat.handsSinceRefill = 0;
      }
    }
  }

  /** After a hand: leavers go, and busted players sit out (a bot buys back in). */
  private leaversGo() {
    const s = this.state;
    this.leftAfterHand = { handNumber: s.handNumber, players: new Set(s.seats.flatMap((x) => (x?.leaveAfterHand ? [x.playerId] : []))) };
    for (const seat of s.seats) {
      if (!seat) continue;
      if (seat.leaveAfterHand) {
        if (this.isTournament) s.seats[seat.seat] = null;
        else this.removeSeat(seat);
      } else if (seat.stack === 0 && !this.isTournament) {
        if (this.isBot(seat.playerId)) this.botBusted(seat);
        else {
          seat.sittingOut = true;
          seat.sitOutReason = 'busted';
        }
      }
    }
  }

  /** After a hand: a stop asked for during it takes effect, or the next deal is set `delayMs` after `now`. */
  private afterHand(now: number, delayMs: number) {
    const s = this.state;
    if (s.stopAfterHand) {
      s.started = false;
      s.stopAfterHand = false;
      this.revealHands();
    }
    // The director hears the result at once, so a hand that ended the event (or one ending after it was cancelled) is the last.
    const auto = this.isTournament ? !this.tournament?.over?.() : s.settings.timing.autoStartNextHand;
    s.nextHandAt = s.started && auto ? now + delayMs : null;
  }

  /** 7-2 bounty with auto-show: turn up a winning 7-2 nobody saw, which pays the bounty before stacks are read. */
  private autoShowBounty(hand: HandState) {
    const active = hand.input.modifiers.find((m) => m.id === bounty72Schema.id);
    if (!active) return;
    const cfg = active.settings as ReturnType<typeof bounty72Schema.get>;
    if (!cfg.autoShow) return;
    for (const seat of sevenDeuceWinners(hand, cfg, false)) engine.show(hand, seat, [0, 1]);
  }

  /** The between-hands pipeline. Returns false when no hand could start. */
  private deal(): boolean {
    if (!this.isTournament) return this.dealHand();
    // A tournament table never stops: it holds, and a later level or poke deals.
    try {
      const dealt = this.dealHand();
      if (dealt) this.dealFailure = null;
      return dealt;
    } catch (e) {
      this.dealFailed(e);
      return false;
    }
  }

  private dealFailed(e: unknown) {
    const why = e instanceof Error ? e.message : String(e);
    if (why === this.dealFailure) return;
    this.dealFailure = why;
    // An ActionError's reason is for players; anything else (a bad level, a bug) is for the server log.
    if (e instanceof ActionError) this.log(`Couldn't deal: ${why}`);
    else {
      this.log("Couldn't deal: this level cannot be dealt");
      this.logError(`table ${this.state.id}: dealing failed`, e);
    }
  }

  private dealHand(): boolean {
    const s = this.state;
    const now = this.clock.now();
    s.nextHandAt = null;
    this.applyPendingSettings();
    if (s.paused) return false;
    // Dealer's choice: no pick clock runs out while no hand can be dealt.
    const none = () => {
      if (!this.isTournament) this.choice.hold();
      return false;
    };
    // Tournament tables also wait for their director (start time, breaks, hand-for-hand).
    if (!s.started) return none();
    if (this.tournament && this.tournament.gate(now) !== 'deal') return false;

    // Busted players can't be dealt in; nor can anyone sitting out (cash).
    for (const seat of s.seats) {
      // A bot with no chips buys back in, even one already marked busted.
      if (seat && seat.stack === 0 && !this.isTournament && this.isBot(seat.playerId)) {
        this.botBusted(seat);
        continue;
      }
      if (seat && seat.stack === 0 && !this.isTournament && !seat.sittingOut) {
        seat.sittingOut = true;
        seat.sitOutReason = 'busted';
      }
    }
    const offline = (seat: SeatState) => !this.isOnline(seat.playerId);
    const candidates = this.dealCandidates();
    if (candidates.length < 2) return none();
    // Bots don't play on by themselves at a cash table: someone has to be there.
    const here = (x: SeatState) => !this.isBot(x.playerId) && !(offline(x) && this.offlineFor(x) > s.settings.seating.offlineGraceSeconds * 1000);
    if (!this.isTournament && candidates.some((x) => this.isBot(x.playerId)) && !candidates.some(here)) return none();
    // Nobody has played yet (or a game is restarting): deal everyone in free.
    if (candidates.filter((x) => !x.isNew).length < 2) for (const x of candidates) x.isNew = false;

    const plannerSeats = this.plannerSeatsOf(candidates);
    const maxSeats = s.seats.length;
    // Dealer's choice at a table that hasn't dealt yet: the first chooser gets the first button.
    const chosen = this.isTournament ? null : this.choice.firstButton(candidates);
    const firstButton = chosen ?? candidates[this.rng(candidates.length)].seat;
    /** `fromButton`: plan as a first hand from that button, ignoring the blinds on record. */
    const planFor = (setup: HandSetup, bombPot: { amount: number } | null = null, fromButton: number | null = null) =>
      planForcedBets({
        game: setup.game,
        stakes: setup.stakes,
        maxSeats,
        seats: plannerSeats,
        lastBigBlindSeat: fromButton !== null ? null : (s.positions?.bigBlind ?? null),
        lastSmallBlindSeat: fromButton !== null ? null : (s.positions?.smallBlind ?? null),
        // The planner puts a first blinds hand's button on the first player dealt in from lastButton on, and a stud
        // hand's on the one after it, as it moves on each hand: so a first stud hand is given the seat before the
        // chooser's.
        lastButton: fromButton ?? s.positions?.button ?? (chosen !== null && setup.game.forcedBets === 'ante-bring-in' ? (chosen - 1 + maxSeats) % maxSeats : firstButton),
        mode: this.isTournament ? 'tournament' : 'cash',
        straddles: this.isTournament ? 'off' : s.settings.play.straddle,
        bombPot,
      });
    /**
     * A cash hand the usual rules would deal to fewer than two (new players and missed blinds waiting for the button
     * to pass, which it can't while no hand is dealt) starts the game afresh instead: everyone is dealt in free, as
     * when a game starts.
     */
    const planDealable = (setup: HandSetup) => {
      const first = planFor(setup);
      if (first.dealtIn.length >= 2 || this.isTournament) return first;
      for (const x of plannerSeats) {
        x.isNew = false;
        x.missedBigBlind = false;
        x.missedSmallBlind = false;
        x.waitForBigBlind = false;
      }
      return planFor(setup);
    };
    // A deal that can't go ahead leaves the rotation (and a Dealer's choice orbit) as it was, so no game is skipped or
    // cut short.
    const rotationBefore = { ...s.rotation };
    let choiceBefore: typeof s.choice;
    const cannotDeal = () => {
      s.rotation = rotationBefore;
      if (choiceBefore) s.choice = choiceBefore;
      return none();
    };
    let setup = this.handSetup();
    let plan = planDealable(setup);
    if (plan.dealtIn.length < 2) return none();
    // Dealer's choice: the table waits for the next game to be picked, or a new pick starts with this hand.
    if (!this.isTournament) {
      const gate = this.choice.gate(candidates, plan.dealtIn.length);
      if (gate === 'wait') return false;
      if (gate === 'changed') {
        setup = this.handSetup();
        plan = planDealable(setup);
        if (plan.dealtIn.length < 2) return none();
      }
    }
    // Mixed games: the step may end with this hand's button (orbits), which changes the game.
    const rotation = nextRotation(s.settings.game.rotation, s.rotation, s.positions?.button ?? null, plan.button, maxSeats);
    s.rotation = rotation.state;
    if (rotation.switched) {
      setup = this.handSetup();
      plan = planDealable(setup);
      // The new game can put the button somewhere else (after stud, the blinds pick up where they left off),
      // so the new step's orbit starts at the button this hand is really dealt with.
      s.rotation.anchor = plan.button;
      if (plan.dealtIn.length < 2) return cannotDeal();
    }
    const sideGames = this.sideGames();
    let bombPot = false;
    if (!this.isTournament) {
      const cfg = bombPotSchema.get(s.settings);
      if (bombPotDue(cfg, { handsSince: sideGames.handsSinceBombPot, requested: sideGames.bombPotNext, rng: this.rng })) {
        const bomb = this.bombPotSetup(setup, cfg.gameId, cfg.betting);
        // A bomb pot in a stud game (there are no blinds on record) is dealt from the button the stud hand would have
        // had, so it takes that hand's place in the orbit, as a bomb pot does in the blind games.
        const fromButton = setup.game.forcedBets === 'blinds' ? null : plan.button;
        const bombPlan = bomb && planFor(bomb, { amount: cfg.bigBlinds * bomb.stakes.bigBlind }, fromButton);
        if (bomb && bombPlan && bombPlan.dealtIn.length >= 2 && bombPlan.dealtIn.length <= bomb.game.maxPlayers) {
          setup = bomb;
          plan = bombPlan;
          bombPot = true;
        } else if (sideGames.bombPotNext) {
          this.log("Couldn't deal a bomb pot: it needs a game with a flop and blinds");
        }
      }
    }

    // Players sitting out whom the blinds passed now owe them.
    // A bomb pot takes no blinds, so nobody misses one, and debts stay owed until a normal hand.
    // The blind positions still move on one seat, as after any hand.
    if (!this.isTournament && s.positions && !bombPot) {
      const sittingOut = s.seats.filter((x): x is SeatState => !!x && !plan.dealtIn.includes(x.seat) && !plan.waiting.includes(x.seat)).map((x) => x.seat);
      const passed = blindsPassed(plan, s.positions.bigBlind, sittingOut, maxSeats);
      for (const seat of passed.missedBig) s.seats[seat]!.missedBigBlind = true;
      for (const seat of passed.missedSmall) s.seats[seat]!.missedSmallBlind = true;
    }
    for (const seatNo of bombPot ? [] : plan.dealtIn) {
      const seat = s.seats[seatNo]!;
      seat.isNew = false;
      seat.missedBigBlind = false;
      seat.missedSmallBlind = false;
    }
    if (s.settings.game.rotation.enabled) s.rotation.hands++;
    if (!this.isTournament) {
      choiceBefore = s.choice && { ...s.choice };
      this.choice.dealt(plan.dealtIn.length);
    }

    const dealt = new Set(plan.dealtIn);
    const fair = this.fairDeal(candidates.filter((x) => dealt.has(x.seat)).map((x) => x.playerId));
    let input: HandInput = {
      handId: `${s.id}-${s.handNumber + 1}`,
      handNumber: s.handNumber + 1,
      game: setup.game,
      betting: setup.betting,
      stakes: setup.stakes,
      maxSeats,
      seats: candidates
        .filter((x) => dealt.has(x.seat))
        .map((x) => ({ seat: x.seat, playerId: x.playerId, stack: x.stack, away: x.sittingOut || (offline(x) && this.offlineFor(x) > s.settings.seating.offlineGraceSeconds * 1000) })),
      button: plan.button,
      buttonDead: plan.buttonDead,
      posts: plan.posts,
      deck: deckFromSeed(fair.handSeed),
      // Only hands dealt before `fair` use this.
      reshuffleSeed: 0,
      fair,
      options: {
        boards: 1,
        bombPot,
        runItTwice: this.isTournament ? 'off' : s.settings.play.runItTwice,
        showdown: s.settings.play.revealAllAtShowdown ? 'show-all' : 'muck-losers',
        fixedLimitCap: s.settings.play.fixedLimitCap,
        uncappedHeadsUp: s.settings.play.uncappedHeadsUp,
        trimExcessBets: s.settings.play.trimExcessBets,
      },
      modifiers: this.isTournament ? [] : enabledModifiers(s.settings),
    };
    for (const m of input.modifiers) {
      const mod = modifierRegistry.get(m.id);
      if (mod?.beforeHand) input = mod.beforeHand(input, m.settings, this.rng);
    }

    let hand: HandState;
    try {
      hand = engine.startHand(input);
    } catch (e) {
      // A setting that can't be dealt (e.g. too many players for the deck): tell the table and stop.
      // Tournament tables hold instead (see deal()).
      if (e instanceof ActionError && !this.isTournament) {
        this.log(`Couldn't deal: ${e.message}`);
        s.started = false;
        return cannotDeal();
      }
      throw e;
    }
    if (rotation.switched) {
      const step = s.settings.game.rotation.steps[s.rotation.step];
      this.log(`Switching to ${gameTitle(step.gameId, step.betting)}`);
    }
    s.handNumber = input.handNumber;
    s.hand = hand;
    // Two people dealt in, counted by who is really a bot (a person's id may start with 'bot-'), and at the deal, so a
    // hand that never finishes still counts: tips are off here for good.
    if (hand.seats.filter((x) => !this.isBot(x.playerId)).length >= 2) s.realGame = true;
    // Coach tips and the bots' reasons are settled here, for this hand only, from who was dealt in.
    const person = this.soloPersonOf(hand);
    s.coach = person ? { handNumber: input.handNumber, person, notes: [] } : null;
    this.tipCache = null;
    this.fairDealt();
    s.handNames ??= {};
    for (const x of hand.seats) {
      const seat = s.seats[x.seat];
      if (seat?.playerId === x.playerId) s.handNames[x.playerId] = seat.name;
    }
    if (!this.isTournament) {
      sideGames.bombPotNext = false;
      sideGames.handsSinceBombPot = bombPot ? 0 : sideGames.handsSinceBombPot + 1;
      this.maybeStartNitRound(plan.dealtIn, setup.stakes.bigBlind);
    }
    s.handStartedAt = now;
    s.positions = { button: plan.button, smallBlind: plan.smallBlindSeat, bigBlind: plan.bigBlindSeat };
    if (s.settings.blindSchedule.enabled) {
      s.level.hands++;
      if (s.level.runningSince === null) s.level.runningSince = now;
    }
    this.tournament?.handStarted(s.handNumber);
    if (hand.phase === 'complete') this.finishHand();
    return true;
  }

  /** The game a bomb pot is dealt in: the table's, or the bomb pot game. Null when it can't be a bomb pot. */
  private bombPotSetup(setup: HandSetup, gameId: string, betting: BettingKind): HandSetup | null {
    let next = setup;
    if (gameId) {
      try {
        next = { ...setup, game: variants.get(gameId).spec, betting };
      } catch {
        return null;
      }
    }
    if (next.game.family !== 'flop' || next.game.forcedBets !== 'blinds' || next.stakes.bigBlind < 1) return null;
    // Dealt in place of a stud hand, the table's ante is the stud ante, which a blind game doesn't post (D29). A bomb
    // pot's own posts replace the blinds and antes anyway, so its stakes keep none, and the top bar, hand history and
    // hand search don't show a stud ante on a hold'em hand (#397). A stud-only table has no small blind either: the
    // hold'em hand gets half its big blind, as a Dealer's choice menu with blind games does, so it doesn't read
    // "NLH 0/0.50" or lose its chip colours. Nobody posts it.
    if (setup.game.forcedBets === 'ante-bring-in') {
      const stakes = { ...next.stakes, ante: 0 };
      if (stakes.smallBlind === 0 && stakes.bigBlind > 1) stakes.smallBlind = Math.floor(stakes.bigBlind / 2);
      next = { ...next, stakes };
    }
    return next;
  }

  private offlineFor(seat: SeatState) {
    const since = this.offlineSince.get(seat.playerId);
    if (since !== undefined) return this.clock.now() - since;
    return this.isOnline(seat.playerId) ? 0 : this.clock.now() - this.upSince;
  }

  /** Game, betting and stakes for the next hand: tournament level, rotation step or table settings, with the blind schedule. */
  handSetup(): HandSetup {
    const settings = this.state.settings;
    if (this.tournament) {
      const level = this.tournament.level();
      const game = variants.get(level.gameId).spec;
      return { game, betting: level.betting ?? game.defaultBetting, stakes: fillStakes(level.stakes, game) };
    }
    let gameId = settings.game.gameId;
    let betting: BettingKind = settings.game.betting;
    const rotation = settings.game.rotation;
    if (rotation.enabled && rotation.steps.length) {
      const step = rotation.steps[this.state.rotation.step % rotation.steps.length];
      gameId = step.gameId;
      betting = step.betting;
    }
    // Dealer's choice: the game picked (or the table's own before the first pick).
    const picked = this.choice.setup();
    if (picked) ({ gameId, betting } = picked);
    const game = variants.get(gameId).spec;
    // Only a schedule in use moves the level on.
    const levelIndex = settings.blindSchedule.enabled && settings.blindSchedule.levels.length ? this.currentLevelIndex() : 0;
    return { game, betting, stakes: cashHandStakes(settings, levelIndex, game) };
  }

  /** Blind schedule: moves up a level when its time or hand count is used up. */
  private currentLevelIndex() {
    const s = this.state;
    const sched = s.settings.blindSchedule;
    const now = this.clock.now();
    for (;;) {
      const level = sched.levels[s.level.index];
      if (!level || s.level.index >= sched.levels.length - 1) break;
      const elapsed = s.level.elapsedMs + (s.level.runningSince !== null ? now - s.level.runningSince : 0);
      const done = sched.countdown === 'hands' ? s.level.hands >= level.hands : elapsed >= level.minutes * 60_000;
      if (!done) break;
      s.level = { index: s.level.index + 1, elapsedMs: sched.countdown === 'hands' ? 0 : elapsed - level.minutes * 60_000, runningSince: s.level.runningSince !== null ? now : null, hands: 0 };
      this.log(`Blinds are now ${this.money(sched.levels[s.level.index].smallBlind)}/${this.money(sched.levels[s.level.index].bigBlind)}`);
    }
    return Math.min(s.level.index, sched.levels.length - 1);
  }

  /** Seats that can be dealt into the next hand: chips, and at a cash table sitting in and here (or dealt to while away). */
  private dealCandidates(): SeatState[] {
    const s = this.state;
    return s.seats.filter((x): x is SeatState => {
      if (!x || x.stack <= 0) return false;
      if (this.isTournament) return true;
      if (x.sittingOut) return false;
      // Offline players are sat out unless the table deals to away players.
      if (!this.isOnline(x.playerId) && !s.settings.seating.dealToAway && this.offlineFor(x) > s.settings.seating.offlineGraceSeconds * 1000) return false;
      return true;
    });
  }

  private plannerSeatsOf(candidates: SeatState[]): PlannerSeat[] {
    return candidates.map((x) => ({
      seat: x.seat,
      playerId: x.playerId,
      stack: x.stack,
      isNew: x.isNew,
      missedSmallBlind: x.missedSmallBlind,
      missedBigBlind: x.missedBigBlind,
      waitForBigBlind: x.waitForBigBlind,
      straddle: x.straddle,
    }));
  }

  /**
   * Mixed games: the rotation step the next cash hand will most likely play, for the "next hand" preview. A step
   * counted in hands ends when its hands are used up; one counted in orbits when the next button reaches the seat
   * where it began, so this plans the next button the way the deal would. Changes nothing; the deal decides.
   */
  previewRotationStep(): number {
    const s = this.state;
    const rot = s.settings.game.rotation;
    if (!rot.enabled || !rot.steps.length) return 0;
    const r = s.rotation;
    const step = rot.steps[r.step % rot.steps.length];
    if (step.unit === 'hands') return nextRotation(rot, r, null, 0, s.seats.length).state.step;
    // Before the first hand, or after the seats were shuffled, the orbit starts with the next hand.
    if (this.isTournament || !s.positions || r.anchor === null) return r.step;
    const seats = this.dealCandidates();
    if (seats.length < 2) return r.step;
    const plan = planForcedBets({
      game: variants.get(step.gameId).spec,
      stakes: s.settings.stakes,
      maxSeats: s.seats.length,
      seats: this.plannerSeatsOf(seats),
      lastBigBlindSeat: s.positions.bigBlind,
      lastSmallBlindSeat: s.positions.smallBlind,
      lastButton: s.positions.button,
      mode: 'cash',
      straddles: 'off',
      bombPot: null,
    });
    return nextRotation(rot, r, s.positions.button, plan.button, s.seats.length).state.step;
  }

  /**
   * Mixed games: the game the rotation is on, how many more hands of it there are, and the game after it, for the
   * table view (#373). Later steps that play the same game count as more of it. A change to the rotation made during
   * a hand starts it afresh at the next deal, so that is the one counted. Null at a tournament, without a rotation, or
   * when every step plays the same game. Changes nothing.
   */
  rotationProgress(): RotationView | null {
    const s = this.state;
    if (this.isTournament) return null;
    const pending = s.pendingSettings ? applyAtNextHand(s.settings, s.pendingSettings).settings.game.rotation : null;
    const fresh = !!pending && JSON.stringify(pending) !== JSON.stringify(s.settings.game.rotation);
    const rot = fresh ? pending! : s.settings.game.rotation;
    const r: RotationState = fresh ? { step: 0, hands: 0, orbits: 0, anchor: null } : s.rotation;
    if (!rot.enabled || !rot.steps.length) return null;
    const at = r.step % rot.steps.length;
    const step = rot.steps[at];
    const stepAt = (i: number) => rot.steps[(at + i) % rot.steps.length];
    let ahead = 1;
    while (ahead < rot.steps.length && stepAt(ahead).gameId === step.gameId && stepAt(ahead).betting === step.betting) ahead++;
    if (ahead >= rot.steps.length) return null;
    const next = stepAt(ahead);
    return {
      gameId: step.gameId,
      betting: step.betting,
      gameName: gameTitle(step.gameId, step.betting),
      dealt: r.hands,
      handsLeft: this.handsLeftInGame(rot, { ...r, step: at }, ahead),
      next: { gameId: next.gameId, betting: next.betting, gameName: gameTitle(next.gameId, next.betting) },
    };
  }

  /**
   * Hands still to deal before the rotation moves to another game: the rest of step `r.step` and of the `steps - 1`
   * steps after it, which play the same game. A step counted in hands has its count. Orbits are played forward with
   * the forced-bet planner from the button as it stands, with the players who would be dealt in now, the way the deal
   * moves it. A seat that has just emptied can make the button stand on it or skip a seat, but only in the first two
   * hands; once those are past, each orbit still to come is a hand for each player. Nobody coming or going is assumed.
   * Null with fewer than two players to deal to.
   */
  private handsLeftInGame(rot: RotationSettings, r: RotationState, steps: number): number | null {
    const s = this.state;
    const stepAt = (i: number) => rot.steps[(r.step + i) % rot.steps.length];
    const players = this.dealCandidates().length;
    if (players < 2) return null;
    /** The hands of steps `from` to the last of this game, played from their start. */
    const rest = (from: number) => {
      let n = 0;
      for (let i = from; i < steps; i++) n += stepAt(i).unit === 'hands' ? stepAt(i).length : stepAt(i).length * players;
      return n;
    };
    /** The hands of step `i` still to deal, its progress being `st`, and whole orbits left. */
    const left = (st: RotationState, i: number) => Math.max(0, stepAt(i).length - (stepAt(i).unit === 'hands' ? st.hands : st.orbits)) * (stepAt(i).unit === 'hands' ? 1 : players);
    /** Steps `from` on are all counted in hands, so the button doesn't matter. */
    const handsOnly = (from: number) => Array.from({ length: steps - from }, (_, k) => stepAt(from + k)).every((x) => x.unit === 'hands');
    if (handsOnly(0)) return left(r, 0) + rest(1);
    // The orbit starts with the next hand (a new table, a reshuffle, or a smaller table): whole orbits are left.
    if (!s.positions || r.anchor === null) return left(r, 0) + rest(1);
    const seats = this.plannerSeatsOf(this.dealCandidates());
    // As the deal does: when nobody has played yet, everyone is dealt in free.
    if (seats.filter((x) => !x.isNew).length < 2) for (const x of seats) x.isNew = false;
    let positions = { ...s.positions };
    let state = { ...r };
    let i = 0;
    const planNext = () =>
      planForcedBets({
        game: variants.get(stepAt(i).gameId).spec,
        stakes: s.settings.stakes,
        maxSeats: s.seats.length,
        seats,
        lastBigBlindSeat: positions.bigBlind,
        lastSmallBlindSeat: positions.smallBlind,
        lastButton: positions.button,
        mode: 'cash',
        straddles: 'off',
        bombPot: null,
      });
    // Enough for the first two hands, then an orbit that may pass every seat of the table, twice over.
    for (let count = 0; count < 3 * (s.seats.length + 2); count++) {
      let plan = planNext();
      // As the deal does: a hand the usual rules would deal to fewer than two is dealt to everyone, free.
      if (plan.dealtIn.length < 2) {
        for (const x of seats) Object.assign(x, { isNew: false, missedBigBlind: false, missedSmallBlind: false, waitForBigBlind: false });
        plan = planNext();
      }
      if (plan.dealtIn.length < 2) return null;
      const settled = count >= 2;
      const moved = nextRotation(rot, state, positions.button, plan.button, s.seats.length);
      if (moved.switched) {
        // This hand starts the next step: another game's, or more of this one.
        if (i + 1 >= steps) return count;
        i++;
        if (settled || handsOnly(i)) return count + rest(i);
      } else if (stepAt(i).unit === 'hands' ? settled || handsOnly(i) : settled && moved.state.orbits > state.orbits) {
        // From this hand on, whole orbits (or the step's own count of hands) are left: an orbit ends with the hand
        // that comes round to its first seat again.
        return count + left(moved.state, i) + rest(i + 1);
      }
      state = { ...moved.state, hands: moved.state.hands + 1 };
      positions = { button: plan.button, smallBlind: plan.smallBlindSeat, bigBlind: plan.bigBlindSeat };
      for (const x of seats) {
        if (!plan.dealtIn.includes(x.seat)) continue;
        x.isNew = false;
        x.missedBigBlind = false;
        x.missedSmallBlind = false;
      }
    }
    return null;
  }

  // ---------------------------------------------------------------- clocks

  /**
   * Brings timers in line with the state, runs anything already due, and
   * tells listeners. Every public mutation ends here.
   */
  private sync() {
    this.noteSeats();
    this.upkeep();
    for (let guard = 0; guard < 20; guard++) {
      if (!this.step()) break;
    }
    // A hand that just ended may have freed seats.
    this.upkeep();
    this.noteSeats();
    this.armTimers();
    this.onChange();
  }

  /** Notes the time on every seat with someone in it (see takenSince). */
  private noteSeats() {
    const now = this.clock.now();
    this.state.seats.forEach((x, i) => {
      if (x) this.seatTakenAt[i] = now;
    });
  }

  /**
   * Someone has been in the seat, live, since `at`, though it may be free again (#435): a spectator on a delay shown
   * the table as it was then is answered as if it were still taken. Only what this server has seen since it started.
   */
  private takenSince(seat: number, at: number): boolean {
    this.noteSeats();
    return (this.seatTakenAt[seat] ?? -Infinity) > at;
  }

  /** Does one due thing. True if something changed and another pass is needed. */
  private step(): boolean {
    const s = this.state;
    if (s.paused || this.tournament?.busy()) return false;
    const now = this.clock.now();
    const hand = s.hand;
    // A vote clock with no vote left to run (the hand ended while the game was paused) would fire forever.
    if (s.ritDeadline !== null && hand?.phase !== 'rit-vote') s.ritDeadline = null;
    // Dealer's choice: a bot holding the Pick chip picks; a chooser who has gone passes it on.
    if (!this.isTournament && this.choice.tick()) return true;
    if (hand && hand.phase !== 'complete') {
      if (hand.phase === 'rit-vote') {
        // Nobody is to act during the vote. The last actor's turn clock would run out mid-vote and fire forever.
        s.turn = null;
        // Bots always say yes to running it twice.
        const botVoter = hand.seats.find((x) => !x.folded && x.ritVote === null && this.isBot(x.playerId));
        if (botVoter) {
          const seq = hand.events.length;
          engine.voteRunItTwice(hand, botVoter.seat, true);
          const level = this.botInfo(botVoter.playerId)?.level ?? 'normal';
          this.addNote(hand, () => plainNote(seq, botVoter.seat, level, 'rit-yes'));
          this.afterEngine(false);
          return true;
        }
        if (s.ritDeadline === null) s.ritDeadline = now + RIT_VOTE_SECONDS * 1000;
        if (now >= s.ritDeadline) {
          for (const x of hand.seats) if (!x.folded && x.ritVote === null && hand.phase === 'rit-vote') engine.voteRunItTwice(hand, x.seat, false);
          s.ritDeadline = null;
          this.afterEngine(false);
          return true;
        }
        return false;
      }
      s.ritDeadline = null;
      const toAct = hand.toAct;
      if (toAct === null) {
        s.turn = null;
        return false;
      }
      const key = `${hand.input.handId}:${hand.events.length}`;
      if (!s.turn || s.turn.key !== key) {
        // The first turn of a hand waits for the opening deal to be drawn (#527): browsers deal it a card at a time.
        // Only the deal before the first street is drawn that way; a bomb pot's first turn comes with its flop.
        const opening = hand.street === 0 && !hand.events.some((e) => e.t === 'action');
        const cardsEach = opening ? Math.max(0, ...hand.events.map((e) => (e.t === 'deal' ? e.cards.length : 0))) : 0;
        s.turn = this.newTurn(key, toAct, dealMs(cardsEach, s.seats.length));
      }
      const due = this.botDue();
      if (due !== null && now >= due) {
        this.botMove(toAct);
        return true;
      }
      const deadline = this.turnDeadline();
      if (deadline !== null && now >= deadline) {
        const seat = s.seats[toAct];
        // Out of normal time: the time bank takes over if there is any.
        if (seat && !s.turn.usingBank && s.turn.deadline !== null && seat.timeBank > 0 && s.settings.timing.autoActivateTimeBank && this.isOnline(seat.playerId) && !seat.sittingOut) {
          s.turn.usingBank = true;
          s.turn.bankFrom = s.turn.deadline;
          s.turn.deadline += seat.timeBank * 1000;
          return true;
        }
        this.timeOut(toAct);
        return true;
      }
      return false;
    }
    // Browsers warn about a hand dealt too soon after its commitment appeared, or without a seed they sent
    // (docs/FAIRNESS.md).
    const ready = this.fairReadyAt();
    // Put back for a seed that has since come in, or for a player who has gone: deal as soon as allowed.
    if (this.seedWait && s.nextHandAt !== null && ready < s.nextHandAt) {
      s.nextHandAt = Math.max(ready, now);
      // Still waiting if another seed is due: one player's wait can end a moment before another's (#526).
      this.seedWait = ready > (s.fair?.committedAt ?? 0) + this.fairLeadMs;
    }
    if (s.nextHandAt !== null && now >= s.nextHandAt) {
      if (now < ready) {
        s.nextHandAt = ready;
        this.seedWait = ready > (s.fair?.committedAt ?? 0) + this.fairLeadMs;
      } else {
        this.seedWait = false;
        this.deal();
      }
      return true;
    }
    // Nothing scheduled: a tournament table deals when its gate opens (never once its event is over), a running cash
    // table when enough players are back. A failed attempt leaves things as they were.
    if (s.nextHandAt === null && (!hand || hand.phase === 'complete')) {
      const auto = this.tournament ? !this.tournament.over?.() : s.started && s.settings.timing.autoStartNextHand && !s.stopAfterHand;
      if (auto && now < ready) {
        s.nextHandAt = ready;
        this.seedWait = ready > (s.fair?.committedAt ?? 0) + this.fairLeadMs;
        return true;
      }
      if (auto) {
        this.seedWait = false;
        return this.deal();
      }
    }
    return false;
  }

  /**
   * Cash table housekeeping between and around hands: frees the seats of
   * players offline too long, lets lapsed seat offers go, and holds each
   * free seat for the next waitlisted player who is online.
   */
  private upkeep() {
    if (this.isTournament) return;
    const s = this.state;
    const now = this.clock.now();
    const releaseMs = s.settings.seating.releaseOfflineSeatMinutes * 60_000;
    if (releaseMs > 0 && !s.paused) {
      for (const seat of s.seats) {
        if (!seat || seat.leaveAfterHand || this.isOnline(seat.playerId) || this.offlineFor(seat) < releaseMs) continue;
        const mins = s.settings.seating.releaseOfflineSeatMinutes;
        this.log(`${seat.name} has been offline for ${mins} ${mins === 1 ? 'minute' : 'minutes'}, so their seat is released`);
        if (this.inHand(seat.playerId)) {
          seat.leaveAfterHand = true;
          seat.released = true;
        } else this.removeSeat(seat);
      }
    }
    if (!s.settings.seating.waitlist) {
      if (s.waitlist?.length) this.log('The waitlist is off; everyone waiting was taken off it');
      s.waitlist = [];
      s.offers = [];
      return;
    }
    for (const o of this.offers().filter((x) => x.expiresAt <= now)) {
      this.log(`${this.queueName(o.playerId)} didn't take seat ${o.seat + 1} in time and left the waitlist`);
      this.leaveQueue(o.playerId);
    }
    // Seats taken some other way (the host moved someone in) are no longer on offer. Nor are seats a smaller table is
    // about to drop, or a seat it keeps for a player moving in (only taken when no other seat is free): whoever was
    // offered one stays on the waitlist for the next seat.
    const limit = this.seatLimit();
    const kept = new Set(this.moverSeats(limit, this.movers()));
    const offered = this.offers();
    s.offers = offered.filter((o) => !s.seats[o.seat] && o.seat < limit && !kept.has(o.seat));
    this.letGoOffersOverCap();
    this.letGoOffersBehind(offered);
    // While browsers still deal out the last hand's all-in runout, the seats of the players in it aren't offered
    // (openSeats leaves them out, see revealSeats); upkeep runs again when the runout has had time to show (upkeepDue).
    const open = this.openSeats();
    for (const entry of this.queue()) {
      if (!open.length) break;
      // Dealer's choice: a smaller game has every seat it can deal.
      const room = this.seatRoom(null);
      if (room !== null && room <= 0) break;
      if (this.offers().some((o) => o.playerId === entry.playerId) || !this.isOnline(entry.playerId)) continue;
      // A table that seats newcomers at random offers a random free seat too, so the waitlist isn't a way to pick one.
      const random = s.settings.seating.randomSeats && !this.can(entry.playerId, 'players');
      const seat = random ? open.splice(this.rng(open.length), 1)[0] : open.shift()!;
      // Someone watching on a delay sees the seat come free, and the offer, that much later: they get the same minute.
      const laterMs = this.shownTo(entry.playerId)?.showsNowInMs ?? 0;
      this.offers().push({ seat, playerId: entry.playerId, expiresAt: now + SEAT_OFFER_MS + laterMs });
      this.log(`Seat ${seat + 1} is free: ${entry.name} is next on the waitlist`);
    }
  }

  /**
   * Dealer's choice: a game is only picked when everyone counted fits (tableCount), and seats and approvals keep it
   * that way. An offer can still start to count after the pick: the host turns approval off, or gives its holder the
   * approve power (#453). Counted offers the smaller game has no room for are let go, the latest in the queue first,
   * and their holders stay on the waitlist for the next seat, rather than being refused until the offer lapses.
   */
  private letGoOffersOverCap() {
    const cap = this.choice.seatCap();
    if (!cap) return;
    const room = cap.cap - this.seatedCount();
    const place = new Map(this.queue().map((w, i) => [w.playerId, i]));
    const gone = this.goneInRunout();
    const counted = this.offers()
      .filter((o) => !this.seatOf(o.playerId) && !gone.has(o.playerId) && !this.needsApproval(o.playerId))
      .sort((a, b) => (place.get(a.playerId) ?? Infinity) - (place.get(b.playerId) ?? Infinity));
    if (counted.length <= room) return;
    const over = new Set(counted.slice(Math.max(0, room)));
    this.state.offers = this.offers().filter((o) => !over.has(o));
  }

  /**
   * Someone whose offer was just let go (`before` is the offers until then) stays on the waitlist for the next seat,
   * so the offers of everyone behind them in the queue are let go too, and upkeep offers the seats again in queue
   * order. Otherwise someone behind could take a seat first: with their own offer, or, at a Dealer's choice table, as
   * a request from an offer that doesn't count, which holds the room an earlier waiter would be offered (#453).
   */
  private letGoOffersBehind(before: SeatOffer[]) {
    const place = new Map(this.queue().map((w, i) => [w.playerId, i]));
    const kept = new Set(this.offers());
    const first = Math.min(...before.filter((o) => !kept.has(o) && place.has(o.playerId)).map((o) => place.get(o.playerId)!));
    if (first === Infinity) return;
    this.state.offers = this.offers().filter((o) => (place.get(o.playerId) ?? -1) < first);
  }

  /** When the last hand's all-in runout, if it had one, has been dealt out in the browsers (0 when it hadn't). */
  private revealUntil(): number {
    const last = this.state.history.at(-1);
    const ms = last ? runoutMs(last.hand.events) : 0;
    return ms ? last!.endedAt + ms : 0;
  }

  /** An all-in runout from the last hand is still being dealt out in the browsers (see revealSeats). */
  showingRunout(): boolean {
    return this.revealSeats().size > 0;
  }

  /**
   * The seats of everyone dealt into the last hand, while browsers are still dealing out its all-in runout. Browsers
   * show those players in their seats until the result (holdBack in runout.ts), so until then each seat stays taken
   * whether or not its player busted or left: it isn't offered from the waitlist, drawn for a random seat, sat in or
   * given to a bot, and Dealer's choice still counts its player. Anything else that answered differently would give
   * the result away early (#437). Seats that come free for other reasons are offered at once, as usual.
   */
  private revealSeats(): Set<number> {
    const last = this.state.history.at(-1);
    // Over once it has had time to show, or once a newer hand is dealt (browsers drop the runout for it).
    if (!last || last.handNumber !== this.state.handNumber || this.revealUntil() <= this.clock.now()) return new Set();
    return new Set(last.hand.seats.map((hs) => hs.seat));
  }

  /** When upkeep next has something to do: an offer running out, an offline seat to release, or a runout shown. */
  private upkeepDue(): number | null {
    if (this.isTournament) return null;
    const s = this.state;
    const times = this.offers().map((o) => o.expiresAt);
    // When a runout has been dealt out, a seat a player in it left can be offered, and the views lose that player.
    const reveal = this.revealUntil();
    if (reveal > this.clock.now()) times.push(reveal);
    const releaseMs = s.settings.seating.releaseOfflineSeatMinutes * 60_000;
    if (releaseMs > 0 && !s.paused) {
      const now = this.clock.now();
      for (const seat of s.seats) {
        if (seat && !seat.leaveAfterHand && !this.isOnline(seat.playerId)) times.push(now + releaseMs - this.offlineFor(seat));
      }
    }
    return times.length ? Math.min(...times) : null;
  }

  /** A fresh turn. `wait`: time before its clock starts, for the opening deal to be drawn. */
  private newTurn(key: string, seatNo: number, wait = 0) {
    const startedAt = this.clock.now() + wait;
    const clock = this.state.settings.timing.decisionSeconds;
    return { key, seat: seatNo, startedAt, deadline: clock > 0 ? startedAt + clock * 1000 : null, usingBank: false, bankFrom: null };
  }

  /**
   * When the current turn runs out: the decision clock (plus any time bank),
   * cut short for a player who is offline (a grace period from when they
   * dropped) or sitting out (at once).
   */
  turnDeadline(now = this.clock.now()): number | null {
    const s = this.state;
    const turn = s.turn;
    if (!turn) return null;
    // While paused: when it would run out if play resumed now (see setPaused).
    const shift = this.pausedFor(now);
    const paused = s.paused && s.pausedLeft;
    const deadline = paused && paused.turn !== null && turn.deadline !== null ? now + paused.turn : turn.deadline === null ? null : turn.deadline + shift;
    const startedAt = turn.startedAt + shift;
    const seat = s.seats[turn.seat];
    if (!seat) return deadline;
    if (seat.sittingOut) return startedAt;
    if (!this.isOnline(seat.playerId)) {
      const since = paused ? now : (this.offlineSince.get(seat.playerId) ?? turn.startedAt);
      const graceEnd = Math.max(since, startedAt) + s.settings.seating.offlineGraceSeconds * 1000;
      return deadline === null ? graceEnd : Math.min(deadline, graceEnd);
    }
    return deadline;
  }

  private timeOut(seatNo: number) {
    const s = this.state;
    const hand = s.hand!;
    engine.timeout(hand, seatNo);
    const seat = s.seats[seatNo];
    if (seat) {
      // Charge only the bank time actually used (a bank turned on early may not have started).
      this.spendBank(seat);
      seat.timeouts++;
      const limit = s.settings.seating.awayAfterTimeouts;
      if (limit > 0 && seat.timeouts >= limit && !seat.sittingOut) {
        seat.sittingOut = true;
        seat.sitOutReason = 'timeouts';
        this.log(`${seat.name} is sitting out after running out of time`);
      }
    }
    s.turn = null;
    this.afterEngine(false);
  }

  private armTimers() {
    const s = this.state;
    for (const key of TIMER_KEYS) this.clearTimer(key);
    const now = this.clock.now();
    const at = (key: TimerKey, when: number | null | undefined) => {
      if (when == null) return;
      this.timers[key] = this.clock.setTimeout(() => {
        this.timers[key] = null;
        // A throw out of a timer would take the whole server down; the table holds until its next change.
        try {
          this.sync();
        } catch (e) {
          this.logError(`table ${this.state.id}: ${key} timer failed`, e);
        }
      }, Math.max(0, when - now));
    };
    // Seat offers run out even while the game is paused.
    at('upkeep', this.upkeepDue());
    // A stopped game's hands open for checking: tell the browsers, which fetch them again.
    at('reveal', this.fairStopDue());
    if (s.paused) return;
    at('turn', this.turnDeadline());
    at('bot', this.botDue());
    at('next', s.nextHandAt);
    at('rit', s.ritDeadline);
    at('pick', this.choice.due());
  }

  private clearTimer(key: TimerKey) {
    if (this.timers[key] !== null) this.clock.clearTimeout(this.timers[key]);
    this.timers[key] = null;
  }

  /** Notes when spectators start or stop seeing every card; only hands dealt from then on are shown to them. */
  private trackSeeAll() {
    const s = this.state;
    const on = spectatorsSeeCards(s.settings);
    if (on && !s.seeAll) s.seeAll = { since: s.handNumber + 1, at: this.clock.now() };
    else if (!on && s.seeAll) s.seeAll = null;
  }

  /** A chat line from the dealer, for things everyone at the table must see. */
  private dealerSays(text: string) {
    this.addChat({ at: this.clock.now(), playerId: null, name: 'Dealer', text });
  }

  private addChat(entry: ChatMessage) {
    this.state.chat.push(entry);
    if (this.state.chat.length > CHAT_LIMIT) this.state.chat.splice(0, this.state.chat.length - CHAT_LIMIT);
    this.onLine({ kind: 'chat', entry: { ...entry } });
  }

  private log(text: string) {
    const entry = { at: this.clock.now(), text };
    this.state.log.push(entry);
    if (this.state.log.length > LOG_LIMIT) this.state.log.splice(0, this.state.log.length - LOG_LIMIT);
    this.onLine({ kind: 'log', entry: { ...entry } });
  }
}

const TIMER_KEYS = ['turn', 'next', 'rit', 'upkeep', 'bot', 'reveal', 'pick'] as const;
type TimerKey = (typeof TIMER_KEYS)[number];

/** Fills in limit sizes and the bring-in when the settings leave them at 0. */
export function fillStakes(stakes: Stakes, game: GameSpec): Stakes {
  const out = { ...stakes };
  if (out.smallBet <= 0) out.smallBet = Math.max(1, out.bigBlind);
  if (out.bigBet <= 0) out.bigBet = out.smallBet * 2;
  // About a third of the small bet, in a round amount, as in tournaments (#398).
  if (game.family === 'stud' && out.bringIn <= 0) out.bringIn = bringInFor(out.smallBet);
  // Stud has no big blind: a big-blind ante is paid by everyone there, at about an eighth of it.
  if (game.forcedBets === 'ante-bring-in' && out.anteType === 'big-blind') Object.assign(out, { ante: studAnteForBigBlindAnte(out.ante), anteType: 'per-player' });
  return out;
}

/**
 * Stakes for a cash hand of `game`: the Stakes tab, or with a blind schedule the level's blinds and ante.
 * The Limit bets and the bring-in rise with the level, keeping their size to the table's own big blind;
 * at a table with no big blind they follow the level's, as in tournaments. In a mix with stud only the
 * stud games ante (D29). The next hand and the preview of it both come from here.
 */
export function cashHandStakes(settings: TableSettings, levelIndex: number, game: GameSpec): Stakes {
  const { centsMode: _cents, ...base } = settings.stakes;
  const stakes: Stakes = { ...base };
  const sched = settings.blindSchedule;
  const level = sched.enabled ? sched.levels[levelIndex] : undefined;
  if (level) {
    Object.assign(stakes, { smallBlind: level.smallBlind, bigBlind: level.bigBlind, ante: level.ante });
    // The Limit bets and the bring-in keep their size to the big blind (D31). A table with no big blind of its own
    // bets the level's, as a tournament does (fillStakes works them out from 0). With no big blind at the level
    // (a stud schedule that only raises the antes) there is nothing to go by, so the Stakes tab's amounts stay.
    if (base.bigBlind > 0 && level.bigBlind > 0) {
      const ratio = level.bigBlind / base.bigBlind;
      // 0 means "work it out" (fillStakes), so it stays 0.
      const scale = (n: number) => (n > 0 ? Math.max(1, Math.round(n * ratio)) : 0);
      stakes.smallBet = scale(base.smallBet);
      stakes.bigBet = scale(base.bigBet);
      stakes.bringIn = scale(base.bringIn);
    } else if (level.bigBlind > 0) {
      Object.assign(stakes, { smallBet: 0, bigBet: 0, bringIn: 0 });
    }
  }
  const rotation = settings.game.rotation;
  if (rotation.enabled && rotation.steps.length && skipsMixedGameAnte(game.id, rotation.steps.map((st) => st.gameId))) stakes.ante = 0;
  // A Dealer's choice menu is a mix too.
  const menu = choiceMenu(settings);
  if (menu && skipsMixedGameAnte(game.id, menu.games.map((g) => g.gameId))) stakes.ante = 0;
  return fillStakes(stakes, game);
}

/**
 * What a tournament table tells the director when a hand ends. The director takes the end stacks as the
 * new stacks, so chips bought during the hand (a rebuy or add-on, already in `seats`) must be in them,
 * and a player they cover is not knocked out. Without `seats`, the hand's own end stacks count.
 */
export function handReport(record: HandRecord, seats: RuntimeState['seats'] | null): Parameters<TournamentHooks['handEnded']>[0] {
  const { hand } = record;
  const startStacks: Record<PlayerId, number> = {};
  const endStacks: Record<PlayerId, number> = {};
  const knockedOutBy: Record<PlayerId, PlayerId[]> = {};
  const potList = engine.pots(hand);
  for (const hs of hand.seats) {
    startStacks[hs.playerId] = hs.startStack;
    const seat = seats?.[hs.seat];
    const end = seat && seat.playerId === hs.playerId ? seat.stack : hs.stack;
    endStacks[hs.playerId] = end;
    if (end > 0) continue;
    // Whoever won a pot the busted player was in knocked them out; a side pot they had no part in does not count.
    // A player who folded their last chips in had no pot to lose, so anyone who won counts.
    const awards = hand.awards.filter((a) => a.seat !== hs.seat);
    const theirs = awards.filter((a) => potList[a.pot]?.eligible.includes(hs.seat));
    const winners = new Set((theirs.length ? theirs : awards).map((a) => a.seat));
    knockedOutBy[hs.playerId] = hand.seats.filter((x) => winners.has(x.seat)).map((x) => x.playerId);
  }
  return { handNumber: record.handNumber, startStacks, endStacks, knockedOutBy, button: hand.input.button };
}

/** The most former names a table keeps for one player (formerNames in types.ts). */
const FORMER_NAMES_EACH = 20;

function cleanName(name: string) {
  const clean = cleanDisplayName(name, NAME_MAX);
  if (!clean) throw new ActionError('pick a name');
  return clean;
}

/**
 * Rabbit hunting: the board cards a flop game would have dealt after a hand
 * that ended early, one list per board (empty when it reached the river or
 * the setting is off). Deck order is fixed at the shuffle and nothing is
 * burned, so these are the real next cards.
 */
export function rabbitCards(hand: HandState, enabled: boolean): string[][] | null {
  if (!enabled || hand.phase !== 'complete' || hand.input.game.family !== 'flop' || hand.runs.length !== 1) return null;
  const perBoard = hand.input.game.streets.reduce((n, st) => n + st.dealBoard, 0);
  const missing = perBoard - hand.runs[0][0].length;
  if (missing <= 0) return null;
  const boards = hand.runs[0].map(() => [] as string[]);
  let pos = hand.deckPos;
  // Street by street, each board in turn, the way the hand would have dealt them.
  let have = hand.runs[0][0].length;
  for (const st of hand.input.game.streets) {
    if (!st.dealBoard) continue;
    if (have > 0) {
      have -= st.dealBoard;
      if (have >= 0) continue;
    }
    for (const b of boards) for (let i = 0; i < st.dealBoard; i++) b.push(hand.input.deck[pos++]);
  }
  if (pos > hand.input.deck.length) return null;
  return boards;
}

/** Longest mood, in UTF-16 units: room for one emoji with skin tone and joiners, not a sentence. */
const MOOD_MAX = 16;

/** A mood emoji from a client: emoji only (no letters or digits), short, or null to clear it. */
export function cleanMood(raw: unknown): string | null {
  if (raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new ActionError('pick an emoji');
  const mood = raw.replace(/\p{Cs}/gu, '').trim();
  if (!mood) return null;
  // Keycaps (1️⃣, #️⃣) are the one place a digit belongs; joiners and variation selectors are the only invisible characters allowed.
  const rest = mood.replace(/[0-9#*]\uFE0F?\u20E3/gu, '🔢');
  const marks = (rest.match(/\p{M}/gu) ?? []).length;
  if (
    mood.length > MOOD_MAX ||
    !/\p{Extended_Pictographic}/u.test(rest) ||
    /[\p{L}\p{N}\p{Cc}\s]/u.test(rest) ||
    /\p{Cf}/u.test(rest.replace(/[\u200D\uFE0F]/g, '')) ||
    marks > 2
  )
    throw new ActionError('pick one emoji');
  return mood;
}
