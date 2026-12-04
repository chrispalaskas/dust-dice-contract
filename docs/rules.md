# Table rules (site copy)

The authoritative player-facing rules. The UI renders this; the contract enforces it.
Any change here must land together with the matching circuit/api change.

## The game

The rules are the standard Yahtzee rules: 2–6 players per table, 13 rounds; each turn you get up to three rolls of
five dice. You pre-declare a **roll strategy** for the turn (e.g. "keep fours", "chase the
straight", "stand on the first roll"); it decides your holds **once, on your first roll**,
and those holds stand for both rerolls. The scoring **category is yours to choose after you
see the final dice**. Upper-section bonus: +35 when
your six upper categories total 63+. Extra fives of a kind: +100 each while your Five of a Kind
box holds 50, with the standard joker placement rules: a further five of a kind must go in
its matching upper box if open; if that is filled, any open lower box scores its full value
(Full House 25, Small Straight 30, Large Straight 40); if only upper boxes remain, one at face
value. It cannot be burned for 0, and the +100 bonus is paid only while the box holds 50.

## Stakes and payout

- Four tables tiers: 100 / 1 000 / 10 000 / 100 000 NIGHT per seat. Your stake goes into the
  table pot when you take a seat.
- **The winner takes 99% of the pot.** 1% (rounded down; the rounding remainder stays with
  the winner) goes to the table operator's rake address, which is fixed at table creation and
  publicly visible on-chain.
- **Ties never split the pot.** Highest total wins; if tied, a finished card beats an
  unfinished one; if still tied, the lower seat number (the earlier to join) wins. In a full
  game every finisher completes in the same round, so between two finished cards the seat
  number decides. Deterministic and enforced by the contract; the table page says which rule
  decided a tied game.

## Fees, and two warnings your wallet will thank you for

- Every move you make is a transaction paid in DUST. DUST is a slow quantity: it builds up from
  NIGHT you hold **and have designated**, and runs down once that NIGHT moves, both over days.
  One game is far too short for either to matter, so the size of your stake does not decide
  whether your turns can be paid for — the DUST your wallet holds _now_ does. The join panel
  shows it beside your NIGHT.
- **Winnings arrive undesignated.** They generate no DUST until you designate them. Your
  first designation is free; re-designating costs DUST — do not empty your DUST tank before
  designating a payout.

## Timeouts — a table can never trap your stake

- Miss your turn deadline and your remaining categories score zero; the game continues
  without you. Anyone can trigger this — no one has to wait on a vanished player.
- If the table itself stalls (the operator stops resolving rolls), anyone can trigger an
  abort after the table deadline: **every seated player gets their full stake back**, and the
  rake gets nothing.

## Fairness — verify any game yourself

Dice come from a commit–reveal scheme: the operator commits to a secret seed before the
table opens; your per-turn entropy is forced from a key you commit to when you join; every
roll mixes in a running digest of the whole game so far. Neither you, other players, nor the
operator can steer a single die — the operator's only power is to stop resolving (which ends
in the refund above, never in a changed outcome). When a game ends, the seed becomes public:
the **Verify this game** panel re-derives every roll of the game in your browser, and you
can do the same offline from the chain log alone.

The operator does not play at tables it operates.

## What this site is not

Dice and scorecards are public — this is an open-information game and we make no privacy
claims about play. This deployment is a technology demo on a test network; the NIGHT staked
here is test value. See the legal note in the README.
