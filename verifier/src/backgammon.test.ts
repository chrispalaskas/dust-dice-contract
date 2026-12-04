// Copyright (C) Shielded Technologies
// SPDX-License-Identifier: Apache-2.0

/**
 * The Backgammon verifier against a whole recorded game, and against forgeries of it -- as
 * yacht.test.ts does for Yacht. Every record is checked twice, the way `dust-dice-verify` reports
 * it and the way the /verify page does, and the two must reach the same verdict and tally: on
 * 2026-11-23 the page ran 138 checks on a Backgammon table and the command line 222.
 */

import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  BackgammonSimulator,
  defaultBgConfig,
  openTable,
  playOut,
  rng,
  seatBoth,
  seats,
} from '../../contract/src/test/bg-harness.ts';
import { verifyBackgammon } from './backgammon.ts';
import { Checks } from './checks.ts';
import type { BackgammonLedger } from './game.ts';
import type { BackgammonRecord, BgStep, Output, TxRecord } from './record.ts';
import { Recorder, type Verdict } from './report.ts';

const T0 = 1_800_000_000;

type Effects = {
  unshieldedInputs?: Map<unknown, bigint>;
  claimedUnshieldedSpends?: Map<[unknown, { tag: string; address?: string }], bigint>;
};

interface Recorded {
  steps: BgStep[];
  txs: Map<string, TxRecord>;
}

/** Play a game, every circuit run recorded as the transaction an indexer would serve. */
async function recorded(end: 'played out' | 'resigned'): Promise<Recorded> {
  const sim = await BackgammonSimulator.create(defaultBgConfig());
  const players = seats();
  const steps: BgStep[] = [];
  const txs = new Map<string, TxRecord>();
  let balance = 0n;
  sim.onRun = (circuit) => {
    const e = sim.lastEffects as Effects;
    const created: Output[] = [];
    for (const [[, to], value] of e.claimedUnshieldedSpends ?? []) {
      if (to.tag === 'user' && to.address) created.push({ owner: to.address, value });
    }
    for (const v of e.unshieldedInputs?.values() ?? []) balance += v;
    for (const o of created) balance -= o.value;
    const txHash = `sim-${steps.length + 1}`;
    const blockHeight = steps.length + 1;
    const led = sim.getLedger() as unknown as BackgammonLedger;
    steps.push({ blockHeight, txHash, entryPoints: [circuit], failed: [], led, balance });
    txs.set(txHash, { hash: txHash, blockHeight, created, spent: [] });
  };
  await seatBoth(sim, players, T0);
  await openTable(sim, players, T0 + 5);
  let t = T0 + 10;
  if (end === 'played out') {
    ({ t } = await playOut(sim, players, rng(1), t, (msg, ok) => assert.ok(ok, msg)));
  } else {
    sim.asPlayer(players[1].sk);
    await sim.eliminate(1, true, t);
  }
  sim.asOperator();
  await sim.settle(t + 5);
  return { steps, txs };
}

async function verify({ steps, txs }: Recorded): Promise<{ verdict: Verdict; report: string }> {
  const record: BackgammonRecord = {
    address: 'simulated',
    final: async () => steps.at(-1)!.led,
    history: async () => steps,
    tx: async (hash) => txs.get(hash)!,
  };
  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.map(String).join(' '));
  const cli = new Checks(false);
  let verdict: Verdict;
  try {
    verdict = await verifyBackgammon(record, cli);
  } finally {
    console.log = log;
  }
  const page = new Recorder();
  assert.equal(await verifyBackgammon(record, page), verdict, 'the page reaches the same verdict');
  assert.deepEqual([page.passed, page.failed], [cli.passed, cli.failed], 'and the same tally');
  assert.ok(cli.passed > 0);
  return { verdict, report: lines.join('\n') };
}

describe('the Backgammon verifier against a recorded game, and forgeries of it', () => {
  let game: Recorded;
  before(async () => {
    game = await recorded('played out');
  });

  it('verifies the honest record', async () => {
    const { verdict, report } = await verify(game);
    assert.equal(verdict, 'verified', report);
  });

  it('verifies a game that ended in a resignation', async () => {
    const { verdict, report } = await verify(await recorded('resigned'));
    assert.equal(verdict, 'verified', report);
  });

  it('fails a record with one die changed', async () => {
    const i = game.steps.findIndex((s) => s.entryPoints[0] === 'move');
    const { led } = game.steps[i]!;
    const dice = { ...led.dice, a: (led.dice.a % 6n) + 1n };
    const forged = new Proxy(led, { get: (t, k) => (k === 'dice' ? dice : Reflect.get(t, k)) });
    const steps = game.steps.map((s, j) => (j === i ? { ...s, led: forged } : s));
    assert.equal((await verify({ ...game, steps })).verdict, 'failed');
  });

  it('fails a settlement paid to a stranger', async () => {
    const hash = game.steps.at(-1)!.txHash;
    const tx = game.txs.get(hash)!;
    const created = tx.created.map((o) => ({ ...o, owner: '5a'.repeat(32) }));
    const txs = new Map(game.txs).set(hash, { ...tx, created });
    assert.equal((await verify({ ...game, txs })).verdict, 'failed');
  });

  it('fails a contract holding one atom less than its stakes', async () => {
    const steps = game.steps.map((s, j) => (j === 5 ? { ...s, balance: s.balance - 1n } : s));
    assert.equal((await verify({ ...game, steps })).verdict, 'failed');
  });
});
