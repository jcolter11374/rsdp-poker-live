import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { getVariant } from '@rsdp/engine/variants';
import type { SeatView, TableView } from '@rsdp/engine/wire';
import { call, NoAnswerError, socket } from './socket';
import { contributeSeed, liveSeedWarning, watchCommitments, watchNextSeen } from './fair';
import { nextVolume, setVolume, sounds, useVolume, VOLUME_NAME } from './sound';
import { badgeFavicon, buzz } from './alerts';
import { closeNotifications, notify } from './notify';
import { useMinWidth, useKeyboardBox, usePortrait, useSlim, useWide } from './layout';
import { bbFormat, chipFormat, clock, gameLabel, stakesLabel } from './format';
import { getPrefs, setPrefs, usePrefs } from './prefs';
import { useWakeLock } from './wakeLock';
import { Table, useNow } from './components/Table';
import { HandExtras } from './components/table/HandExtras';
import { practiceRoom } from './coach';
import { PlayerExtras } from './components/table/Persona';
import { SeatingBanners } from './components/table/Seating';
import { ActionBar } from './components/ActionBar';
import { HostPanel } from './components/HostPanel';
import { SidePanel, type Tab } from './components/SidePanel';
import { noteRealGame } from './components/table/Recap';
import { PartBoundary, QuietBoundary } from './components/ErrorBoundary';
import { ChatBox, newChat, unreadChat } from './components/table/Chat';
import { MiniTable, PhoneChat } from './components/table/PhoneChat';
import { TableMenu } from './components/table/TableMenu';
import { useChatMutes } from './chatMutes';
import { Sheet } from './components/Sheet';
import { AddBotDialog, Modal, MyBot, PlayerDialog, RebuyDialog, SeatDialog } from './components/SeatDialog';
import { botOwnerLabel, LEVEL_INFO } from './components/table/BotLevels';
import { SettingsDialog } from './components/SettingsDialog';
import { RulesDialog } from './components/RulesDialog';
import { PeopleDialog } from './components/PeopleDialog';
import { LookDialog } from './components/LookDialog';
import { FeedbackDialog } from './components/FeedbackDialog';
import { hasKeyboard, ShortcutsDialog } from './components/Shortcuts';
import { Dock } from './components/table/Dock';
import { TableAnnouncer } from './components/table/Announcer';
import { myPlace, useShownTable } from './runout';
import { holdReloadWhile, reloadIfStale } from './freshness';
import { TableStrip } from './tournament/TableStrip';
import { TournamentGameLine } from './tournament/TableGame';
import { CashGameLine } from './components/table/GameLine';
import { navigate, tournamentOfTable, useFollowSeat, useTournamentGames } from './tournament/hooks';
import { tableAllLimit, tableGames } from './tableGames';
import type { BettingKind } from '@rsdp/engine/core';
import { canPickNow, choiceText, GamePicker, myPickDue } from './components/table/Choice';
import { pageTitle, usePageTitle } from './pageTitle';

/**
 * Every turn alert at a table starts with this, the page's and a push's alike (apps/server/src/app.ts, watchTurn): the
 * next one replaces it, and it is taken down once the turn is over. A turn at another table still needs its player.
 */
const turnAlerts = (tableId: string) => `turn:${tableId}:`;

/**
 * Whether Enter on the focused `control` presses it, rather than starting a chat message (#320): only when it was
 * reached with the keyboard. Not when it was last pressed with the mouse or a finger (`clicked`), nor when focus went
 * back to it because what was pressed has gone (an item of the table's Menu, a dialog's Done button).
 */
export function enterPresses(control: Element | null, clicked: Element | null): boolean {
  return !!control && control !== clicked && !(clicked && !clicked.isConnected);
}

/** Plays sounds, buzzes and badges the tab for what changed between two views. */
export function useTableEffects(view: TableView | null, skew: number, preQueued: { current: boolean }) {
  const prev = useRef<TableView | null>(null);
  useEffect(() => {
    const before = prev.current;
    prev.current = view;
    if (!view) return;
    const myTurn = !!view.legal || !!view.canDraw || view.canVoteRunItTwice;
    // The server's phone alert for this turn carries the same tag (apps/server/src/app.ts, watchTurn), so a phone shows one.
    const turnAlert = () =>
      view.hand && notify('Your turn', view.name, { tag: `${turnAlerts(view.id)}${view.hand.handNumber}:${view.hand.events.length}`, url: `/t/${view.id}`, replaces: turnAlerts(view.id) });
    // The first view says nothing (arriving mid-hand isn't news), but a table that opens on your turn in a tab in the
    // background (following your seat from the lobby at the start) still calls you.
    if (!before) {
      if (myTurn && !preQueued.current) turnAlert();
      return;
    }
    if (newChat(before.chat, view.chat).some((m) => m.playerId && m.playerId !== view.me.playerId)) sounds.chat();
    if (view.powers.includes('approve') && view.requests.length > before.requests.length) sounds.request();
    // Dealer's choice: the table waiting for my pick calls me like a turn to act.
    if (myPickDue(view) && !myPickDue(before)) {
      sounds.turn();
      buzz();
      // One alert for each pick (the hand it follows), with the same tag as the server's phone alert for it.
      notify('Your pick: choose the next game', view.name, { tag: `${turnAlerts(view.id)}pick:${view.hand?.handNumber ?? 0}`, url: `/t/${view.id}`, replaces: turnAlerts(view.id) });
    }
    const hand = view.hand;
    if (!hand) return;
    const fresh = hand.handNumber !== before.hand?.handNumber;
    const seen = fresh ? -1 : (before.hand?.events.at(-1)?.seq ?? -1);
    const events = hand.events.filter((e) => e.seq > seen);
    if (events.some((e) => e.t === 'deal')) sounds.deal();
    const turned = events.reduce((n, e) => Math.max(n, e.t === 'board' ? e.cards.length : 0), 0);
    if (turned) sounds.flip(turned);
    for (const e of events) {
      if (e.t !== 'action') continue;
      if (e.allIn) sounds.allIn();
      else if (e.action === 'fold') sounds.fold();
      else if (e.action === 'check') sounds.check();
      else if (e.action === 'raise' || e.action === 'bet' || e.action === 'complete') sounds.raise();
      else sounds.chips();
    }
    const won = hand.phase === 'complete' && before.hand?.phase !== 'complete';
    if (won && view.me.seat !== null && hand.awards.some((a) => a.seat === view.me.seat)) sounds.win();
    else if (won && hand.awards.length) sounds.pot();
    const wasMyTurn = !!before.legal || !!before.canDraw || before.canVoteRunItTwice;
    // A queued move (check/fold, call any) answers for you, so there is nothing to call you for.
    if (myTurn && !wasMyTurn && !preQueued.current) {
      sounds.turn();
      buzz();
      turnAlert();
    }
  }, [view]);

  const myTurn = !!view?.legal || !!view?.canDraw || !!view?.canVoteRunItTwice || (!!view && myPickDue(view));

  // A warning beep a few seconds before your clock runs out.
  const deadline = myTurn && !view?.paused && view?.turn?.seat === view?.me.seat ? (view?.turn?.deadline ?? null) : null;
  useEffect(() => {
    if (deadline === null) return;
    const ms = deadline - skew - HURRY_MS - Date.now();
    if (ms < 0) return;
    const t = setTimeout(() => {
      sounds.hurry();
      buzz(200);
    }, ms);
    return () => clearTimeout(t);
  }, [deadline, skew]);

  // Flash the tab title and badge its icon while it's your turn.
  const tableId = view?.id;
  useEffect(() => {
    if (!myTurn) return;
    badgeFavicon(true);
    let on = false;
    const t = setInterval(() => {
      if (document.hidden) {
        on = !on;
        document.title = on ? '▶ Your turn!' : pageTitle();
      } else document.title = pageTitle();
    }, 800);
    return () => {
      clearInterval(t);
      document.title = pageTitle();
      badgeFavicon(false);
      // Acted or picked (here or in another tab), or the time ran out: this table's alert is out of date.
      if (tableId) closeNotifications(turnAlerts(tableId));
    };
  }, [myTurn, tableId]);
}

const HURRY_MS = 5000;

type Dialog = { kind: 'seat'; seat: number; waitlist?: boolean } | { kind: 'player'; seat: SeatView } | { kind: 'add-bot'; seat: number } | { kind: 'rebuy' } | { kind: 'settings' } | { kind: 'rules'; gameId?: string; betting?: BettingKind } | { kind: 'people' } | { kind: 'look' } | { kind: 'keys' } | { kind: 'feedback' } | { kind: 'seed'; text: string; otherDevice: boolean; hand: number } | null;

/** How long the keyboard tip stays up if nobody presses Got it. */
const KEYS_TIP_MS = 20_000;

export function TablePage({ tableId }: { tableId: string }) {
  const [live, setView] = useState<TableView | null>(null);
  // An all-in runout is dealt a street at a time; everything below sees the table as it is shown. A player knocked
  // out stays in their seat until the next deal. `runningOut`: a runout is still being dealt.
  const [skew, setSkew] = useState(0);
  const { view, runningOut } = useShownTable(live, skew);
  usePageTitle(view?.name);
  const [error, setError] = useState('');
  /** The server's answer when it refused (or never answered) Sit out, I'm back, straddle or wait for the big blind. */
  const [seatError, setSeatError] = useState('');
  const [dialog, setDialog] = useState<Dialog>(null);
  // Dealer's choice: my "Pick the next game" panel. It opens by itself when the table starts waiting for my pick.
  const [picker, setPicker] = useState(false);
  const pickDue = !!view && myPickDue(view);
  const mayPick = !!view && canPickNow(view);
  useEffect(() => {
    if (pickDue) setPicker(true);
  }, [pickDue]);
  // Once my turn to pick is over (picked, missed or passed on), the panel doesn't come back by itself next time.
  useEffect(() => {
    if (!mayPick) setPicker(false);
  }, [mayPick]);
  const [sheet, setSheet] = useState<'menu' | 'chat' | Tab | null>(null);
  const [copied, setCopied] = useState(false);
  const [connected, setConnected] = useState(socket.connected);
  const volume = useVolume();
  const [discard, setDiscard] = useState<number[]>([]);
  /** When the newest chat line you have seen was sent, for the unread badge on phones. */
  const [chatSeenAt, setChatSeenAt] = useState(0);
  const preQueued = useRef(false);
  const portrait = usePortrait();
  // Big windows: chat in the bottom-left corner, and the records and host controls in a panel from the top bar (#317).
  const wide = useWide(portrait);
  // A phone standing up: the slim table, with the chat as a strip along the bottom that opens in place.
  const slim = useSlim(portrait);
  const [phoneChat, setPhoneChat] = useState(false);
  const keyboard = useKeyboardBox(slim && phoneChat);
  // Below these the top bar's count of hands left, or time to the next game, takes its short wording, and then the
  // game its short name, so neither is cut (#373).
  const narrowBar = !useMinWidth(1280);
  const tightBar = !useMinWidth(1100);
  const [drawerPick, setDrawer] = useState<boolean | null>(null);
  // Whether the middle of the table has room for the note before a cash game starts (Table's onNoticeRoom).
  const [noticeRoom, setNoticeRoom] = useState(true);
  // In the wide layout, the spot under the table where a tournament's rebuy offer, add-on or other ask goes (TableStrip).
  const [tournamentAsks, setTournamentAsks] = useState<HTMLDivElement | null>(null);
  const chatMutes = useChatMutes();
  useTableEffects(view, skew, preQueued);
  const readyTable = useFollowSeat(tableId, view?.me.seat != null, runningOut);
  // Every game the table deals, so a mixed table is laid out once for all of them (#409). A tournament table's own
  // settings always say Hold'em: its games come from the tournament, asked for as the page opens (the table's address
  // names it), so they're mostly known by the first deal and the table isn't laid out twice. The page saying the table
  // has closed doesn't follow the tournament.
  const event = useTournamentGames(error ? null : (view?.tournamentId ?? tournamentOfTable(tableId)));
  // The host can change a running tournament's games (a level's own game) at any time: a table takes the new list once
  // its hand is over, as a cash table takes new settings, so no seat moves in the middle of a hand. The first list is
  // taken at once.
  const handOn = !!view?.hand && view.hand.phase !== 'complete';
  const [eventNow, setEventNow] = useState(event);
  if (eventNow !== event && (!handOn || !eventNow.games.length)) setEventNow(event);
  const cashGames = view && view.mode === 'cash' ? tableGames(view.settings).join(',') : '';
  const games = useMemo(() => (view?.tournamentId ? eventNow.games : cashGames ? cashGames.split(',') : []), [view?.tournamentId, eventNow, cashGames]);
  // A table that deals a No-Limit or Pot-Limit game keeps room under the felt for that game's taller bar even in its
  // Limit games, so the felt keeps its size when the betting changes. Until a tournament's games are known, this
  // follows the hand.
  const allLimit = view?.tournamentId ? !eventNow.games.length || eventNow.allLimit : view?.mode === 'cash' ? tableAllLimit(view.settings) : true;
  // A newer build of the app waits for the end of the hand (and its runout) before this tab reloads into it.
  const mine = live?.me.seat != null ? live.seats[live.me.seat] : null;
  const busy = runningOut || (!!live?.hand && live.hand.phase !== 'complete' && !!mine?.inHand && !mine.folded);
  const busyNow = useRef(busy);
  busyNow.current = busy;
  useEffect(() => holdReloadWhile(() => busyNow.current), []);
  useEffect(() => {
    if (!busy) reloadIfStale();
  }, [busy]);

  useEffect(() => {
    // A join lost to a dropped connection is tried again when it comes back, so only a refusal ends the page.
    const join = () => call('table:join', { tableId }).catch((e: Error) => e instanceof NoAnswerError || setError(e.message));
    let first = true;
    const watch = watchCommitments();
    const nextSeen = watchNextSeen();
    const onState = (v: TableView) => {
      if (v.id !== tableId) return;
      setView(v);
      watch(v);
      nextSeen(v);
      contributeSeed(v);
      setSkew(v.serverNow - Date.now());
      // Chat from before you arrived is not news.
      if (first) setChatSeenAt(v.chat.at(-1)?.at ?? 0);
      first = false;
    };
    const onConnect = () => {
      setConnected(true);
      join();
    };
    const onDisconnect = () => setConnected(false);
    const onDeleted = ({ id }: { id: string }) => id === tableId && setError('deleted');
    socket.on('table:state', onState);
    socket.on('table:deleted', onDeleted);
    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    // The socket may have connected after the first render but before this ran, so its connect event is gone.
    setConnected(socket.connected);
    if (socket.connected) join();
    return () => {
      socket.off('table:state', onState);
      socket.off('table:deleted', onDeleted);
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.emit('table:leave');
      nextSeen.stop();
    };
  }, [tableId]);

  // The discard pick is for one draw only.
  const drawKey = view?.canDraw ? `${view.hand?.handNumber}:${view.hand?.street}` : '';
  useEffect(() => setDiscard([]), [drawKey]);

  const fmt = useMemo(() => chipFormat(!!view?.settings.stakes.centsMode), [view?.settings.stakes.centsMode]);
  const dollars = !!view?.settings.stakes.centsMode;
  // The felt and the bet box can show amounts in big blinds; buy-ins and the ledger stay in chips.
  const prefs = usePrefs();
  const studNow = (view?.hand?.family ?? (view?.upcoming ? gameFamily(view.upcoming.gameId) : 'flop')) === 'stud';
  const bigBlind = studNow ? 0 : (view?.hand?.stakes.bigBlind ?? view?.upcoming?.stakes.bigBlind ?? view?.settings.stakes.bigBlind ?? 0);
  const bigBlindRef = useRef(bigBlind);
  bigBlindRef.current = bigBlind;
  const feltFmt = useMemo(() => (prefs.units === 'bb' && bigBlind > 0 ? bbFormat(bigBlind) : fmt), [prefs.units, bigBlind, fmt]);
  useWakeLock(prefs.wakeLock && view?.me.seat != null);
  // B switches between chips and big blinds; ? lists every shortcut.
  useEffect(() => {
    // The control last pressed with a mouse or finger, until Tab moves on from it.
    let clicked: Element | null = null;
    const onPointer = (e: PointerEvent) => {
      clicked = e.target instanceof Element ? e.target.closest('button, a, summary, [role=button]') : null;
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Tab') clicked = null;
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      if (e.target instanceof HTMLElement && e.target.closest('input, textarea, select, [contenteditable]')) return;
      if (e.key === 'Enter') {
        // Enter on a button reached with the keyboard (Tab) presses it; anywhere else it starts a chat message. A button
        // last clicked with the mouse keeps focus, so Enter there goes to chat too: otherwise Enter after clicking
        // Start game pressed the Stop game button that took its place, and Pause flipped to Resume (#320).
        if (e.defaultPrevented) return;
        const control = e.target instanceof HTMLElement ? e.target.closest('button, a, summary, [role=button]') : null;
        if (enterPresses(control, clicked)) return;
        if (document.querySelector('.modal-backdrop, .sheet-backdrop, .replayer-backdrop')) return;
        const box = document.querySelector<HTMLInputElement>('.side .chat-form input, .corner-chat .chat-form input');
        // With no chat box to go to (muted, say), a clicked button still isn't pressed again.
        if (box || control) e.preventDefault();
        box?.focus();
        return;
      }
      if (e.key === '?') {
        if (!document.querySelector('.modal-backdrop, .sheet-backdrop, .replayer-backdrop')) setDialog({ kind: 'keys' });
        return;
      }
      if (e.key.toLowerCase() !== 'b' || !bigBlindRef.current) return;
      setPrefs({ units: getPrefs().units === 'bb' ? 'chips' : 'bb' });
    };
    window.addEventListener('pointerdown', onPointer, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onPointer, true);
      window.removeEventListener('keydown', onKey);
    };
  }, []);
  // A one-time tip about the keyboard shortcuts, for seated players on a computer.
  const [keysTipSeen, setKeysTipSeen] = useState(() => {
    try {
      return localStorage.getItem('rsdp.tip.keys') === '1';
    } catch {
      return true;
    }
  });
  /** Gone for good after "Got it" or opening the shortcuts; a timeout only hides it until the next visit. */
  const dismissKeysTip = (forGood = true) => {
    setKeysTipSeen(true);
    try {
      if (forGood) localStorage.setItem('rsdp.tip.keys', '1');
    } catch {
      /* ignore */
    }
  };
  const keysTip = !keysTipSeen && !portrait && view?.me.seat != null && hasKeyboard();
  // The tip names Shift+A only where it does something: the hand being played (or the next one) isn't fixed limit.
  const bettingNow = view ? ((view.hand ?? view.upcoming)?.betting ?? view.settings.game.betting) : null;
  // The tip sits beside the table instead of pushing it down, and goes by itself after a while.
  useEffect(() => {
    if (!keysTip) return;
    const t = setTimeout(() => dismissKeysTip(false), KEYS_TIP_MS);
    return () => clearTimeout(t);
  }, [keysTip]);
  const now = useNow(!!view?.level?.endsAt, 1000) + skew;
  // Losing your seat without pressing Leave (the host removed you, or an offline seat was released) gets a word of explanation.
  const wasSeated = useRef(false);
  const leftByMe = useRef(false);
  const [unseated, setUnseated] = useState(false);
  useEffect(() => {
    const seated = view?.me.seat != null;
    if (wasSeated.current && !seated && !leftByMe.current && view?.mode === 'cash') setUnseated(true);
    if (seated) {
      leftByMe.current = false;
      setUnseated(false);
    }
    wasSeated.current = seated;
  }, [view?.me.seat]);

  // At a desk the chat is always on screen; on a phone it's read when its sheet is open.
  const chatOpen = !portrait || slim || sheet === 'chat';
  const lastChatAt = view?.chat.at(-1)?.at ?? 0;
  useEffect(() => {
    if (chatOpen && lastChatAt > chatSeenAt) setChatSeenAt(lastChatAt);
  }, [chatOpen, lastChatAt]);

  // Escape closes the records panel (a dialog on top closes first).
  useEffect(() => {
    if (!wide) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || !document.querySelector('.side.drawer.open')) return;
      // Escape in a text box only leaves the box; a dialog or replay on top closes first.
      if (e.target instanceof HTMLElement && e.target.closest('input, textarea, select, [contenteditable]')) return;
      if (document.querySelector('.modal-backdrop, .replayer-backdrop')) return;
      const inside = document.activeElement?.closest('.side.drawer');
      setDrawer(false);
      if (inside) document.querySelector<HTMLElement>('.drawer-button')?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [wide]);
  // The panel only starts open until the game first starts; after that it stays as the player leaves it, so it
  // doesn't close by itself over an open replay, or pop open over the table when the host stops the game.
  const started = !!view?.started;
  useEffect(() => {
    if (started && drawerPick === null) setDrawer(false);
  }, [started, drawerPick]);
  // The records panel sits just under the top bar, however tall it is.
  const pageRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const page = pageRef.current;
    const bar = page?.querySelector<HTMLElement>('.topbar');
    // Every layout: "Connection lost" floats just under the bar too (#388).
    if (!page || !bar) return;
    const measure = () => page.style.setProperty('--topbar-h', `${bar.offsetHeight}px`);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(bar);
    return () => ro.disconnect();
  }, [wide, !!view]);
  if (error) {
    // A tournament table closes when it breaks; the lobby knows the new seat.
    const tournament = error === 'table not found' ? tournamentOfTable(tableId) : null;
    return (
      <main className="home">
        <h1 className="logo">
          RSDP <span>Live!</span>
        </h1>
        <p className="error">{error === 'deleted' ? 'This table was deleted.' : error === 'table not found' ? 'This table has closed or the link is wrong.' : error}</p>
        {tournament && (
          <p>
            <a href={`/tn/${tournament}`}>Back to the tournament lobby</a>
          </p>
        )}
        <a href="/">Start a new table</a>
      </main>
    );
  }
  if (!view) return <main className="home">Connecting…</main>;
  // Copy recap waits out a spectator's delay from here, whether or not the ledger is open (on a phone it's in a sheet).
  noteRealGame(view);

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      prompt('Copy this link', location.href);
    }
  };

  const cash = view.mode === 'cash';
  const mySeat = view.me.seat !== null ? view.seats[view.me.seat] : null;
  // Your seat, or the one kept for you, marked out, after a knockout until the next deal (#445).
  const place = myPlace(view);
  // Worked out once per render: it reads this browser's saved notes.
  const seedWarning = liveSeedWarning(view);
  const seatRequest = view.requests.find((r) => r.playerId === view.me.playerId && r.kind === 'seat');
  const rebuyRequest = view.requests.find((r) => r.playerId === view.me.playerId && r.kind === 'rebuy');
  const pending = view.powers.includes('approve') ? view.requests.length : 0;
  const handLive = !!view.hand && view.hand.phase !== 'complete';
  const inHand = !!mySeat?.inHand && handLive;
  const canRebuy = cash && !!mySeat && view.settings.seating.allowRebuys;
  // The server's own rule (chips, or chips coming after this hand). A server from before it sent this: chips shown.
  const canSitIn = view.me.canSitIn ?? (!!mySeat && mySeat.stack > 0);
  // Coach tips and the bots' reasons come with each hand at a practice table where you're the only person. The server
  // turns them on at the deal (view.tips), but the area under the table makes room for them from the start, so neither
  // the first deal nor the first "Why did the bots play…?" pushes the table up (#476).
  const room = practiceRoom(view, prefs);
  // Like run() in the host panel: a refusal or a lost answer shows, instead of the button seeming dead.
  const seatCall = (event: 'seat:sitOut' | 'seat:prefs', payload: object) =>
    call(event, payload)
      .then(() => setSeatError(''))
      .catch((e: Error) => setSeatError(e.message));
  const seatErrorLine = seatError && (
    <div className="banner warn" role="alert">
      {seatError}{' '}
      <button onClick={() => setSeatError('')}>OK</button>
    </div>
  );
  // A player sees only their own bots' requests; the host sees everyone's and never has to ask.
  const myBotRequests = view.powers.includes('approve') ? [] : view.requests.filter((r) => r.bot);
  const myBots = view.seats.filter((s) => s?.bot?.ownerId === view.me.playerId).length + myBotRequests.length;
  const canAddBot = cash && (view.powers.includes('players') || (!!mySeat && view.settings.seating.allowPlayerBots !== false && myBots < 3));
  const addBot = (seat: number) => setDialog({ kind: 'add-bot', seat });
  // A player's popup follows their seat as it changes (a bot's new level, a move).
  const playerSeat = dialog?.kind === 'player' ? (view.seats.find((s) => s?.playerId === dialog.seat.playerId) ?? dialog.seat) : null;
  const unread = chatOpen ? 0 : unreadChat(view, chatSeenAt, chatMutes);
  const close = () => setSheet(null);

  const game = view.hand
    ? { label: gameLabel(view.hand.gameId, view.hand.betting), stakes: stakesLabel(view.hand.stakes, view.hand.family, view.hand.betting, fmt) }
    : view.choice && !view.choice.current
      ? // Dealer's choice before the first pick: no game yet.
        { label: "Dealer's choice", stakes: '' }
      : view.upcoming
      ? {
          label: gameLabel(view.upcoming.gameId, view.upcoming.betting),
          stakes: stakesLabel(view.upcoming.stakes, gameFamily(view.upcoming.gameId), view.upcoming.betting, fmt),
        }
      : null;
  const level = view.level;
  const levelText = level
    ? `Level ${level.index + 1}/${level.count}${level.endsAt ? ` · ${clock(level.endsAt - now)}` : level.handsLeft !== null ? ` · ${level.handsLeft} ${level.handsLeft === 1 ? 'hand' : 'hands'}` : ''}`
    : null;
  // The top bar's line at a cash table that plays one game or Dealer's choice (rotating and tournament tables have their own).
  const barName = view.name;
  const pickLine = view.choice?.current ? choiceText(view) : null;
  const bombPot = !!view.hand?.bombPot && view.hand.phase !== 'complete';
  const barLine = [barName, game && `${game.label} ${game.stakes}`.trim(), pickLine, levelText, bombPot && 'Bomb pot', view.paused && 'Paused']
    .filter(Boolean)
    .join(' · ');
  /** What goes before a part of the line: a dot, or on a desktop just a space for the first part (its dot is the name's). */
  const dot = (first: boolean) => (first && !portrait ? ' ' : ' · ');
  // Straddles need blinds, so stud tables never offer them.
  const nextFamily = view.hand?.family ?? (view.upcoming ? gameFamily(view.upcoming.gameId) : 'flop');
  const straddleOn = cash && view.settings.play.straddle !== 'off' && nextFamily !== 'stud';

  const volumeButton = (
    <button
      title={VOLUME_NAME[volume]}
      aria-label={VOLUME_NAME[volume]}
      onClick={() => {
        const v = nextVolume(volume);
        setVolume(v);
        if (v > 0) sounds.chips();
      }}
    >
      {volume === 0 ? '🔇' : volume < 0.5 ? '🔈' : volume < 1 ? '🔉' : '🔊'}
      {portrait && <> {VOLUME_NAME[volume]}</>}
    </button>
  );
  const seatButtons = mySeat && (
    <>
      {canRebuy && <button onClick={() => setDialog({ kind: 'rebuy' })}>Add chips</button>}
      {(!mySeat.sittingOut || canSitIn) && <button onClick={() => seatCall('seat:sitOut', { value: !mySeat.sittingOut })}>{mySeat.sittingOut ? "I'm back" : 'Sit out'}</button>}
      {cash && (
        <button
          onClick={() =>
            confirm(inHand ? 'Leave your seat when this hand ends? Your chips go back to the ledger.' : 'Leave your seat? Your chips go back to the ledger.') &&
            ((leftByMe.current = true), socket.emit('seat:stand', { afterHand: inHand }))
          }
        >
          {mySeat.leaving ? 'Leaving…' : 'Leave seat'}
        </button>
      )}
    </>
  );
  const seatOptions = mySeat && cash && (straddleOn || mySeat.waiting) && (
    <div className="seat-options">
      {straddleOn && (
        <label className="toggle">
          <input type="checkbox" checked={mySeat.straddle} onChange={(e) => seatCall('seat:prefs', { straddle: e.target.checked })} />
          Straddle when I'm under the gun
        </label>
      )}
      {mySeat.waiting && (
        <label className="toggle">
          <input type="checkbox" checked={mySeat.waitForBigBlind} onChange={(e) => seatCall('seat:prefs', { waitForBigBlind: e.target.checked })} />
          Wait for the big blind
        </label>
      )}
    </div>
  );
  // On a computer the same options sit under the action bar as small chips, so they don't take a whole row of words.
  const seatChips = mySeat && cash && (straddleOn || mySeat.waiting) && (
    <div className="seat-chips">
      {straddleOn && (
        <button
          className="seat-chip"
          aria-pressed={mySeat.straddle}
          title="Straddle automatically when you're under the gun"
          onClick={() => seatCall('seat:prefs', { straddle: !mySeat.straddle })}
        >
          {mySeat.straddle && <span aria-hidden>✓ </span>}Straddle
        </button>
      )}
      {mySeat.waiting && (
        <button className="seat-chip" aria-pressed={mySeat.waitForBigBlind} title="Wait for the big blind before you're dealt in" onClick={() => seatCall('seat:prefs', { waitForBigBlind: !mySeat.waitForBigBlind })}>
          {mySeat.waitForBigBlind && <span aria-hidden>✓ </span>}Wait for the big blind
        </button>
      )}
    </div>
  );
  const hostPanel = (view.isHost || view.coHosts.some((c) => c.playerId === view.me.playerId)) && cash && (
    <HostPanel
      view={view}
      fmt={fmt}
      onSettings={() => {
        close();
        setDialog({ kind: 'settings' });
      }}
    />
  );

  // The panel starts open for a host whose game hasn't started, so Start game is in view; after that it's the player's pick.
  const drawer = wide && (drawerPick ?? (!!hostPanel && !view.started));
  const openDrawer = () => setDrawer(true);
  // Before a cash game starts (or after the host stops it), the middle of the table says what happens next. It used to be
  // a banner above the table, which took height from the felt: when it went away at the start, the felt grew and every
  // seat slid to a new spot while the first cards were dealt (#383). Before the first hand the middle is empty; after a
  // stop the note goes under the last hand's result, where "Next hand in" would be (see .board-notice.after-hand).
  const canRun = view.powers.includes('run');
  const startNotice =
    cash && !view.started
      ? {
          text:
            view.history.length > 0
              ? canRun
                ? `The game is stopped. ${portrait ? 'Start it again from the ☰ menu' : wide ? 'Press Start game under Host & log to deal again' : 'Press Start game to deal again'}.`
                : 'The game is stopped. Waiting for the host to start it again.'
              : canRun
                ? portrait
                  ? 'Take a seat and invite friends, then start the game from the ☰ menu.'
                  : `Take a seat, send friends the invite link, then press Start game${wide ? ' under Host & log' : ''}.`
                : 'Waiting for the host to start the game.',
          onClick: wide && canRun ? openDrawer : undefined,
        }
      : null;
  // On a phone, while the last hand is still on the table after a stop (its board, the result, the cards shown at the
  // bottom seat), the middle is full, and on a small phone table the note doesn't fit there (Table's onNoticeRoom): then
  // it goes under the table. Before the first hand it is the text of the empty bar there (ActionBar's note), so the area
  // under the table grows no taller for it; after a stop it goes over the bar, where the area holds its height (Dock).
  const noticeUnder = !!startNotice && portrait && (!!view.hand || !noticeRoom);
  // Notes about you, the host's waiting requests and the host stopping the game go under the table with your buttons
  // rather than above the felt, where they took its height: every seat moved when one came or went, often mid-hand
  // (#388). The area under the table holds its height (Dock), so a note that fits in the room it already holds moves
  // nothing. One note fits at a no-limit table for a seated player; a fixed-limit table on a laptop (whose room is kept
  // for a shorter bar), several notes at once, or someone watching without a seat can still need more, once: the area
  // then keeps that height. On your turn they give way to the betting buttons, which that room is kept for (except where
  // the window is too narrow for the side column: see .dock-notes in styles.css); the host still sees the count in
  // Host controls, on Host & log or on the menu.
  const yourTurn = !!view.legal || !!view.canDraw || view.canVoteRunItTwice;
  // The fair-dealing warning (#438): red, in the place of the hand's name on the bar under the table, from the deal to the
  // next hand, your own turn included. That line is always there and its room is kept, so the warning never takes the
  // table's height (it was a banner above the table, and every seat moved when it came or went). Phones held sideways
  // have no hand line: it takes the logo's place in the top bar there, beside the game and the level clock. Details has the whole of it.
  const seedAlarm = seedWarning && (
    <button type="button" className="seed-alarm" aria-haspopup="dialog" onClick={() => setDialog({ kind: 'seed', text: seedWarning.text, otherDevice: seedWarning.otherDevice, hand: view.hand!.handNumber })}>
      <span className="seed-alarm-text">
        {'\u26a0'} {seedWarning.line}
        {portrait ? ' \u203a' : (
          <>
            . <u>Details</u>
          </>
        )}
      </span>
    </button>
  );
  const dockNotes = [
    noticeUnder && view.hand && (
      <div className="banner" key="stopped">
        {startNotice!.text}
      </div>
    ),
    view.stopAfterHand && (
      <div className="banner" key="stop" role="status">
        The host is stopping the game after this hand.
      </div>
    ),
    pending > 0 && (
      <div className={`banner attention${portrait || wide ? ' clickable' : ''}`} key="requests" onClick={portrait ? () => setSheet('menu') : wide ? openDrawer : undefined}>
        {pending} {pending === 1 ? 'request is' : 'requests are'} waiting for you. {portrait ? 'Tap to see.' : wide ? 'Click to see.' : 'See Host controls.'}
      </div>
    ),
    ...myBotRequests.map((r) => (
      <div className="banner" key={r.id}>
        Your bot {r.name} is waiting for the host to let it sit…{' '}
        <button onClick={() => call('bot:remove', { playerId: r.playerId }).catch((e: Error) => alert(e.message))}>Cancel</button>
      </div>
    )),
    rebuyRequest && (
      <div className="banner" key="rebuy">
        Waiting for the host to approve your {fmt(rebuyRequest.amount)} rebuy…
      </div>
    ),
    mySeat?.sittingOut && (
      <div className="banner" key="away">
        {mySeat.sitOutReason === 'busted'
          ? "You're out of chips."
          : mySeat.sitOutReason === 'timeouts'
            ? 'You were marked away after running out of time.'
            : mySeat.sitOutReason === 'host'
              ? 'The host sat you out.'
              : "You're sitting out."}
        {mySeat.owesBlinds && ' You will post the blinds you missed when you come back.'}{' '}
        {(mySeat.sitOutReason === 'busted' || !canSitIn) && canRebuy ? (
          <button className="primary" onClick={() => setDialog({ kind: 'rebuy' })}>
            Add chips
          </button>
        ) : canSitIn ? (
          <button className="primary" onClick={() => seatCall('seat:sitOut', { value: false })}>
            I'm back
          </button>
        ) : (
          mySeat.sitOutReason !== 'busted' && 'You have no chips to play with.'
        )}
      </div>
    ),
  ].filter(Boolean);

  // The one-time keyboard tip never covers the table (#399): in the wide layout it takes the bottom-right corner, across
  // from the chat, where the action bar keeps clear; beside the side column, or with the wide layout's drawer open over
  // that corner, it heads the column. Either way it stays out of the felt's layout, so it coming and going can't change
  // the table's size (#350). At a tournament table that corner holds the tournament's clock (#385), so the tip heads the
  // drawer's column there, as it did before #399.
  const tipInCorner = wide && !drawer && !view.tournamentId;
  const keysTipBox = keysTip && !dialog && (
    <div className={tipInCorner ? 'tip-toast corner' : 'tip-toast'} role="status">
      <span>
        Tip: play from the keyboard. <kbd>F</kbd> folds, <kbd>K</kbd> checks, <kbd>C</kbd> calls, <kbd>R</kbd> raises
        {bettingNow !== 'fixed-limit' && (
          <>
            , <kbd>Shift</kbd>+<kbd>A</kbd> twice {bettingNow === 'pot-limit' ? 'bets the most the pot allows' : 'goes all in'}
          </>
        )}
        {bigBlind > 0 && <>, <kbd>B</kbd> switches chips and big blinds</>}
        {view.tips && prefs.tips && <>, <kbd>T</kbd> opens the coach&apos;s tip</>}.
      </span>
      <button
        onClick={() => {
          dismissKeysTip();
          setDialog({ kind: 'keys' });
        }}
      >
        All shortcuts
      </button>
      <button onClick={() => dismissKeysTip()}>Got it</button>
    </div>
  );

  return (
    <div
      ref={pageRef}
      className={['table-page', portrait && 'portrait', wide && 'wide', slim && 'slim', slim && phoneChat && 'chat-open', slim && phoneChat && keyboard && 'typing'].filter(Boolean).join(' ')}
      style={slim && phoneChat && keyboard ? { position: 'fixed', left: 0, right: 0, top: keyboard.top, height: keyboard.height } : undefined}
    >
      <header className="topbar">
        {portrait && seedAlarm}
        <a className="logo small" href="/">
          {portrait ? (
            <>
              R<span>!</span>
            </>
          ) : (
            <>
              RSDP <span>Live!</span>
            </>
          )}
        </a>
        {/* A tournament table, or one whose game rotates, leads with the game and says when it changes (#305, #373).
            At a tournament the strip under the bar names the event (in the wide layout, the box in the bottom-right
            corner: #385), so the bar just says which table. The table's name is the page's heading for screen readers,
            which jump between headings; it looks as it always has. */}
        {view.tournamentId || view.rotation ? (
          <h1 className="sr-only">{view.tournamentId ? (view.name.match(/· (Table \d+)$/)?.[1] ?? view.name) : view.name}</h1>
        ) : null}
        {view.tournamentId ? (
          <TournamentGameLine view={view} fmt={fmt} portrait={portrait} narrow={narrowBar} tight={tightBar} holding={runningOut} />
        ) : view.rotation ? (
          <CashGameLine view={view} fmt={fmt} portrait={portrait} narrow={narrowBar} tight={tightBar} levelText={levelText} />
        ) : (
          /* On a desktop the line never wraps, so nothing that comes and goes in the bar (the Pick button, Paused, a
             level's clock) changes its height and moves the table (#408). When it doesn't fit, the table's name gives
             way first; the whole line is in the tooltip. */
          <span className="stakes" title={barLine}>
            {/* The first dot goes with the name, so a name cut short ends in "…", not "· ". */}
            <span className="stakes-name">
              <b role="heading" aria-level={1}>
                {barName}
              </b>
              {!portrait && barLine !== barName && ' ·'}
            </span>
            <span className="stakes-more">
              {game && (
                <>
                  {portrait ? <br /> : ' '}
                  {[game.label, game.stakes].filter(Boolean).join(' ')}
                </>
              )}
              {pickLine && (
                <>
                  {dot(!game)}
                  {pickLine}
                </>
              )}
              {levelText && (
                <>
                  {dot(!game && !pickLine)}
                  {levelText}
                </>
              )}
              {bombPot && <b>{dot(!game && !pickLine && !levelText)}Bomb pot</b>}
              {view.paused && <b className="paused">{dot(!game && !pickLine && !levelText && !bombPot)}Paused</b>}
            </span>
          </span>
        )}
        {canPickNow(view) && !picker && (
          <button className="primary pick-button" onClick={() => setPicker(true)} title="Dealer's choice: pick the game for after this hand">
            Pick<span className="pick-more"> next game</span>
          </button>
        )}
        {bigBlind > 0 && (
          <button
            className="units-toggle"
            aria-pressed={prefs.units === 'bb'}
            // The name starts with the words on the button, as they read (WCAG's label in name), then says what it does.
            aria-label={`${dollars ? '$' : 'Chips'} BB: show amounts in big blinds`}
            onClick={() => setPrefs({ units: prefs.units === 'bb' ? 'chips' : 'bb' })}
            title={`Show amounts in ${prefs.units === 'bb' ? (dollars ? 'dollars' : 'chips') : 'big blinds'} (B)`}
          >
            <span className={prefs.units === 'bb' ? '' : 'on'}>{dollars ? '$' : 'Chips'}</span>
            {/* A space for screen readers ("Chips BB", not "ChipsBB"); the button lays its two halves out side by side. */}
            {' '}
            <span className={prefs.units === 'bb' ? 'on' : ''}>BB</span>
          </button>
        )}
        {portrait ? (
          <>
            {!slim && (
              <button className="chat-button" onClick={() => setSheet('chat')} aria-label={unread ? `Chat, ${unread} new` : 'Chat'}>
                💬{unread > 0 && <span className="badge">{unread}</span>}
              </button>
            )}
            <button onClick={() => setSheet('log')}>Log</button>
            <button aria-label={pending > 0 ? `Menu, ${pending} ${pending === 1 ? 'request' : 'requests'} waiting` : 'Menu'} onClick={() => setSheet('menu')}>
              ☰{pending > 0 && <span className="badge">{pending}</span>}
            </button>
          </>
        ) : (
          <>
            <button className="invite-button" onClick={copyLink}>
              {copied ? 'Link copied' : 'Invite'}
            </button>
            {seatButtons}
            {wide && (
              <button className={drawer ? 'drawer-button on' : 'drawer-button'} aria-expanded={drawer} aria-controls="records-panel" onClick={() => setDrawer(!drawer)}>
                {hostPanel ? 'Host & log' : 'Log'}
                {pending > 0 && (
                  <span className="badge" aria-label={`, ${pending} ${pending === 1 ? 'request' : 'requests'} waiting`}>
                    {pending}
                  </span>
                )}
              </button>
            )}
            <TableMenu
              items={[
                { label: 'People', hint: `${view.watchers.length} watching`, onClick: () => setDialog({ kind: 'people' }) },
                { label: 'How to play', onClick: () => setDialog({ kind: 'rules' }) },
                { label: 'Keyboard shortcuts', hint: <kbd>?</kbd>, onClick: () => setDialog({ kind: 'keys' }) },
                { label: 'Look, sound and me', onClick: () => setDialog({ kind: 'look' }) },
                { label: 'Send feedback', hint: '✉️', onClick: () => setDialog({ kind: 'feedback' }) },
                {
                  label: `Sound: ${VOLUME_NAME[volume].replace(/^Sound /, '')}`,
                  hint: volume === 0 ? '🔇' : volume < 0.5 ? '🔈' : volume < 1 ? '🔉' : '🔊',
                  keepOpen: true,
                  onClick: () => {
                    const v = nextVolume(volume);
                    setVolume(v);
                    if (v > 0) sounds.chips();
                  },
                },
              ]}
            />
          </>
        )}
      </header>

      {!connected && (
        <div className="banner warn" role="status">
          Connection lost. Reconnecting…
        </div>
      )}

      <main className="layout">
        <section className="felt-area">
          {/* In the wide layout the tournament's clock sits in the bottom-right corner instead, and its asks under the table
              with the other notes about you, so the table keeps its height (#385). */}
          {view.tournamentId && (
            <TableStrip
              tournamentId={view.tournamentId}
              tableId={tableId}
              seatedHere={view.me.seat !== null}
              keptHere={view.me.seat === null && place !== null}
              emptyHere={!!live && live.seats.every((s) => !s)}
              holding={runningOut}
              corner={wide}
              asksIn={wide ? tournamentAsks : null}
              handGame={view.hand ? { gameId: view.hand.gameId, betting: view.hand.betting } : null}
            />
          )}
          {readyTable && (
            <div className="banner attention" role="status">
              Your tournament table is ready.{' '}
              <a
                href={`/t/${readyTable}`}
                onClick={(e) => {
                  e.preventDefault();
                  navigate(`/t/${readyTable}`);
                }}
              >
                Go to it
              </a>
            </div>
          )}
          {unseated && (
            <div className="banner attention" role="status">
              You're no longer seated: the host removed you, or your seat was released while you were away. Your chips are counted in the ledger.{' '}
              <button onClick={() => setUnseated(false)}>OK</button>
            </div>
          )}
          {seatRequest && (
            <div className="banner">
              Waiting for the host to let you sit…{' '}
              <button onClick={() => socket.emit('seat:cancel')}>Cancel</button>
            </div>
          )}
          {slim && phoneChat && keyboard && <MiniTable view={view} fmt={feltFmt} />}
          <SeatingBanners view={view} skew={skew} onTakeSeat={(seat) => setDialog({ kind: 'seat', seat })} onJoinWaitlist={() => setDialog({ kind: 'seat', seat: 0, waitlist: true })} onPeople={() => setDialog({ kind: 'people' })} />
          {seatErrorLine}
          <Table
            view={view}
            skew={skew}
            fmt={feltFmt}
            compact={portrait}
            fill
            wide={wide}
            games={games}
            onPickSeat={cash && !mySeat && !seatRequest ? (seat) => setDialog({ kind: 'seat', seat }) : undefined}
            onAddBot={canAddBot ? addBot : undefined}
            onSeatClick={(seat) => setDialog({ kind: 'player', seat })}
            discard={view.canDraw ? { selected: discard, toggle: (i) => setDiscard((d) => (d.includes(i) ? d.filter((x) => x !== i) : [...d, i])) } : null}
            notice={noticeUnder && view.hand ? null : startNotice}
            noticeHidden={noticeUnder}
            onNoticeRoom={setNoticeRoom}
            barNamesHand
            handTag={slim}
          />
          <Dock
            reset={`${portrait}:${place}`}
            seated={place !== null}
            limit={allLimit && (view.hand ?? view.upcoming)?.betting === 'fixed-limit'}
            tips={room.tips}
            why={room.why}
          >
            {dockNotes.length > 0 && <div className={`dock-notes${yourTurn ? ' your-turn' : ''}`}>{dockNotes}</div>}
            {/* TableStrip's asks, while there is one (empty, it takes no room: .dock-notes:empty). */}
            {wide && view.tournamentId && <div className={`dock-notes tournament-asks${yourTurn ? ' your-turn' : ''}`} ref={setTournamentAsks} />}
            <ActionBar
              view={view}
              fmt={fmt}
              bigBlind={prefs.units === 'bb' && bigBlind > 0 ? bigBlind : null}
              skew={skew}
              discard={discard}
              clearDiscard={() => setDiscard([])}
              setDiscard={setDiscard}
              onPreAction={(q) => {
                preQueued.current = q;
              }}
              onRules={() => setDialog({ kind: 'rules' })}
              note={noticeUnder && !view.hand ? startNotice!.text : null}
              alarm={seedAlarm}
              slim={slim}
            />
            <div className="dock-row">
              <HandExtras view={view} />
              {!portrait && seatChips}
            </div>
          </Dock>
        </section>
        {!portrait && (
          <aside id="records-panel" className={wide ? `side drawer${drawer ? ' open' : ''}` : 'side'}>
            {!tipInCorner && keysTipBox}
            {hostPanel}
            <PartBoundary name="side panel">
              <SidePanel view={view} fmt={fmt} />
            </PartBoundary>
            {!wide && (
              <PartBoundary name="chat">
                <ChatBox view={view} letGo={hasKeyboard()} />
              </PartBoundary>
            )}
          </aside>
        )}
        {wide && (
          <div className="corner-chat">
            <PartBoundary name="chat">
              <ChatBox view={view} letGo={hasKeyboard()} />
            </PartBoundary>
          </div>
        )}
        {tipInCorner && keysTipBox}
        {/* `view`, never `live`: in an all-in runout it says each card only as it lands on the felt (announce.test.ts). */}
        <QuietBoundary>
          <TableAnnouncer view={view} fmt={feltFmt} skew={skew} preQueued={preQueued} />
        </QuietBoundary>
      </main>

      {slim && (
        <PartBoundary name="chat">
          <PhoneChat view={view} open={phoneChat} typing={!!keyboard} onOpen={() => setPhoneChat(true)} onClose={() => setPhoneChat(false)} />
        </PartBoundary>
      )}

      {portrait && sheet === 'menu' && (
        <Sheet title={view.name} onClose={close}>
          {hostPanel}
          <div className="menu-buttons">
            {seatButtons}
            <button onClick={copyLink}>{copied ? 'Link copied!' : 'Copy invite link'}</button>
            <button
              onClick={() => {
                close();
                setDialog({ kind: 'rules' });
              }}
            >
              How to play
            </button>
            <button
              onClick={() => {
                close();
                setDialog({ kind: 'people' });
              }}
            >
              People · {view.watchers.length} watching
            </button>
            <button
              onClick={() => {
                close();
                setDialog({ kind: 'look' });
              }}
            >
              🎨 Look, sound and me
            </button>
            <button
              onClick={() => {
                close();
                setDialog({ kind: 'feedback' });
              }}
            >
              ✉️ Send feedback
            </button>
            {volumeButton}
          </div>
          {seatOptions}
          {seatErrorLine}
        </Sheet>
      )}
      {portrait && sheet === 'chat' && (
        <Sheet title="Chat" onClose={close} className="chat-sheet">
          <PartBoundary name="chat">
            <ChatBox view={view} autoFocus />
          </PartBoundary>
        </Sheet>
      )}
      {portrait && sheet && sheet !== 'menu' && sheet !== 'chat' && (
        <Sheet title="Table" onClose={close} tall>
          <PartBoundary name="side panel">
            <SidePanel view={view} fmt={fmt} initialTab={sheet} />
          </PartBoundary>
        </Sheet>
      )}

      {dialog?.kind === 'seat' && <SeatDialog view={view} seat={dialog.seat} waitlist={dialog.waitlist} fmt={fmt} onClose={() => setDialog(null)} />}
      {playerSeat &&
        (view.powers.length > 0 && cash ? (
          <PlayerDialog view={view} seat={playerSeat} fmt={fmt} onClose={() => setDialog(null)}>
            <PlayerExtras view={view} seat={playerSeat} onDone={() => setDialog(null)} />
          </PlayerDialog>
        ) : (
          <Modal title={playerSeat.playerId === view.me.playerId ? 'You' : playerSeat.name} onClose={() => setDialog(null)}>
            {playerSeat.bot && playerSeat.bot.ownerId !== view.me.playerId && (
              <p className="muted">
                {botOwnerLabel(playerSeat.bot, 'practice bot')}. {LEVEL_INFO[playerSeat.bot.level ?? 'normal'].about}
              </p>
            )}
            <PlayerExtras view={view} seat={playerSeat} onDone={() => setDialog(null)} />
            {playerSeat.bot?.ownerId === view.me.playerId && <MyBot view={view} seat={playerSeat} onDone={() => setDialog(null)} />}
            <div className="row">
              <button onClick={() => setDialog(null)}>Close</button>
            </div>
          </Modal>
        ))}
      {dialog?.kind === 'add-bot' && <AddBotDialog view={view} seat={dialog.seat} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'rebuy' && <RebuyDialog view={view} fmt={fmt} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'settings' && <SettingsDialog view={view} onClose={() => setDialog(null)} />}
      {/* Dealer's choice: the chooser's panel sits under the other dialogs, so How to play opens on top of it. */}
      {picker && canPickNow(view) && (
        <GamePicker view={view} skew={skew} onClose={() => setPicker(false)} onRules={(gameId, betting) => setDialog({ kind: 'rules', gameId, betting })} />
      )}
      {dialog?.kind === 'rules' && <RulesDialog view={view} gameId={dialog.gameId} betting={dialog.betting} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'people' && <PeopleDialog view={view} fmt={fmt} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'look' && <LookDialog view={view} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'keys' && <ShortcutsDialog onClose={() => setDialog(null)} />}
      {dialog?.kind === 'feedback' && <FeedbackDialog portrait={portrait} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'seed' && (
        <Modal title="Fair dealing warning" onClose={() => setDialog(null)}>
          <p>Your browser checks the seeds each hand is dealt from. For hand {dialog.hand}, {dialog.text}.</p>
          <p>
            {dialog.otherDevice ? 'If you aren\u2019t on another device, tell the table' : 'Tell the table'}, and check this hand once it&rsquo;s revealed: open it in the replayer and press Check this hand.
          </p>
          <p>
            <a href="/fairness" target="_blank" rel="noreferrer">
              How fair dealing works
            </a>
          </p>
          <button onClick={() => setDialog(null)}>Close</button>
        </Modal>
      )}
    </div>
  );
}

function gameFamily(gameId: string) {
  try {
    return getVariant(gameId).family;
  } catch {
    return 'flop';
  }
}
