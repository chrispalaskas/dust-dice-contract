# The k=15 ceiling was never real

**Measured 2026-09-18 on the shipping stack.** A circuit at k=16 and one at k=17 were deployed
and called on a local ledger-8 devnet — node 1.0.1, indexer 4.3.3, proof server 8.1.0, compiler
0.31.1, runtime 0.16.0 — the same versions preprod runs. Both proved and landed on chain.

```
DEPLOY OK  9daf05e05ca13ca0bbe49f95f1a93849990591c4e3be97d8cc65a340f4b2c4e3
k=15  control  PROVED AND LANDED  tx 876ee97aad10  block 39758  18,667 ms
k=16  heavy    PROVED AND LANDED  tx 728f0e340e04  block 39762  24,006 ms
k=17  heavier  PROVED AND LANDED  tx d858769851e7  block 39767  29,362 ms
```

Reproduce with `probes/ktest` (three chained-hash circuits in one contract, sized to land on
15, 16 and 17) against `docker compose -f docker-compose.yml -f docker-compose.beside-ledger9.yml
up -d --wait`.

## What we believed, and why it was wrong

Every document in this project has said the proof server carries SRS degrees k=9..15 and cannot
fetch more, and `cli/tools/circuit-k.mjs` asserted it. The evidence for it was a directory
listing: `.cache/midnight/zk-params` holds `bls_midnight_2p{10..15}` after a cold start.

That is what the server **pre-warms**, not what it can obtain. Its own log says so the first time
a bigger circuit arrives:

```
INFO midnight_base_crypto::data_provider: Missing public parameters for k=16.
Attempting to download from the host https://srs.midnight.network/ -
this is not a trusted service, the data will be verified.
```

`srs.midnight.network` publishes `bls_midnight_2p0` through `2p25` — 12.6 MB at k=16, 25 MB at
k=17, 201 MB at k=20, 6.4 GB at k=25 — and both the ledger-8 and the ledger-9 proof-server
binaries carry the same k=0..25 table. Ledger 9 buys nothing here.

**The one place the ceiling is real is our own configuration.** The preprod VM's proof server runs
with `--no-fetch-params`, which turns its cache into a hard limit. That was our choice, for a box
we wanted to survive without egress. It is one flag.

## What a deeper circuit actually costs

- **Nothing at deploy.** The verifier key is **2,119 bytes at k=13, 15, 17, 18 and 19 alike**. The
  deploy ceiling is a cap on verifier-key bytes, so it does not tighten as k grows. The "no
  setting of k is free" tension from the E2E report only ever applied _downward_, toward the
  ~8 KB admission floor.
- **About five seconds per step of k, per call**, on this machine — and a good part of each figure
  above is inclusion at a 6.5 s block time rather than proving. A player on a small laptop pays
  more.
- **A one-off download** the first time a server meets a new degree, then it is cached.

## What this changes

The k=15 ceiling shaped the architecture. It is why `resolveTurn` was split into one roll per
transaction (table.compact, decision 9), why the contract is capped at nine circuits, and why
several designs were ruled out unbuilt. None of those decisions were wrong _for their cost_ —
a three-roll circuit at k=17 would still be ~29 s against ~19 s, and splitting bought
parallelism as well as provability. But they were taken as forced when they were trade-offs.

Anything previously rejected as "k=16, impossible" is now a question of seconds per roll, and
should be re-costed rather than re-refused — in particular a verifiable random function for the
dice, which needs the Jubjub operations the Compact standard library already exports
(`ecAdd`, `ecMul`, `ecMulGenerator`, `jubjubSchnorrVerify`) and which was shelved on this
ceiling alone.
