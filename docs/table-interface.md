# Table contract interface

Everything a client needs to drive `table.compact` without reading the Compact: the exported
circuit signatures, the argument encodings, the ledger fields to read, and what the client must
compute versus what the circuit derives for itself.

Written for the operator daemon (`service/`) and the website (`ui/`). The CLI demo (`cli/`) is a
client too and the same rules apply to it.

Contract source: [`contract/src/table.compact`](../contract/src/table.compact). Design notes:
[simultaneous-rounds.md](simultaneous-rounds.md), [table-contract.md](table-contract.md).
Measurements: [table-circuit.md](table-circuit.md).

---

## 1. The shape of a game

One deployment per table. A table fills, plays **thirteen rounds**, and settles. The
constructor's `fast: Boolean` argument fixes the table's PLAY MODE for life in the
sealed ledger field `fastMode`: `false` is the on-chain interactive mode this document mostly
describes; `true` is the fast table (docs/fast-turn-design.md) whose turns happen off-chain
against the operator and land as one composed settlement transaction of these same circuits.
Joining is consent to the mode — it is public state any client can read before staking.

The constructor's LAST argument, `house: UserAddress`, sealed as `house`, makes a **practice
table** when it is not all zero: the site's bot plays a person, the person's stake is a fee that
is never returned, and the bot never gains or loses NIGHT (§6, "Practice tables"). All zero is an
ordinary table, and everything else in this document applies unchanged. Argument order:
`(id, stake, seats, rakeTo, vrfPk, turnTimeout, tableTimeout, fast, startAfter, invite,
houseAddr)`.

```
filling ──(start: abortTable)──> playing ──(closeRound at round 12)──> playing, openRound == 13
                            │                                          │
                            │                                       settle ──> settled
                            │
                            ├─(all seats eliminated)──> abandoned ──(abortTable)──> aborted
                            └─(operator stalled)───────────────────> abortTable ──> aborted

settled / aborted ──(redeem, once per seat)──> money out
```

**Rounds are 0..12, thirteen of them, one scoring category each.** There is no pipelining and no
score-only round: a seat scores the dice it just rolled, in the round it rolled them.
`openRound == 13` means the game is over.

**Every seat plays every round independently.** There is no turn cursor. Six seats can open,
roll, hold and score in any interleaving, and six `playerMove` transactions land in one block —
measured at that width in [concurrency-probe.md](concurrency-probe.md). The round advances only
when `closeRound` is called, and `closeRound` refuses until every live seat has scored.

### One turn, in transactions

| #   | Who      | Call                                   | `seatTurn.stage` after | `vrfAnswer` after     |
| --- | -------- | -------------------------------------- | ---------------------- | --------------------- |
| 1   | player   | `playerMove(seat, 0, …)` open          | 1 `askedRoll1`         | —                     |
| 2   | operator | `resolveRoll(seat, 0, round, B, S, …)` | 1 (unchanged)          | `[seat*3+0]` answered |
| 3   | player   | `playerMove(seat, 1, …)` hold          | 2 `askedRoll2`         | —                     |
| 4   | operator | `resolveRoll(seat, 1, round, B, S, …)` | 2 (unchanged)          | `[seat*3+1]` answered |
| 5   | player   | `playerMove(seat, 1, …)` hold          | 3 `askedRoll3`         | —                     |
| 6   | operator | `resolveRoll(seat, 2, round, B, S, …)` | 3 (unchanged)          | `[seat*3+2]` answered |
| 7   | player   | `playerMove(seat, 2, …)` score         | 0 `idle`               | —                     |

**The stage is written by the player's moves only.** The operator's `resolveRoll` answers into
the separate `vrfAnswer` map — one cell per (seat, rollIndex), holding `{round, blinded,
response}` — and never touches `seatTurn`. So "whose move is it" is a read of two cells: at a
non-idle stage the seat is the **operator's** until `vrfAnswer[seat*3 + (stage-1)]` carries this
turn's round and this turn's `blinded`, and the **player's** from then on (`answered` /
`playerOwes` in table.compact). Clients fold this into an _effective_ stage numbered the old way
— asked-and-unanswered is 1/3/5, asked-and-answered is 2/4/6 — see `effectiveStage` in
`verifier/src/contracts.ts`.

**The player may score whenever its current query is answered** — after any roll. Scoring early
skips the remaining holds and rolls entirely.

**Why the resolve is kept out of the stage machine** ([bugs-found.md #35](bugs-found.md)): a fast
table settles a whole turn as ONE transaction of up to seven merged calls, and the ledger-9 node
runs every call's guaranteed transcript before any call's fallible one, refusing a transaction
where a guaranteed call follows a fallible one. A resolve is small enough to be classed
guaranteed and a player move is not, so the three resolves of a turn must be able to run FIRST,
against a state none of the turn's moves has touched. Hence a resolve reads nothing a move
writes: the query arrives as an argument, the answer lands in its own cell, and the binding
"the operator answered THIS seat's THIS query" is asserted by the move that spends the answer.

---

## 2. Exported circuits

**Nine, and nine is the measured hard limit** — see §11. Every argument to an exported circuit is
a **public input** to the proof, and its width feeds the proving domain
([bugs-found.md #14](bugs-found.md)), which is one reason the three player moves are one circuit
rather than three; the deploy ceiling is the other, and it is the binding one.

`Uint<8>` arrives from TypeScript as `bigint`, `Bytes<32>` as `Uint8Array`, `Vector<5, Boolean>`
as `boolean[]` of length 5, `UserAddress` as `{ bytes: Uint8Array }`.

### `join(slot: Uint<8>, payoutTo: UserAddress, now: Uint<64>): Uint<8>`

Claim seat SLOT `slot` (0..5, whatever the seat limit) and stake `tier`. Returns the slot — **not
a seat**: the start gives the seats (below), so a client finds its seat afterwards by its key
commitment (`tableSeatOf` in `@dust-dice/contract`), never by this number.

- The joining wallet consents by balancing its own UTXO — `receiveUnshielded` names no payer.
- Requires the caller's private state to hold `playerEntropySecret` = this seat's fresh `sk_s`.
- `payoutTo` **must not be the zero address**; it is where this seat is paid, forever (and the
  zero address is what marks a slot free).
- **Declares a time.** See §5. It is also recorded as `fillOpenedAt`, the early-start clock's
  origin (see `abortTable`), and as the slot's `slotJoinedAt`, the order the start seats in.
- **Private tables.** If the sealed `inviteHash` is non-zero, the caller's private state must
  hold the invite code: `inviteCommitment(code) == inviteHash`, proven in zero knowledge (only
  the boolean is disclosed; a wrong guess reveals nothing). The creator's browser makes the code,
  the operator seals only its hash at deploy, and the code travels in the table link's URL
  fragment. A zero `inviteHash` skips the check.
- **Conflict-free across slots** (table.compact section 9, since contract 0.4.7). A join reads
  `phase`, sealed constants and its own slot, and nothing else: two joins to different slots land
  in one block. Two to the same slot both read it free, so exactly one lands and the other fails
  on that read with its stake untouched. **Pick a free slot at random** (`tableRandomFreeSlot`),
  and on a lost race re-read and pick again.
- While filling nothing on chain counts players: `seatCount`, `activeSeats`, `pot` and
  `roundDigest` keep their constructor values. The held slots are the count
  (`tablePlayerCount`, `tableHeldSlots`).
- **A join never starts the table** — it cannot know it is the last. `abortTable` does (below):
  the operator sends it the moment every seat is taken, and anybody may.

### `playerMove(seat, kind, entropy, mask, category, nextBlinded): Uint<8>`

```
seat:        Uint<8>            the seat index returned by join
kind:        Uint<8>            0 = open, 1 = hold, 2 = score
entropy:     Bytes<32>          forced entropy on open; 32 zero bytes otherwise
mask:        Vector<5, Boolean> the hold on a hold; all-false otherwise
category:    Uint<8>            0..12 on a score; 0 otherwise
nextBlinded: JubjubPoint        the blinded VRF query for the roll this move asks for (B = rho*P);
                                unused on a score
```

Returns the seat's **next stage**, so a client can drive the state machine off the return value.

**Refused once the round deadline has passed**: every kind requires
`!blockTimeGt(roundDeadline)` (`the round deadline has passed`). A move at the deadline
second is still accepted; from the next second, `eliminate` is the seat's only exit. This
is what makes `abortTable`'s operator-stalled branch sound: the player makes every move into
an operator-owed stage, so without it an idle seat could make one move after the grace and
abort the table into a full refund (security-audit-2026-09 Finding A).

**The deadline is the SEAT's** (`seatDeadlineOf`): the round's, or later when the seat clock
credited it the time it waited on the operator (`seatClock`, below). There are no earlier
cut-offs (removed 2026-11-23, `docs/fast-turn-dispute.md`): an ask may land in the deadline's
last second. **A move reads no cell that a settlement writes ahead of it**: `seatAsk` never, and
`seatDeadline` only, which nothing but the credit writes.

**The unused arguments must carry exactly those sentinels.** They are part of the public log a
settlement verifier replays, and two encodings of one move would make it ambiguous. The circuit
rejects anything else with `only an open declares entropy` / `only a hold declares a mask` /
`only a score declares a category`.

| kind    | legal at `seatTurn.stage`                              | `entropy`                   | `mask`        | `category` |
| ------- | ------------------------------------------------------ | --------------------------- | ------------- | ---------- |
| 0 open  | 0, and `seatProgress[seat].round == openRound`         | `H(sk, tableId, openRound)` | all-false     | 0          |
| 1 hold  | 1 or 2, with the asked roll answered in `vrfAnswer`    | 32 zero bytes               | the five bits | 0          |
| 2 score | 1, 2 or 3, with the asked roll answered in `vrfAnswer` | 32 zero bytes               | all-false     | 0..12      |

A hold or a score **reveals** the roll it acts on: it reads the answer cell for the asked roll,
requires it to carry this turn's `round` and `blinded`, and proves with the witnesses
`vrfBlinding` (ρ) and `vrfGamma` that `B = ρ·P` for the input point this table, round, roll index,
prior hold and seat secret define, and that `ρ·Γ = S`. The dice are derived from Γ and written to
`seatTurn.roll` (hold) or `seatProgress.dice` (score). An open also latches `mixed =
mixEntropy(entropy, roundDigest)`. Every kind also passes `nextBlinded`, the query for the roll
this move unlocks (a point; unused on a score).

**All three kinds prove knowledge of the seat's `sk_s`** against the `C_s` recorded at join.
Without it anyone could hold nothing and score a seat's dice into its worst category. The
caller's private state must hold `playerEntropySecret`.

**`mask[i] == true` means keep die `i`.** All-false is the canonical "reroll everything".
All-true is legal but pointless — score instead.

**Declares no time.**

### `seatClock(seat, now, mark): []` — player (mark), anyone (credit)

The seat clock (`docs/fast-turn-dispute.md` section 5). `now` is pinned like `join`'s
(`pinTime`). A credit due -- a marked ask of this round, now answered -- is applied first: the
wait (`now - askedAt`) plus `clockSlackSecs()` is added to `seatDeadline[seat]`, capped at
`roundDeadline + tableTimeoutSecs - 240`. `clockSlackSecs()` is `timeSlackSecs()` (120 s), so a
credit declared as early as the pin allows still covers the whole wait. Then, with `mark`, the
seat's current ask (it must be asking, unanswered, and no earlier ask may still wait) is recorded
in `seatAsk[seat]` with `now`. Without `mark` and with nothing due it does nothing. Wholly
fallible (`resolveBallast`), so it may follow `playerMove`s in one transaction built with explicit
segments. The page sends the move and then the mark as TWO transactions (midnight-js runs the
calls of one scoped transaction in random segment order), and its own credit only when one is due
within 45 s of the seat's deadline; the operator sends the credit after its answer, last in an
escalation answer. The wait is measured to the credit, not to the answer, so a late credit (the
rescue panel's) gives a little more than the wait -- never past the cap.

### `resolveRoll(seat, rollIndex, round, blinded, response, dleqA1, dleqA2, dleqZ): []` — operator

**No deadline**: an answer may land at any time, past the round's deadline too. The seat clock
gives the player back the time it took (`seatClock`), and `eliminate` refuses a seat whose marked
ask was answered but not credited, so an operator cannot answer late and eliminate at once.

Answers one VRF query: writes `vrfAnswer[seat*3 + rollIndex] = {round, blinded, response}` after
verifying the Chaum–Pedersen DLEQ `(dleqA1, dleqA2, dleqZ)` that `response = x·blinded` for the
`x` behind the sealed `vrfPublicKey`. Requires `phase == playing`, `seat < seatCount`,
`rollIndex < 3`. **Reads nothing a player move writes** — not the stage, not the query — which is
what lets a merged fast turn run its three resolves first (§1). Filing a wrong round, a wrong
seat or a query nobody asked is harmless: no move will ever match it and the cell is overwritten
by the next honest answer.

**One circuit for all three rolls.** They were two (roll 1 latched the mixed entropy; rerolls did
not); with the latch moved to the open nothing distinguishes them, and the merge frees a slot
under the nine-circuit deploy ceiling (§11) — eight are exported now.

**It carries deliberate ballast** (`resolveBallast`): ten reads of the one `vrfAnswer` cell the
constructor writes and nothing else touches, which take the call from ~10e9 to ~31e9 of Impact
gas. That is what makes the ledger class it **wholly fallible** rather than guaranteed, so a
merged fast turn has no guaranteed transcript anywhere — satisfying the causality rule of §1 and
letting every call's gas budget be topped up, which the guaranteed half does not allow
([bugs-found.md #36](bugs-found.md)). The reads are conflict-free and add no circuit
constraints. `buildResolve` refuses to build a resolve that comes back guaranteed.

The operator's entire authority is knowledge of `x` — there is no operator address in the
contract. **The seat, roll index, round and query are arguments**: the operator reads them off
the seat's `seatTurn` (on-chain tables) or receives them over the fast channel (fast tables).
Which seat it resolves first changes nothing about anyone's dice (§4). **No time check**: a
resolve is never late.

### `closeRound(now: Uint<64>): Uint<8>` — anyone

Advances the table one round: folds the new `roundDigest`, sets `openRound` to the next round,
stamps the next `roundDeadline`. Returns the new `openRound`.

Refuses unless every seat is done: `seat >= seatCount || eliminated || seatProgress.round >
openRound`. **Declares a time.** Permissionless, so a player whose operator has gone quiet can
advance the table.

### `eliminate(seat: Uint<8>, q: Uint<64>, rem: Uint<64>, voluntary: Boolean): Uint<64>` — anyone / the seat itself

Knocks out a seat. Returns the seat's refund. Two modes on one circuit (the deploy ceiling is
nine and nine exist):

- **`voluntary == false` (timeout)** — anyone. Requires `blockTimeGt(seatDeadlineOf(seat))` and no seat-clock credit due,
  `seatProgress[seat].round == openRound`, `!eliminated`, and the seat to be the **player's** to
  move (`playerOwes`: idle, or its asked roll answered in `vrfAnswer` — the player's silence).
  An asked-and-unanswered seat is the operator's and is refused, **in both modes**. Until
  2026-11-20 fast tables waived this, which let an operator that had seen a seat's dice go quiet
  and collect the penalty (popper-audit C009). A fast seat reaches an asked stage on chain only
  by escalating; see `docs/fast-turn-dispute.md`. Penalty split: `q * 13 + rem == tier * (openRound + 1)`, `rem < 13`.
- **`voluntary == true` (resignation)** — the seat itself: the `playerEntropySecret` witness must
  open `seatIdentity[seat].keyCommit`, the same authorisation `playerMove` demands. The deadline,
  stage-parity and played-this-round guards are all waived — resign any time while the table is
  playing, even mid-resolve or right after scoring. **Also legal while the table is FILLING**
  (only voluntarily: nobody owes anything before the start): `openRound` is 0, so the
  schedule below charges `tier * 0 / 13` — a full refund, with `q = 0, rem = 0`. While filling
  `seat` names the SLOT (section 9 of table.compact): the stake is sent straight back to the
  slot's address and the slot is freed for anyone, the same key included — nothing to redeem.
  If the last player leaves a filling table it stays `filling` — empty again, still joinable —
  rather than becoming `abandoned`. **Charged one round less**:
  `q * 13 + rem == tier * openRound` — the open round does not count, so resigning always
  returns strictly more than timing out at the same point (and resigning in round one is free).
  This is the deliberate incentive to leave loudly; with the walkover in `settle`, a two-player
  resignation pays the survivor and unlocks the resigner's redeem within about a minute.

In both modes `q` is the penalty, which **stays in the pot**; `tier - q` becomes the seat's
`seatRedeemable`. Pays the caller nothing. **Declares no time.**

**At a practice table** the schedule does not apply (the identity is still required): a house
seat keeps its whole `tier` and any other seat keeps nothing — its stake stays in the pot for the
rake. A leaver's stake is sent to the house if it is the house's and to the rake address
otherwise. The return value is what the seat itself gets back.

### `settle(vrfSecret: Field, q: Uint<64>, r: Uint<64>): Uint<8>` — anyone

Pays the winner `pot - q` and the rake `q`. Returns the winning seat.

- Requires `openRound >= 13` **or `activeSeats == 1` (the walkover)**, and at least one
  un-eliminated seat. The walkover: a playing table cannot be joined and eliminated seats cannot
  win, so with one active seat the outcome is decided — settling early pays the survivor and
  unlocks every eliminated seat's `redeem` instead of making one person play out the remaining
  rounds. It cannot be forced (`eliminate` fires only on genuinely timed-out seats), and the
  operator's policy prefers eliminating a delinquent survivor (reaching `abandoned`, where every
  penalty is waived) over crowning them.
- `q * 100 + r == pot`, `r < 100`. The remainder goes to the winner.
- **`vrfSecret` is public here** and must open the sealed key: `vrfSecret * G == vrfPublicKey`
  — unless `blockTimeGt(roundDeadline + tableTimeoutSecs)`, past which the check is waived and
  `revealedVrfSecret` stays zero. See §7.
- Eliminated seats cannot win. **Declares no time.**
- **At a practice table no winner is paid.** The winner is still decided and recorded, but the
  pot goes `tier` per house seat still in the game to `house` and the rest to the rake address
  (each send skipped when it would be zero). `finalDigest` records `paid = 0` and `rake` = what
  the rake address took.

### `redeem(seat: Uint<8>): Uint<64>` — anyone

Pays seat `seat` its `seatRedeemable` to the address it recorded at join. Returns the amount.

- Requires `phase` to be `settled` (2) or `aborted` (3) — **or the seat to have left before the
  start** (`seatProgress[seat].finishedAtRound == 65534`), which is paid in any phase. Otherwise
  **refused while the table is live, and refused in `abandoned` (4)** — see §6.
- Requires `seatRedeemable[seat] > 0`; a second call finds nothing.
- Adds the amount to `seatPaid[seat]` (see §6).
- Conflict-free: six seats can redeem in one block. **Declares no time.**

### `abortTable(q: Uint<64>, rem: Uint<64>, now: Uint<64>): Uint<64>` — anyone

Ends a table that cannot finish and converts the whole pot into per-seat refunds — **or STARTS
a filling table early**. Pays no player directly on the refund paths — it writes `seatRedeemable`
and leaves the sending to `redeem`. Returns the per-seat share (0 on a start).

Legal in exactly four situations, the first outranking the second:

| situation        | condition                                                                                                  | effect                                              |
| ---------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| early start      | `phase == filling && startAfterSecs > 0 && activeSeats >= 2 && blockTimeGt(fillOpenedAt + startAfterSecs)` | `playing`, round 0 opens; no rake                   |
| never filled     | `phase == filling`, a slot held, `blockTimeGt(roundDeadline)`, and not starting                            | refund `tier` to every held slot, directly; no rake |
| operator stalled | `phase == playing`, some seat asked and **unanswered**, `blockTimeGt(roundDeadline + tableTimeoutSecs)`    | refund `tier`; no rake                              |
| all eliminated   | `phase == abandoned` (only a table that STARTED can be abandoned)                                          | refund `tier - q`; rake paid                        |

`q` and `rem` are the **per-seat** rake on `tier`, not on the pot: `q * 100 + rem == tier`,
`rem < 100`. Required unconditionally even on the paths that pay no rake, so the encoding stays
canonical. The rake is `q` times the seats that received a share.

**At a practice table** every row above keeps the house whole and the fee: a house seat or slot
gets its `tier` (as `seatRedeemable` for a seat, sent straight back for a slot), every other one
gets nothing, and its stake goes to the rake address — no 1% split, and no exemption for an
operator stall. The certificate's `rake` is everything the rake address took; `perSeat` is what a
house seat may redeem.

**THE START** (table.compact section 9). On a filling table this circuit starts the game when
every seat is taken (at once, no clock) or when the early-start clock has run with two or more
players. It seats the first `seatLimit` joiners by declared join time (the lower slot breaks a
tie) into seats `0..n-1` — so seat order is still join order — counting one slot per entropy
key (a key's later slots are not players). Every held slot it does not seat is refunded `tier`
at once: a key's second slot, and joins beyond the seat limit that landed together. It then sets
`seatCount = activeSeats = n`, `pot = tier * n`, inserts each seat's card and receipt, and folds
every seat into the digest in one hash (`startDigest`). From the start on the table is exactly
the one the rest of this document describes.

**Declares a time** (`now`, pinned like `join`'s): the early start stamps round 0's deadline
`now + turnTimeoutSecs`.

### Outage grace on fast tables (2026-09-06)

A fast seat cannot move without the operator's channel, so a round deadline that ran out while
the operator was not serving is the operator's fault, not the player's. The daemon therefore
holds its OWN eliminations after an outage (`service/src/daemon.ts` `#noteOutage`,
`lifecycle.ts` `DecideOptions.fastEliminationHoldUntil`):

- Every completed tick stamps `lastTickAt` in the state file (at most every 30 s). A tick that
  finds the previous stamp more than 60 s old has just returned from an outage — a crash, a host
  reboot, or a starved event loop (the 2026-09-04 case, #29) — and records the chain time of its
  return.
- For each FAST table, no seat is eliminated for a missed deadline until one full round length
  (that table's sealed `turnTimeoutSecs`) has passed since the return. The roster explains the
  hold ("outage grace: seat N missed its deadline while the operator was away; it can no
  longer move, and the operator will not eliminate it before T").
- On-chain tables are untouched: their players move by their own transactions, and the
  stage-parity rule already protects a seat waiting on the operator.
- Every fresh gap restarts the hold; a daemon that keeps failing never eliminates anyone.

The contract is unchanged: `eliminate` stays permissionless, so a third party could still act
during the grace. This is the daemon's policy toward its own players.

**The grace no longer gives the seat its turn back** (security-audit-2026-09 Finding A). The
contract refuses every `playerMove` past `roundDeadline`, and the channel refuses such a turn
before revealing anything. All the hold now does is keep the operator from being the party
that eliminates for its own outage. A seat at stage 0 when the deadline passed has no
penalty-free exit (`abortTable` needs a seat waiting on the operator), so once the grace ends
it is eliminated as before.

### Creator-paid private tables (2026-09-06)

A player who starts a private table pays for its deploy; the operator pays only for the tiers'
storefront tables. Three steps, two of them the operator's ops endpoint (`service/src/http.ts`):

1. **Reserve** — `POST /tables/reserve {fast, inviteHash, seats, stake, turnTimeoutSecs,
startAfterSecs}`. The operator validates the options against the contract's limits, generates
   and persists the table's 32 secret bytes (its VRF secret is derived from them,
   `vrfSecretFromSeed`), and answers with every constructor argument: `tableId`, the table's
   `vrfPublicKey`, its `rakeAddress`, and the validated stake/seats/clocks/mode/invite. Nothing
   is deployed. The reservation expires in 15 minutes (`RESERVATION_TTL_MS`), secret dropped.
2. **Deploy** — the creator's wallet deploys `table.compact` with exactly those arguments
   (`signerGateway.deployTable`, the same balance-and-submit path as every call; Moth balances a
   deploy without special handling — measured 23 s, block 11454 on the main devnet). The deploy
   carries nine verifier keys: ~43 KB against ~10 KB for a call, fee ≈ 9.9 × 10^15 DUST units.
3. **Register** — `POST /tables/register {tableId, address}`. The operator reads the SEALED ledger
   fields of the deployed contract (`Chain.seal`: tableId, vrfPublicKey, rakeAddress, tier,
   seatLimit, turnTimeoutSecs, tableTimeoutSecs, fastMode, startAfterSecs, inviteHash) and
   compares each with its reservation. One mismatch — a creator who substituted their own rake
   address, say — and the table is refused with the field named; the reservation survives so an
   honest creator whose deploy failed can retry. A match attaches the address: the table becomes
   live and unlisted, driven like any other.

_Executed 2026-09-06 03:57 on a fresh probe devnet against the real daemon
(`cli/src/fast/invite-e2e.ts`): reserve `f7cc0bef…`; a ROGUE deploy from the same reservation with
the creator's address as `rakeAddress` (`20f117aa…`, 18 s) was refused at register with
"rakeAddress is not what was reserved"; the honest deploy from the creator's wallet (`406deb52…`,
17 s) registered, appeared unlisted in the roster, refused joins without and with a wrong code,
and seated the code holder._

The creator can put anything into the deploy; what they cannot do is make the operator drive it.
A table is dead without the VRF secret behind its sealed public key (nobody else can answer its
roll queries), so a table the operator refuses is a contract nobody can play. Registration trusts the chain, never the request body.

**Who calls it.** The START branch is permissionless, and since 2026-09-04 the operator daemon
deliberately never calls `abortTable` while it holds: the players decide when to begin (the UI's
"Start now" button, any seated player). A "never-filled" refund is attempted only when the START
branch cannot apply — fewer than two players, or the wait disabled — because with 2+ players
past the clock the same call would start the game instead of refunding it.

_Executed 2026-09-03 on the probe devnet against the real operator daemon
(`cli/src/fast/filling-e2e.ts`, table `b9bdc777…`, 3 seats, `startAfterSecs` 180): two joins;
player 1 left (`eliminate(voluntary)`, refund 100 NIGHT) and the daemon paid it 25 s later
(`redeem` while filling, wallet +100); player 2 joined; the daemon started the table 196 s later
with 2 active players in 3 slots (pot 200); both live seats played a fast turn through the channel
and the daemon closed the round. Two earlier runs with a 60 s clock lost a same-block race — the
daemon's start landed first and the leave failed its read binding — which is per-read binding
working as designed._

---

## 3. What the client computes, and what the circuit derives

| Value                | Who computes it | How                                                                     |
| -------------------- | --------------- | ----------------------------------------------------------------------- |
| `sk_s`               | player          | 32 fresh CSRNG bytes, **one per table**, never reused                   |
| `C_s`                | circuit         | `entropyKeyCommitment(tableId, sk)` at join                             |
| `entropy` for a turn | **player**      | `forcedEntropyTs(sk, tableId, openRound)` — and re-proved in-circuit    |
| `mixed`              | circuit         | `mixEntropy(entropy, roundDigest)`, latched by the open                 |
| the VRF query `B`    | **player**      | `rho * P`, `P = vrfInputPoint(...)`, `rho = vrfBlindingFor(...)`        |
| the VRF answer `S`   | operator        | `x * B`, with a DLEQ proof against `vrfPublicKey` (`resolveRoll`)       |
| the dice             | circuit         | from `Gamma = S / rho`, unblinded by the player's next move             |
| `mask`               | **player**      | free choice, after seeing the dice                                      |
| `category`           | **player**      | free choice, subject to the joker rules                                 |
| penalty `q`, `rem`   | **caller**      | `tier * (round + 1)` divided by 13 — Compact has no division            |
| rake `q`, `r`        | **caller**      | `pot` divided by 100 at settle; `tier` by 100 at abortTable             |
| `vrfPublicKey`       | operator        | `x * G`, `x = vrfSecretFromSeed(32 secret bytes)`, **sealed at deploy** |

Mirrors live in `@dust-dice/contract`: `forcedEntropyTs`, `entropyKeyCommitmentTs`,
the VRF helpers in `vrf.ts`, `mixEntropyTs`, `firstRollTs`, `rerollUnderMaskTs`, `mergeStreamTs`,
`replayTurnTs`, `genesisDigestTs`, `joinDigestTs`, `roundDigestTs`, `eliminateDigestTs`,
`redeemDigestTs`, `finalDigestTs`.

**Scorecard preview is client-side.** `rawScore(category, dice)` and the whole scoring core are
exported as pure circuits on the compiled contract (`pureCircuits.rawScore`,
`pureCircuits.applyScore`, `pureCircuits.placeScore`, `pureCircuits.grandTotal`,
`pureCircuits.isComplete`), and `api/src/rules.ts` is the reference implementation of the same
rules. Use either to show "what would these dice score in each box" without a transaction.

### The dice, exactly

```
mixed   = H("dust-dice:v1:mix", entropy_s(r), roundDigest_r)
P_k     = vrfInputPoint(tableId, r, k, packHoldMask(hold before roll k), sk_s)   hash-to-curve
B_k     = rho_k * P_k          the player's query, rho_k = vrfBlindingFor(sk_s, tableId, r, k, hold)
S_k     = x * B_k              the operator's answer, DLEQ-proved against vrfPublicKey = x * G
Gamma_k = x * P_k              unblinded by the player (it proves rho_k * Gamma_k == S_k)
roll k  = deriveDice(H("dust-dice:v1:roll", tableId, vrfRollDigest(Gamma_k), mixed, r, k))
                                                                                  k = 0, 1, 2
```

The roll hash and the rejection ladder are the seed design's, unchanged: `vrfRollDigest(Gamma_k)`
sits where the operator's seed used to. The operator cannot choose a roll (one query admits one
valid answer) and never sees one before the player (it sees only `B_k`); the player cannot steer
one (`sk_s` and `rho_k` are both fixed). Construction: `contract/src/vrf-core.compact`; review:
`docs/review/vrf-review.md`. On a **fast** table the player's moves reach the operator before the
chain, so there the operator does see each roll before the turn lands (`docs/fast-turn-dispute.md`).

Roll 1 is `roll 0` in full. Rolls 2 and 3 **merge left to right**: the positions the mask does
not keep consume the fresh roll's dice **in order**. If the player holds positions 0 and 3, the
two dice they get back are `fresh[0]` and `fresh[1]` — _not_ `fresh[1]` and `fresh[2]`. This is
`mergeStreamTs`, and a verifier that merged positionally would diverge on every non-prefix hold.

**Every seat's dice stream is distinct because of `sk_s` and nothing else.** The roll context has
no seat field; the separation is in `mixed` and in `P_k`, both of which `sk_s` determines. The start seats a `C_s` once and refunds
any later slot holding it, which is what makes that sound.

---

## 4. The frozen round digest

**Every seat in round `r` derives its rolls from `roundDigest` as it stood when round `r`
opened.** `closeRound` advances it exactly once, folding round `r`'s results **in seat order**:

```
roundDigest' = H("dust-dice:v1:round", roundDigest, r, seatCount, [ {dice, out} x 6 ])
```

All six slots are folded, including ones no player took — they carry `dice = [1,1,1,1,1]`,
`out = false`. A replay that folded only the seated rows produces a different hash.

Consequences for a client:

- **The order the operator resolves seats in cannot change anybody's dice.** A client may resolve
  in any order and may parallelise across wallets.
- **A verifier does not need to know the submission order.** Replay walks seats by index.
- Do not cache `mixed` across a round boundary — `playerMove(open)` clears it.

---

## 5. Time

The kernel exposes block-time **predicates** only; there is no `blockTime()` accessor. So a
circuit that stamps a deadline is told the time and pins the claim:

```
blockTimeGte(now)  and  blockTimeLt(now + 120)   =>   now in (blockTime - 120, blockTime]
```

**Only `join` and `closeRound` take a `now`.** Everything else compares real block time against a
stored deadline. A client should pass its best estimate of current block time in seconds; passing
a time ahead of the chain is rejected outright, and passing one more than 120 s behind is too.

`roundDeadline` is the single deadline field:

| field                              | meaning                                                                                    |
| ---------------------------------- | ------------------------------------------------------------------------------------------ |
| `roundDeadline`                    | while `filling`: the fill deadline. While `playing`: when the open round must be finished. |
| `roundDeadline + tableTimeoutSecs` | the operator's grace, and the point past which `settle` waives the VRF-secret check        |

`turnTimeoutSecs` covers a **whole round** — up to four player transactions and three operator
ones per seat, plus the operator's round trips. Size it accordingly and show the player the round
deadline, not a per-move one. The constructor refuses any timeout at or below `120 * 2 = 240 s`
(the factor was 4 until fast tables wanted five-minute rounds; a 300 s round survives the worst
120 s shave with 180 s left).

---

## 6. Money

```
contract balance  ==  pot  +  SUM(seatRedeemable)            (what the chain holds)
tier * seatCount  ==  pot  +  SUM(seatRedeemable)  +  SUM(seatPaid)   (asserted in-circuit)
```

- `pot` goes to the winner and the rake. The start puts `tier` per seat into it; while filling,
  the stakes are held in the slots and counted by nothing (the balance is `tier` per held slot).
- `seatRedeemable[s]` is owed to seat `s` personally and is paid only by `redeem`, only to the
  address seat `s` recorded at `join`.
- `eliminate` moves `tier - penalty` from `pot` to `seatRedeemable[s]`.
- `settle` pays out exactly `pot`.
- `abortTable` moves the whole `pot` into `seatRedeemable`.

**`redeem` is refused while the table is live** for seats eliminated DURING play, so nothing of
a game in progress is paid out mid-game; such a player waits for the game to end, which lets the
all-eliminated waiver be applied uniformly with no claw-back. The one exception is a seat that
**left before the start**: its stake is its own again, it is paid whenever it asks, and every
later share-out skips it — `seatPaid` is what keeps the invariant true once money has left.

**`abandoned` is a pending terminal state, not a redeemable one.** When the last seat is
eliminated the penalties are still in `pot` and each seat's `redeemable` is still net of its own
penalty. One permissionless `abortTable` call waives the penalties, pays the rake and moves the
table to `aborted`; only then does `redeem` pay the right number. A client that sees
`phase == abandoned` should call `abortTable` and then `redeem`.

### Practice tables

A non-zero sealed `house` makes a practice table. Over its whole life, on every path money
leaves (`table.compact` section 10):

| stake recorded at | receives                                  |
| ----------------- | ----------------------------------------- |
| `house`           | exactly `tier`, back to `house`           |
| any other address | nothing — the stake goes to `rakeAddress` |

| exit                                                | house seat / slot                                                 | anyone else            | rake address               |
| --------------------------------------------------- | ----------------------------------------------------------------- | ---------------------- | -------------------------- |
| `settle` (play, walkover, waiver past the deadline) | `tier` (in the pot: by `settle`; eliminated earlier: by `redeem`) | 0                      | the rest of the pot        |
| `eliminate` while playing (timeout or resignation)  | `tier` into `seatRedeemable`, no penalty                          | 0 (stays in the pot)   | — (paid at the end)        |
| `eliminate` while filling (leave)                   | `tier`, sent at once                                              | 0                      | the leaver's `tier`        |
| `abortTable`: start, never filled                   | unseated/refunded slot: `tier`                                    | 0                      | each other refunded `tier` |
| `abortTable`: operator stalled, all out             | `tier` as `seatRedeemable`                                        | 0                      | every other stake          |
| `redeem`                                            | its `tier`                                                        | refused (nothing owed) | —                          |

The contract cannot tell the bot from a person, only `house` from other addresses: a person who
records `house` as their payout address is paid as the house (their stake goes to the bot's
address), and a practice table the house never sat at sends every stake to the rake. The
verifier (`verifier/src/verify.ts`) and the mirrors `forfeitsTs` / `payeeTs` /
`eliminationRefundTs` apply the same rule.

---

## 7. Verifiability

`settle` publishes `revealedVrfSecret` (`x`, with `x * G == vrfPublicKey`), and each seat's
final score reveals that seat's `sk_s` (`seatSecretRevealed`), so anyone can recompute every
`P_k`, every `Gamma_k = x * P_k` and every roll. **`revealedVrfSecret == 0` on a settled table is
a meaningful state, not "not settled yet"**: it means the game was force-settled past the
deadline without the key, and the rolls cannot be re-derived. A verifier must report such a game as
_unverified_ rather than as _verification failed_.

`finalDigest` is a closing certificate written by both `settle` and `abortTable`:
`H("dust-dice:v1:final", roundDigest, tableId, ending, winner, seatCount, paid, rake, perSeat,
verifiable)`. `winner == 6` means nobody won (an abort). Mirror: `finalDigestTs`.

`seatReceipt[s]` is a per-seat hash chain: `eliminate` folds in the penalty arithmetic, `redeem`
folds in the payout and the final scorecard. Mirrors: `eliminateDigestTs`, `redeemDigestTs`.

---

## 8. Ledger fields a client reads

Read with a one-shot `queryContractState`, never `contractStateObservable`, for read-after-write
— the observable misses rapid successive updates ([bugs-found.md](bugs-found.md) §0 #11).

### Sealed configuration

`tableId`, `tier`, `seatLimit`, `rakeAddress`, `vrfPublicKey`, `turnTimeoutSecs`,
`tableTimeoutSecs`, `fastMode`, `startAfterSecs` (0 = no early start), `inviteHash` (zero =
public; otherwise `inviteCommitment(code)` and `join` needs the code), `house` (zero = an
ordinary table; otherwise a practice table, §6).

### Table state

| field               | type         | notes                                                                                                                           |
| ------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `phase`             | enum         | 0 filling, 1 playing, 2 settled, 3 aborted, 4 abandoned. **Comes back as a `number`, not a `bigint`** — it is a Compact `enum`. |
| `seatCount`         | `bigint`     | seats, dense from 0, set by the start; **0 while filling** (the held slots are the count); frozen once playing                  |
| `activeSeats`       | `bigint`     | seats not eliminated; 0 while filling; 0 while playing means abandoned                                                          |
| `seatIdentity`      | map 0..5     | while filling, the SLOTS (a zero address is free); from the start, seat `s`'s payout address and key commitment                 |
| `slotJoinedAt`      | map 0..5     | declared join time per slot while filling; the start's seating order                                                            |
| `started`           | `boolean`    | true once the game began (full house or early start)                                                                            |
| `fillOpenedAt`      | `bigint`     | declared time of the last join; early start at `+ startAfterSecs`                                                               |
| `openRound`         | `bigint`     | 0..12 while playing; 13 means the game is over                                                                                  |
| `roundDigest`       | `Uint8Array` | frozen for the round                                                                                                            |
| `roundDeadline`     | `bigint`     | see §5                                                                                                                          |
| `pot`               | `bigint`     |                                                                                                                                 |
| `revealedVrfSecret` | `bigint`     | 0 until an honest settle (the VRF secret `x`)                                                                                   |
| `winnerSeatIndex`   | `bigint`     | meaningless before settle                                                                                                       |
| `finalDigest`       | `Uint8Array` | zeros until settle or abortTable                                                                                                |

### Per-seat maps, keyed `0..5` (all six pre-inserted, so no lookup ever aborts)

| map              | fields                                                                    |
| ---------------- | ------------------------------------------------------------------------- |
| `seatIdentity`   | `addr`, `keyCommit`                                                       |
| `seatCard`       | `scores[13]`, `filled[13]`, `fiveOfAKindBonuses`                          |
| `seatProgress`   | `round`, `total`, `finishedAtRound`, `eliminated`, `dice`                 |
| `seatTurn`       | `stage`, `round`, `entropy`, `blinded`, `mixed`, `hold1`, `hold2`, `roll` |
| `vrfAnswer`      | keyed `seat*3 + rollIndex`: `round`, `blinded`, `response`                |
| `seatRedeemable` | `bigint`                                                                  |
| `seatPaid`       | `bigint` — what `redeem` has already sent this slot                       |
| `seatReceipt`    | `Uint8Array`                                                              |

**Whether a slot is real is `seat < seatCount`, never map membership.**
`finishedAtRound == 65535` is the never-finished sentinel; `65534` marks a seat that left before
the start.

### Driving a UI off the effective stage

The ledger stage alone does not say whether the operator has answered; fold in the answer cell
(`effectiveStage` in `verifier/src/contracts.ts`: asked roll k is `2k-1` unanswered, `2k` answered):

| effective stage | show                                               | next action   |
| --------------- | -------------------------------------------------- | ------------- |
| 0               | "your turn" (if `seatProgress.round == openRound`) | player: open  |
| 1               | "rolling…"                                         | operator      |
| 2               | roll 1 dice; hold/score controls                   | player        |
| 3               | "rolling…"                                         | operator      |
| 4               | roll 2 dice; hold/score controls                   | player        |
| 5               | "rolling…"                                         | operator      |
| 6               | roll 3 dice; score controls only                   | player: score |

At effective stages 2, 4 and 6 the dice the seat is looking at are **not on chain**:
`seatTurn[seat].roll` is the previous reveal, and the current roll is `vrfAnswer[…].response`
unblinded with the seat's own ρ (`signerGateway.revealedDice` in the UI). The chain learns them
with the seat's next move.

Three details a client will otherwise only find by reading the Compact:

- **`seatProgress.dice` is written only by a score move** — never by `resolveRoll*`. During a
  turn the live dice are `seatTurn.roll`; `seatProgress.dice` is the hand the seat _banked_ for
  the round, which is what the round-digest fold and the verifier consume.
- **`seatProgress.finishedAtRound` is a round index**, despite any older `finishedAtTurn`
  naming that survives in mirrors: there is no turn index in this model. `65535` = never
  finished.
- **The winner tie-break excludes eliminated seats entirely** (in-circuit `survivorRow`:
  `s < seatCount && !eliminated`). `api`'s `winnerSeat` predates eliminations and is NOT a
  drop-in replacement for settlement prediction once any seat has been eliminated — compute the
  winner over survivors only.

---

## 9. Transaction cost

The honest arithmetic, measured by the test suite
(`describe('the transaction cost of an interactive turn')`), not estimated.

**Per turn:**

| turn              | player tx | operator tx | total |
| ----------------- | --------: | ----------: | ----: |
| full, three rolls |         4 |           3 |     7 |
| stop after roll 2 |         3 |           2 |     5 |
| stop after roll 1 |         2 |           1 |     3 |

**Per game**, plus one `join` per seat, one `closeRound` per round, one `settle`, and one
`redeem` per seat that is owed money:

| table   |  every turn full | every turn stops after roll 1 |
| ------- | ---------------: | ----------------------------: |
| 2 seats | 182 + 2 + 13 + 1 |               78 + 2 + 13 + 1 |
| 6 seats | 546 + 6 + 13 + 1 |              234 + 6 + 13 + 1 |

At two seats: **198 transactions** all-full, **94** all-stop-early. At six seats: **566** and
**254**. (The 2-seat row originally read `104 + …`, computed from the player-only count of 4
per turn instead of the 7-transaction total the 6-seat row uses — caught by the UI port, which
now derives its estimates from the per-turn table above rather than these aggregates.)

**Early scoring is the player's lever over the length of the game, and it is a big one** — a
table where everyone stops after roll 1 is well under half the traffic of one where everyone
rolls three times. A UI should make "score now" as easy to reach as "roll again", and may
reasonably tell the player that stopping early speeds the table up for everyone.

**This is more traffic than the pre-declared-policy design**, which was 1 player + 3 operator per
turn (4), because the player now transacts between rolls. The player-side transactions are
parallel across seats; the operator's are not — one wallet's spends must be sequential
([bugs-found.md](bugs-found.md) §0 #8/#22) — so at six seats the operator submits up to 18
transactions per round and that, at ~19 s to inclusion, is what sets the length of a game. An
operator that wants the full width of simultaneous rounds needs a pool of wallets, one per seat.

---

## 10. Client obligations

1. **One fresh `sk_s` per table**, from a CSRNG. Reusing one across tables makes the two seats
   linkable, and the start seats a `C_s` at most once at this table (a second slot is refunded).
2. **Fresh VRF secret and fresh `tableId` per table**, both from a CSRNG. `tableId` is a domain
   separator on every roll hash and VRF input, so a reused id replays another table's dice. The
   contract cannot generate it — `kernel.self()` is zeros in a constructor.
3. **Persist the VRF secret's 32 bytes to disk before the table is deployed.** Without them
   nobody can answer the table's roll queries; their loss after the game is survivable (a
   force-settle still pays the winner) but the game becomes unreplayable.
4. **Retry by re-reading state, not by classifying errors.** A conflict loser sees only
   `SubmissionError: Transaction submission error`; only the node's log says `ReadMismatch`, and
   it is indistinguishable from the transient `InvalidDustSpendProof`
   ([bugs-found.md #6](bugs-found.md)). Confirm from the ledger that the move did not land, then
   resubmit.
5. **Do not seat the operator at a table it operates.** With interactive holds a player who knows
   the VRF secret can compute all 32 hold outcomes before choosing — see the residual note in
   `table.compact`'s header. This is stronger than the old policy preview and the site's threat
   model should say so. (A practice table's bot is seated by design; there the result moves no
   money, so a house that knows the key gains nothing by it.)

---

## 11. The deploy ceiling — nine circuits, and why

**This contract cannot grow past nine exported circuits.** Not "should not": the deploy
transaction is refused by the node.

A deploy carries one verifier key per exported circuit. Measured on midnight-node
`2.0.0-rc.4` with `npm run deploy-probe -w cli`, which deploys a table and nothing else:

| exported circuits | verifier-key bytes | deploy                                                                      |
| ----------------: | -----------------: | --------------------------------------------------------------------------- |
|                 8 |             15,416 | lands                                                                       |
|                 9 |             19,071 | lands                                                                       |
|                10 |             21,190 | **`1010: Invalid Transaction: Transaction would exhaust the block limits`** |

So the limit sits between 19,071 and 21,190 bytes of verifier key. The previously documented
figure of "11–12 circuits" was inherited from a neighbouring project, had never been tested
here, and is wrong.

**It is bytes, not circuits, and that couples it to `k`:** a verifier key is **1,351 bytes at
k ≤ 12** and **2,119 bytes at k ≥ 13**. Which means the deploy ceiling and the admission floor
(§ the `k` discussion in [table-circuit.md](table-circuit.md) §0.1) pull in **opposite
directions**:

- `k ≤ 12` — small verifier key, deploy-friendly, but risks `OutsideTimeToDismiss` at admission.
  The previous design's `claimTimeout` sat at k=11 and was refused 1,610 times in live play.
- `k ≥ 13` — clears the admission floor, but costs 2,119 bytes of deploy budget per circuit.

Seven of the nine circuits sit at k ≥ 13; `resolveRoll` is k=12 and `seatClock` k=11
(`npm run k -w cli` in the app repo prints them all). The cap of nine is what makes `playerMove`
merge three player moves (open, hold, score) and `resolveRoll` answer all three rolls.

**For a client author this means one thing:** if you need new on-chain behaviour, it has to go
behind an existing circuit's kind discriminator, not into a new circuit. `npm run deploy-probe
-w cli` answers the question in about forty seconds.
