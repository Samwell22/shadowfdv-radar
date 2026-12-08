# ShadowFDV — Methodology

Model version `shadowfdv-1`. All primary inputs come from the sealed snapshot (`as_of`
2026-11-14, 758 protocols, TVL >= $5M); prep data (30d fees folded into each universe
row, yield pools, peer benchmarks) is a secondary signal. Nothing is fetched at runtime.

**Prep / runtime split.** The five gates run at prep time (`scripts/build-snapshot.ts`)
over the full DefiLlama `/protocols` file; the gated universe is written to
`data/snapshot/protocols_tokenless.json` and the funnel to `snapshot_meta.json`. At
runtime `main.ts` takes that universe as given and only re-validates each row against
the sealed snapshot — slug exists, TVL matches, no token record (gate 2), plus gates 1
and 4 from snapshot figures for non-watchlist rows (see `resolveUniverse` in
`lib/compositeRanker.ts`). Gates 3 and 5 cannot run at runtime: their inputs (parent
records, the full protocol list) live only in the prep files. The generated per-file
indexes the bundle used to ship (`fees_index.json`, `parent_index.json`,
`peer_fees.json`) were removed: fees ride on each universe row, tokenized peers' fees
ride in `peer_benchmarks.json` under `peer_fees_30d`, and no parent index is shipped.

## 1. The tokenless filter (5 gates)

A protocol reaches the board only if it passes all five gates, in order. The first
failure stops the check and is counted in the funnel audit (`lib/tokenlessFilter.ts`).

| Gate | Rule | Funnel |
|---|---|---|
| 1 — Category | Category must not be CEX, Bridge, Canonical Bridge, Liquid Staking, Liquid Restaking, Restaked BTC, or Chain, and must not be null. | 241 fail |
| 2 — Token record | `mcap_usd`, `gecko_id` and `symbol` must all be null in the snapshot. | 308 fail |
| 3 — Parent / name | No `parentProtocol` record in the prep DefiLlama data; name must not end in a version marker (`\s(V\d+(\.\d+)?\|v\d+(\.\d+)?\|\d+\.\d+)$`), carry a whole word `wrapped`/`staked`/`staking`, or begin with an exchange name. | 78 fail |
| 4 — TVL floor | `tvl_usd >= $5,000,000`. | 0 fail (snapshot floor) |
| 5 — Curated exclusions | Not in `data/curated/exclusions_overrides.json`. | 5 fail |

126 protocols pass all gates. The board holds the 40 watchlist slugs plus the 93
passing protocols below the $50M floor, ranked by TVL — 133 rows.

**Why gate 3 excludes any parent, not just tokenized parents.** DefiLlama names a
parent as `"parent#<slug>"`, and the parent entity itself is not carried in
`/protocols` or in the snapshot (only 12 of 1,022 parent slugs resolve to a record),
so a string parent's token status cannot be resolved from the data. A sub-product is
never its own token launch — a GMX deployment is GMX's token, not a new one — so the
filter excludes any protocol with a parent record. This is also exactly the house
watchlist's rule ("DefiLlama records no parent protocol for it").

**Watchlist flags.** The 40 watchlist slugs are always on the board (coverage gate).
When a gate would drop one, it stays with a credibility flag instead:

- factor **0.1x** when the protocol verifiably already has a token: Doppler Finance
  (XDP, CoinGecko `doppler-finance`), infiniFi (INFI, `infinifi-token`), USDD (the
  stablecoin token trades publicly; the snapshot record carries no `gecko_id`),
  Bittensor dTAO (TAO and dTAO subnet tokens already trade).
- factor **0.25x** when it is verifiably not a token-launch candidate: Lightning
  Network (a Bitcoin payment network with no token by design), Hive and Noble
  (category Chain — base chains, not app protocols).

The adjusted value ranks the row; the unadjusted value is shown beside it in the
detail view, with the flag reason and source. 7 rows are flagged; none is in the top 15.

**Language.** The dashboard says a protocol "records no token", never "has no token":
DefiLlama's record is not proof, and a launch the record does not carry yet is always
possible.

## 2. Peer multiples (mcap, not FDV)

For every tokenized peer `j` in category `c` with TVL >= $5M:

```
mult_TVL(j)  = mcap_usd(j) / tvl_usd(j)
mult_Fees(j) = mcap_usd(j) / (fees30d(j) * 12)
```

Both multiple sets are **winsorized at P5/P95** (values clipped to the 5th/95th
percentile, linear-interpolation quantiles), then reduced to **Q25 / Q50 / Q75**
(Bear / Base / Bull). The median peer — not the mean — is the anchor, so one outlier
cannot drag a category.

**Sparse categories.** A category with fewer than 5 tokenized peers falls back to its
parent group, then to the global DeFi median:

- Trading: Dexs, Derivatives, Options, Options Vault, Prediction Market, Basis
  Trading, Synthetics, Interest Rate Derivatives
- Lending & Credit: Lending, CDP, CDP Manager, Uncollateralized Lending, Collateral
  Markets, Collateral Management, Leveraged Farming
- Yield & Vaults: Yield, Yield Aggregator, Risk Curators, Onchain Capital Allocator,
  Liquidity Manager, Farm
- Staking: Liquid Staking, Liquid Restaking, Restaking, Staking Pool, Restaked BTC
- RWA & Stable: RWA, Algo-Stables, Stablecoin Issuer, Stablecoin Wrapper,
  Dual-Token Stablecoin, Reserve Currency, Anchor BTC, Decentralized BTC, Crypto Card
  Issuer
- Infra & Other: everything else

Fees quartiles fall back independently: a category with too few fee-paying peers
inherits its group's fees anchor. The benchmark source (category / group / global) is
stored per row and shown in the detail view.

**Honest labeling.** Multiples use market cap because that is what DefiLlama
publishes. A token's FDV exceeds its mcap when supply is locked, so these estimates
are conservative against FDV-based comps; the dashboard labels every multiple
"mcap/TVL (market cap, not FDV)".

## 3. Estimated launch FDV

Per protocol `i` in category `c`, per scenario `s` in {Bear (Q25), Base (Q50), Bull (Q75)}:

```
TVL-anchor(i, s)  = TVL(i) * Q_s(mult_TVL)
Fees-anchor(i, s) = annualizedFees(i) * Q_s(mult_Fees)     (when fees exist)
Est_raw(i, s)     = Fees-anchor^0.55 * TVL-anchor^0.45     (weighted geometric mean)
```

When no fees record exists, alpha is 0 (TVL only), the Bear-Bull range widens by
±15% (Bear × 0.85, Bull × 1.15), and confidence drops to Medium — Low when the
listing date is missing too. With fees, confidence is High.

**Modifiers.** `K(i) = clamp(k_mom * k_dom * k_scale, 0.70, 1.45)`:

```
k_mom   = 1 + 0.15 * tanh(change_7d / 100)                                  (±15% max)
k_dom   = min(1.20, 1 + 0.10 * min(1, categoryShare / 0.5) + (tier1Chains > 2 ? 0.05 : 0))
k_scale = clamp((categoryMedianTVL / TVL(i))^0.08, 0.85, 1.15)
```

`categoryShare` is the protocol's share of its category's total TVL; tier-1 chains are
Ethereum, Solana, Base, Arbitrum, Binance, Avalanche, Polygon, Optimism, Sui, Aptos.

```
Est_FDV(i, s) = Est_raw(i, s) * K(i)          (whole dollars, >= $1)
```

The VC cross-check (flag "below last VC valuation") is skipped: no raises data exists
(see §5).

## 4. TGE readiness (0–100)

Three signals, each normalized to 0–1, combined with weights that renormalize over
the signals actually present:

```
S_age = exp(-[ln(age_mo) - ln(18)]^2 / (2 * 0.75^2))     weight 0.35
S_vel = 0.6 * Pct(change_7d) + 0.4 * min(1, ln(1 + n_chains) / ln(7))   weight 0.30
S_rev = 0.5 * Pct(annualizedFees) + 0.5 * Pct(fees / TVL)               weight 0.35
      (no fees: 0.5 * Pct(TVL) + 0.5 * Pct(change_7d))
TGE   = 100 * (Σ w'_m * S_m) * C
```

`age_mo` is months since DefiLlama first tracked the protocol (minimum 1); the
maturity curve peaks at 18 months. Percentiles are empirical ranks among the 133
board rows. `C` is the coverage modifier: 1.00 when the listing date, 7d change and
fees record are all present, 0.95 when two are, 0.88 when one or none is.

## 5. The missing VC signal

The blueprint's TGE formula included a VC-backing signal from DefiLlama's `/raises`
endpoint. That endpoint now returns **HTTP 402 (paid plan)** — the prep file
`prep/raises.json` contains only the upgrade notice. No VC data is used anywhere:
no funding totals, no round stages, no investor tiers are invented, and the
readiness weights renormalize over age, velocity and revenue. The omission is stated
in the dashboard ("VC backing: unavailable — DefiLlama raises is a paid endpoint
since Dec 2026"), in `snapshot_meta.json`, and in the README. A well-funded protocol
may therefore look less "ready" than it is; the score measures operating maturity
and traction, not cap-table pressure.

## 6. Radar Score, saturation, presets

```
EstValuePer1k(i) = (Est_FDV_base(i) * 0.07 / TVL(i)) * 1000
S_sat(i)         = percentile of EstValuePer1k among board rows (higher = less crowded)
RadarScore(i)    = 100 * (W_FDV * Pct(Est_FDV_base) + W_Rev * S_rev
                          + W_TGE * (TGE / 100) + W_Eff * S_sat)
```

The 7% is the assumed community/airdrop allocation share of launch FDV. Presets:

| Preset | W_FDV | W_Rev | W_TGE | W_Eff |
|---|---|---|---|---|
| Balanced (default) | 0.35 | 0.25 | 0.25 | 0.15 |
| Revenue Purist | 0.20 | 0.45 | 0.20 | 0.15 |
| Under-Farmed Gem | 0.30 | 0.15 | 0.20 | 0.35 |

Weights always renormalize to sum 1. The Methodology Lab in the dashboard applies
any preset — or any slider position — live, recomputing every row's Radar Score from
the same formulas (`radarScore`, `tgeReadiness`, `estimateLaunchValue` in `app.js`).

**Board rank** is the credibility-adjusted implied FDV (base scenario) descending,
rank 1 the most valuable. The dashboard's default sort is Radar Score descending,
with the value rank as its own column. The top-pick hero is the highest Radar Score
among unflagged rows.

## 7. Farming playbook

Six steps per protocol, generated from its category, main chain, TVL tier, age, top
yield pools and fees record (`lib/farmingPlaybook.ts`): wallet hygiene, the category
action (naming the protocol, its main chain, and its top pool with APY and TVL when
known), a weekly qualifying action, the hold window (30/45/60 days by age), a
claim-safety check, and a farm log. Each step carries its cost and time and is
20–600 characters. Capital is sized by TVL tier ($50–$250). The category action,
difficulty and risk tags come from `data/curated/category_playbooks.json` and are
shown in the detail view.

## 8. Worked example — Steakhouse Financial (rank 1)

| Input | Value |
|---|---|
| TVL | $2,754.0M, category Risk Curators, chains Base / Ethereum / Robinhood Chain |
| 7d change | -2.19% |
| Fees (30d) | $7,955,292 → annualized $95.5M |
| Benchmark | Risk Curators has 1 tokenized peer → Yield & Vaults group |
| Multiples (group) | TVL Q25/Q50/Q75, Fees Q25/Q50/Q75 (winsorized) |
| K | momentum 0.997 × dominance 1.107 × scale 0.85 → 0.938 |
| Est. launch FDV | Bear $155.9M / Base $863.6M / Bull $2,346.5M |
| TGE readiness | 87.0 (age curve near peak, strong fees) |
| Radar Score | 87.8 (Balanced) |

The wide Bear–Bull spread is honest: one tokenized peer in the category means the
group anchor carries real uncertainty, and the quartiles show it instead of hiding it.

## 9. Determinism and validation

- `main.ts` writes byte-identical outputs across runs (no timestamps, fixed key
  order, slug tie-breakers); verified by running twice to different directories.
- `tsc --strict` typecheck, `node --test` engine tests (filter gates, winsorized
  quartiles, sparse-category fallback, TGE renormalization).
- `scripts/verify-snapshot.ts` audits the bundle offline: schema, funnel numbers
  against `snapshot_meta.json`, top-15 rows unflagged, farm-step lengths, no external
  URL or network call in `dashboard/`.
- Top-15 manual audit: each of the 15 rows checked against the sealed snapshot and
  the prep `/protocols` record (no token, no parent, category and name clean). All
  15 pass; the audit is recorded in `snapshot_meta.json` (`top15_audit`).
