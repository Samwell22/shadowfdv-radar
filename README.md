# ShadowFDV — Token Launch Radar

**Pricing tokenless DeFi before the market does.**

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/Samwell22/shadowfdv-radar/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/Samwell22/shadowfdv-radar/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

ShadowFDV is an offline token-launch radar for the make.fun `token-radar-01` bounty. It reads a sealed DefiLlama snapshot (14 Nov 2026, 758 protocols), finds the protocols that record no token, values each one the way a market would — peer-anchored multiples, not a black-box score — and shows a reader how to farm each one before its token exists.

- **Board:** 133 protocols (all 40 watchlist slugs + 93 early finds below the $50M floor), ranked by credibility-adjusted implied launch value.
- **Top pick:** Predict Fun (Prediction Market) — highest Radar Score, 95.7/100. Rank 1 by implied value: Steakhouse Financial, est. launch FDV $863.6M (base scenario).
- **100% offline at runtime:** no network calls, no external images, no external fonts. The dashboard reads one local `data.js`.
- **Model:** peer mcap/TVL and mcap/fees multiples (winsorized quartiles), dual-anchor geometric mean, TGE readiness with renormalized weights, saturation scoring. Full math in [METHODOLOGY.md](METHODOLOGY.md).

## Showcase

![ShadowFDV board: KPI cards, Alpha Quadrant scatter, Methodology Lab, leaderboard](screenshots/1-board.jpg)

![Detail view: score breakdown, Bear/Base/Bull scenarios, peer comparators, farming checklist](screenshots/2-detail.jpg)

![Filtered view: RWA protocols ranked by Radar Score](screenshots/3-filtered.jpg)

## What makes this radar different

1. **Peer-anchored valuation, not a vibe score.** Every implied value is TVL (or annualized fees) times the winsorized median multiple of tokenized peers in the same category — mcap/TVL, labeled honestly as market cap, never FDV. Sparse categories fall back to their parent group, then to the global DeFi median. Bear/Base/Bull come from the Q25/Q50/Q75 quartiles.
2. **Real yield vs ghost TVL.** The fees anchor (alpha 0.55) rewards protocols that already earn fees; a protocol with no fees record gets a TVL-only valuation, a widened Bear-Bull range, and a lower confidence label.
3. **A strict tokenless filter, audited.** Five gates (category, token record, parent inheritance, TVL floor, curated exclusions) plus a credibility flag for watchlist rows that verifiably already have a token (USDD, dTAO, XDP, INFI) or are not launch candidates (Lightning Network, two base chains). Flagged rows are value-adjusted 0.1x / 0.25x and shown with the reason and the unadjusted value. The top 15 rows were verified one by one against the prep DefiLlama record: all pass.
4. **TGE readiness without pretending.** DefiLlama's raises endpoint is paywalled (HTTP 402), so the VC signal is omitted and documented — the readiness score renormalizes over age, velocity and revenue instead of inventing VC data.
5. **A Methodology Lab, not a static table.** Three presets (Balanced, Revenue Purist, Under-Farmed Gem) plus live weight sliders recompute every Radar Score in the page, from the same formulas the engine runs.

## Data pipeline & audit funnel

| Stage | Protocols |
|---|---|
| Scanned (sealed snapshot, TVL >= $5M) | 758 |
| Record no token (no mcap, gecko_id, symbol) | 342 |
| Fail gate 1 — category (CEX, bridge, staking product, chain) | 241 |
| Fail gate 2 — snapshot records a token | 308 |
| Fail gate 3 — sub-product of a parent protocol, or versioned/wrapped name | 78 |
| Fail gate 4 — TVL below $5M | 0 (snapshot floor) |
| Fail gate 5 — curated exclusion | 5 |
| Pass all gates | 126 |
| Board rows (40 watchlist + 93 early, below the $50M floor) | 133 |

Prep enrichment (built 2026-12-08 from DefiLlama public endpoints, stored trimmed under `data/snapshot/`, 87 KB total): `/protocols` (9,207 records), `/overview/fees` (3,432 protocols, 30d fees), `/yields/pools` (15,353 pools). `raises` is unavailable: the endpoint returns HTTP 402 (paid plan). The bundle holds four files: `protocols_tokenless.json` (the 133-row gated universe, each row carrying its 30d fees), `peer_benchmarks.json` (peer quartiles plus tokenized peers' 30d fees), `yield_pools_trimmed.json` (top pools per row), and `snapshot_meta.json` (sources, fetch dates, the full funnel, and the top-15 audit). See `data/snapshot/snapshot_meta.json` for the full funnel and audit.

## Methodology in brief

- **Peer multiples:** `mult_TVL = mcap_usd / tvl_usd` over tokenized peers in the same category (TVL >= $5M), winsorized at P5/P95, quartiles Q25/Q50/Q75. `mult_Fees = mcap / (fees30d * 12)` the same way, where fees exist.
- **Est. launch FDV (per scenario):** dual-anchor weighted geometric mean, alpha 0.55 fees / 0.45 TVL; fees missing means TVL only, Bear-Bull widened by ±15%, confidence Medium (Low when the listing date is missing too). Modifiers `K = clamp(k_mom * k_dom * k_scale, 0.70, 1.45)`.
- **TGE readiness (0-100):** log-normal maturity curve peaking at 18 months (0.35), velocity from 7d momentum + chain spread (0.30), revenue from fees percentiles (0.35); weights renormalize over available signals; coverage modifier 1.00 / 0.95 / 0.88.
- **Radar Score (0-100):** `100 * (0.35*Pct(est FDV) + 0.25*revenue + 0.25*TGE/100 + 0.15*saturation)` for Balanced; presets shift the weights. Saturation: est. airdrop value per $1k TVL (7% allocation assumption), percentile-ranked.
- **Board rank** is implied FDV (base scenario, credibility-adjusted) descending. The dashboard's default sort is Radar Score, with the value rank as its own column.

## Repo map

```
shadowfdv-radar/
├── main.ts                  # entrypoint: snapshot in, board.json + data.js + dossier out
├── vendor/makefun-board.ts  # make.fun dossier library (byte-for-byte copy from the kit)
├── lib/                     # the engine (TypeScript, stdlib only)
│   ├── types.ts             # shared contracts
│   ├── snapshotLoader.ts    # parse + validate the sealed snapshot
│   ├── tokenlessFilter.ts   # the 5 tokenless gates + funnel audit
│   ├── peerValuation.ts     # winsorized peer multiples, dual-anchor FDV estimator
│   ├── tgeReadiness.ts      # TGE readiness + renormalization
│   ├── compositeRanker.ts   # board assembly, Radar Score, presets, saturation
│   └── farmingPlaybook.ts   # category-driven 6-step farm plans
├── data/
│   ├── snapshot/            # trimmed offline bundle (universe + fees, benchmarks + peer fees, pools, meta)
│   └── curated/             # curated flags + per-category farming playbooks
├── scripts/
│   ├── build-snapshot.ts    # prep-time: fetch DefiLlama -> clean -> write data/snapshot/
│   └── verify-snapshot.ts   # offline audit: schema, funnel, top ranks, no external URLs
├── dashboard/               # index.html + app.css + app.js (<= 62 KB, zero network)
├── screenshots/             # board, detail, filtered (1440x800 JPEG)
├── tests/engine/            # node:test unit tests for the engine
└── METHODOLOGY.md           # the full math
```

## Offline quickstart

```sh
# Run the radar on the sealed snapshot (Node 22.18+; stdlib only, nothing to install)
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>

# Run it twice and compare: the outputs are byte-identical
MAKEFUN_OUTPUT_DIR=out2 node main.ts --input <snapshot.json>
diff -r out out2

# Unit tests + typecheck (typescript lives in /tmp, never in the repo)
node --test "tests/engine/*.test.ts"

# Rebuild the prep bundle (reads already-fetched prep/*.json; --fetch re-downloads)
node scripts/build-snapshot.ts --snapshot <snapshot.json> --prep prep --out data --curated data/curated

# Audit the bundle and a board
node scripts/verify-snapshot.ts --repo . --board out/board.json
```

## Limitations

- **"Records no token" is not "has no token."** DefiLlama's record can lag a launch; the curated flags and the top-15 audit catch what the record misses, but a protocol could have launched a token the data does not carry yet.
- **Multiples are mcap, not FDV.** A token's FDV exceeds its market cap when supply is locked; the estimates are therefore conservative against FDV-based comps, and the dashboard says so wherever a multiple appears.
- **No VC signal.** TGE readiness omits funding data because the raises endpoint is paywalled; a well-funded protocol may look less "ready" than it is.
- **Fees coverage is partial.** 76 of 133 board rows carry a 30d fees record; the rest are valued on TVL alone with a wider range and lower confidence.
- **Estimates are the entry's own claim**, never make.fun's, and never a prediction of whether or when a token launches.
