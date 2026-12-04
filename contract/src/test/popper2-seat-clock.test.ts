// Copyright (C) Shielded Technologies
// SPDX-License-Identifier: Apache-2.0

/**
 * popper-audit-2: refutation attempts against what docs/fast-turn-dispute.md section 5 and the
 * README's trust model promise about the seat clock. Each test makes a prediction the contract
 * could fail:
 *
 *   - a seat is never credited LESS than it waited, even by a credit that declares its time as
 *     early as `pinTime` allows (fast-turn-dispute.md: "a seat is never credited less than it
 *     waited");
 *   - a credit never moves a seat's deadline past `roundDeadline + tableTimeoutSecs - 240`
 *     ("The cap");
 *   - an honest mark and credit over-credit by at most 120 s ("An honest credit over-credits by
 *     up to 120 s"), and how far a mark that back-dates itself can push that (not stated);
 *   - an ask may land in the deadline's last second (table-interface.md: "no earlier cut-offs");
 *   - on a FAST table, a seat whose own on-chain ask is unanswered, or answered but uncredited,
 *     cannot be eliminated (README: "a seat waiting on the operator cannot be eliminated in
 *     either mode").
 *
 * "Waited" is measured the way the docs measure it: from the mark (the player's record of the
 * ask) to the credit, in chain time.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { GameDriver, alwaysStopEarly, penaltySplit } from './table-harness.ts';

const SLACK = 120; // table.compact timeSlackSecs() == clockSlackSecs()

const seated = async (fastMode: boolean): Promise<GameDriver> => {
  const g = await GameDriver.open({ seats: 2, fastMode }, { holds: alwaysStopEarly });
  await g.joinAll();
  return g;
};

/** Seat 0 asks for its first roll on chain at chain time `askAt`; returns the round deadline. */
const askOnChain = async (g: GameDriver, askAt: number): Promise<void> => {
  g.sim.asPlayer(g.players[0]!.sk);
  await g.sim.openTurn(0, g.entropyFor(0, 0), askAt);
};

const deadlineOf = (g: GameDriver): bigint => g.ledger().seatDeadline.lookup(0n).deadline;

describe('popper-audit-2: the seat clock keeps its promises', () => {
  it('an honest mark and credit: credited at least the wait, at most 120 s over it', async () => {
    const g = await seated(false);
    const D = Number(g.ledger().roundDeadline);
    const markAt = D - 295;
    await askOnChain(g, D - 300);
    await g.sim.seatClock(0, markAt, true, markAt);
    g.sim.asOperator();
    await g.sim.resolveRoll(0, D - 280);
    const creditAt = D - 260;
    await g.sim.seatClock(0, creditAt, false, creditAt);

    const gained = Number(deadlineOf(g)) - D;
    const waited = creditAt - markAt;
    assert.ok(gained >= waited, `credited ${gained} s for a ${waited} s wait`);
    assert.ok(
      gained - waited <= SLACK,
      `over-credited by ${gained - waited} s, docs say <= ${SLACK}`,
    );
  });

  it('a credit that declares its time as early as pinTime allows still credits the whole wait', async () => {
    const g = await seated(false);
    const D = Number(g.ledger().roundDeadline);
    const markAt = D - 295;
    await askOnChain(g, D - 300);
    await g.sim.seatClock(0, markAt, true, markAt);
    g.sim.asOperator();
    await g.sim.resolveRoll(0, D - 280);
    const creditBlock = D - 200;
    // pinTime: block >= now and block < now + 120, so the earliest declarable time is block - 119.
    await g.sim.seatClock(0, creditBlock - (SLACK - 1), false, creditBlock);

    const gained = Number(deadlineOf(g)) - D;
    const waited = creditBlock - markAt;
    assert.ok(
      gained >= waited,
      `an operator back-dating its credit kept ${waited - gained} s of the wait`,
    );
  });

  it('a mark that back-dates itself: how far past the wait the credit can go', async () => {
    const g = await seated(false);
    const D = Number(g.ledger().roundDeadline);
    await askOnChain(g, D - 300);
    const markBlock = D - 295;
    await g.sim.seatClock(0, markBlock - (SLACK - 1), true, markBlock);
    g.sim.asOperator();
    await g.sim.resolveRoll(0, D - 280);
    const creditAt = D - 260;
    await g.sim.seatClock(0, creditAt, false, creditAt);

    const gained = Number(deadlineOf(g)) - D;
    const waited = creditAt - markBlock;
    const over = gained - waited;
    // Not promised anywhere, recorded so the docs can state it: up to 2 x the slack.
    assert.ok(over <= 2 * SLACK, `a back-dated mark over-credits by ${over} s`);
    assert.ok(
      over > SLACK,
      `expected a back-dated mark to beat the honest ${SLACK} s bound, got ${over}`,
    );
  });

  it('never credits past roundDeadline + tableTimeoutSecs - 240, however late the credit', async () => {
    const g = await seated(false);
    const led = g.ledger();
    const D = Number(led.roundDeadline);
    const cap = BigInt(D) + led.tableTimeoutSecs - BigInt(2 * SLACK);
    await askOnChain(g, D - 300);
    await g.sim.seatClock(0, D - 295, true, D - 295);
    g.sim.asOperator();
    await g.sim.resolveRoll(0, D - 280);
    const late = D + Number(led.tableTimeoutSecs) * 3;
    await g.sim.seatClock(0, late, false, late);
    assert.equal(deadlineOf(g), cap);
  });
});

describe('popper-audit-2: there is no cut-off before the deadline', () => {
  it('an ask lands in the last second of the round, and not one second later', async () => {
    for (const fastMode of [false, true]) {
      const g = await seated(fastMode);
      const D = Number(g.ledger().roundDeadline);
      await assert.rejects(askOnChain(g, D + 1), /the round deadline has passed/);
      await askOnChain(g, D);
      assert.equal(g.ledger().seatTurn.lookup(0n).stage, 1n, 'the ask is on chain');
    }
  });
});

describe('popper-audit-2: a FAST seat waiting on the operator cannot be eliminated', () => {
  it('refuses an escalated fast seat while its ask is unanswered, then while its wait is uncredited', async () => {
    const g = await seated(true);
    assert.equal(g.ledger().fastMode, true);
    const D = Number(g.ledger().roundDeadline);
    const { q, rem } = penaltySplit(g.config.tier, 0);

    // The escalation: the player lands its own open on chain and marks it.
    await askOnChain(g, D - 100);
    await g.sim.seatClock(0, D - 95, true, D - 95);
    g.sim.asOperator();
    await assert.rejects(
      () => g.sim.eliminate(0, q, rem, D + 1),
      /waiting on the operator/,
      'an unanswered escalation is the operator silence, not the player',
    );

    // Answered, but nobody credited the wait.
    await g.sim.resolveRoll(0, D + 30);
    await assert.rejects(
      () => g.sim.eliminate(0, q, rem, D + 40),
      /not been credited/,
      'an answer without its credit is not an elimination',
    );

    // Credited: now the seat has its time back, and only past that may it go.
    await g.sim.seatClock(0, D + 50, false, D + 50);
    const credited = Number(deadlineOf(g));
    assert.ok(credited > D + 50, 'the credit moved the deadline past the credit itself');
    // The roll is in and the player owes the next move: past the credited deadline, it may go.
    await assert.rejects(() => g.sim.eliminate(0, q, rem, credited), /deadline has not passed/);
    await g.sim.eliminate(0, q, rem, credited + 1);
    assert.equal(g.ledger().seatProgress.lookup(0n).eliminated, true);
  });
});
