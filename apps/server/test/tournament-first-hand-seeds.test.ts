import { beforeAll, describe, expect, it } from 'vitest';
import { variants } from '@rsdp/engine/core';
import { registerAllVariants } from '@rsdp/engine/variants';
import { defaultSettings } from '@rsdp/tournament';
import { defaultSettings as tableSettings } from '@rsdp/engine/settings';
import { FAIR_LEAD_MS, FAIR_SEED_WAIT_MS, TableRuntime } from '../src/runtime/table';
import type { TournamentHooks } from '../src/runtime/types';
import { FakeClock, seeded } from './fake-clock';
import { players, setup } from './tournament-helpers';

beforeAll(() => registerAllVariants(variants));

/**
 * A tournament seats its players itself, while their browsers are still on the lobby page. The first deal waits a
 * little for each one's seed, connected to the table yet or not (#526): on 2 December 2026 a real event's hand 1
 * was dealt from the server's seed alone.
 */
describe("a tournament table's first hand and the players' seeds", () => {
  async function started(n = 2) {
    const env = setup(undefined, { fairLeadMs: FAIR_LEAD_MS });
    const id = await env.manager.create('host', defaultSettings({ name: 'Seeds', startingStack: 1000, start: { kind: 'manual' } }));
    for (const p of players(n)) await env.manager.command(id, p.id, p.name, { type: 'register', playerId: p.id, displayName: p.name });
    await env.manager.command(id, 'host', 'Host', { type: 'startNow', by: 'host' });
    const [rt] = env.tables.values();
    return { env, rt: rt as TableRuntime, at: env.clock.now() };
  }
  const arrive = (rt: TableRuntime, id: string) => {
    rt.connect(id);
    rt.addClientSeed(id, { commit: rt.nextCommit(), seed: 'abcdef0123456789' });
  };
  const seedsOf = (rt: TableRuntime) => rt.state.hand!.input.fair!.clientSeeds.map((c) => c.playerId).sort();

  it('waits for players who are still on their way, and deals as soon as the last seed is in', async () => {
    const { env, rt } = await started();
    // Past the lead time, with nobody at the table yet: before the fix the hand was dealt here with no seeds.
    env.clock.advance(FAIR_LEAD_MS + 500);
    expect(rt.state.hand).toBeNull();
    arrive(rt, 'p1');
    env.clock.advance(1000);
    expect(rt.state.hand).toBeNull();
    arrive(rt, 'p2');
    expect(seedsOf(rt)).toEqual(['p1', 'p2']);
    expect(env.errors).toEqual([]);
  });

  it('waits no longer than the limit for a player who never turns up', async () => {
    const { env, rt, at } = await started();
    arrive(rt, 'p1');
    env.clock.advance(FAIR_SEED_WAIT_MS - (env.clock.now() - at) - 1);
    expect(rt.state.hand).toBeNull();
    env.clock.advance(1);
    expect(seedsOf(rt)).toEqual(['p1']);
  });

  it('the wait is for one deal: later hands wait only for connected players, as before', async () => {
    const { env, rt } = await started();
    arrive(rt, 'p1');
    env.clock.advance(FAIR_SEED_WAIT_MS);
    expect(rt.state.hand!.input.handNumber).toBe(1);
    // p2 never comes: folded when their offline grace runs out. Hand 2 follows without another 10-second wait.
    rt.addClientSeed('p1', { commit: rt.nextCommit(), seed: 'abcdef0123456789' });
    let overAt: number | null = null;
    for (let i = 0; i < 400 && rt.state.hand!.input.handNumber === 1; i++) {
      const h = rt.state.hand!;
      if (h.phase === 'complete') overAt ??= env.clock.now();
      if (h.phase !== 'complete' && h.toAct !== null && rt.state.seats[h.toAct]?.playerId === 'p1') rt.act('p1', { type: 'fold' });
      else env.clock.advance(100);
    }
    expect(rt.state.hand!.input.handNumber).toBe(2);
    expect(env.clock.now() - overAt!).toBeLessThan(FAIR_SEED_WAIT_MS);
  });

  it('players seated a moment apart: the deal still comes forward when the last seed is in', () => {
    // On a real server the seats are filled a millisecond or two apart, so the waits end a moment apart too. The
    // table once stopped listening for seeds as soon as the wait got any shorter, and sat out the whole 10 seconds.
    const clock = new FakeClock();
    // The director seats everyone as one batch, then lets the table run.
    let busy = true;
    const hooks: TournamentHooks = {
      busy: () => busy,
      gate: () => 'deal',
      level: () => ({ gameId: 'nlhe', stakes: { smallBlind: 10, bigBlind: 20, ante: 0, anteType: 'per-player', bringIn: 0, smallBet: 0, bigBet: 0 } }),
      handStarted: () => {},
      handEnded: () => {},
    };
    const rt = TableRuntime.create({ id: 't1', hostId: 'host', settings: tableSettings('tournament') }, { clock, rng: seeded(), tournament: hooks, fairLeadMs: FAIR_LEAD_MS });
    const ids = ['p1', 'p2', 'p3'];
    const t0 = clock.now();
    ids.forEach((id, seat) => {
      rt.placePlayer({ seat, playerId: id, name: id.toUpperCase(), stack: 1000 });
      clock.advance(1);
    });
    rt.state.started = true;
    busy = false;
    rt.poke();
    for (const id of ids) rt.connect(id);
    for (const id of ['p3', 'p2', 'p1']) {
      clock.advance(10);
      rt.addClientSeed(id, { commit: rt.nextCommit(), seed: 'abcdef0123456789' });
    }
    expect(rt.state.hand).toBeNull();
    clock.advance(FAIR_LEAD_MS - (clock.now() - t0));
    expect(seedsOf(rt)).toEqual(ids);
  });
});
