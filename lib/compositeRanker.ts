// Composite ranker: assemble the board from the snapshot, score every row, and rank by
// implied launch value. Financial assumption: the board's rank is the model's value claim —
// rank 1 is the highest credibility-adjusted implied FDV — while the dashboard's default
// sort is the composite Radar Score, shown as its own column. Clamp/fallback bounds: the
// board holds the 40 watchlist slugs plus the top early protocols by TVL (200-240 rows);
// flagged watchlist rows keep their row with a 0.1x / 0.25x credibility factor and the
// unadjusted value shown beside it; Radar Score weights always renormalize to sum 1.
import { ageDays, ageMonths } from './snapshotLoader.ts';
import { EXCLUDED_CATEGORIES, MIN_TVL_USD, auditTokenlessFunnel, recordsNoToken } from './tokenlessFilter.ts';
import { buildPeerBenchmarks, estimateLaunchValue, medianOf, resolveBenchmark } from './peerValuation.ts';
import { computeTgeReadiness } from './tgeReadiness.ts';
import { buildFarmSteps } from './farmingPlaybook.ts';
import type { Benchmarks, Enrichment, FunnelSummary, PeerComparator, RadarData, ScoredRow, Snapshot, SnapshotProtocol } from './types.ts';

/** The model's version label: the dashboard names it and the README quotes it. */
export const MODEL_VERSION = 'shadowfdv-1';

/** How many pre-token protocols below the watchlist floor the early radar carries, by TVL. */
export const EARLY_ROWS = 180;

/** Assumed community/airdrop allocation share of launch FDV, for the saturation metric. */
export const AIRDROP_SHARE = 0.07;

/** The three Radar Score presets: Balanced, Revenue Purist, Under-Farmed Gem. */
export const RADAR_PRESETS: Record<string, { fdv: number; revenue: number; tge: number; saturation: number }> = {
  balanced: { fdv: 0.35, revenue: 0.25, tge: 0.25, saturation: 0.15 },
  revenue: { fdv: 0.2, revenue: 0.45, tge: 0.2, saturation: 0.15 },
  underfarmed: { fdv: 0.3, revenue: 0.15, tge: 0.2, saturation: 0.35 },
};

/** Empirical percentile rank of `value` in a sorted ascending array, 0..1, ties averaged. */
export function percentileRankOf(sorted: number[], value: number): number {
  if (sorted.length <= 1) return 0.5;
  let below = 0;
  let equal = 0;
  for (const v of sorted) {
    if (v < value) below++;
    else if (v === value) equal++;
  }
  return (below + 0.5 * equal) / sorted.length;
}

/** The composite Radar Score from percentile components and a weight preset (0..100). */
export function computeRadarScore(
  pctFdv: number,
  pctRevenue: number,
  tgeReadiness: number,
  saturation: number,
  weights: { fdv: number; revenue: number; tge: number; saturation: number },
): number {
  const sum = weights.fdv + weights.revenue + weights.tge + weights.saturation;
  const w = { fdv: weights.fdv / sum, revenue: weights.revenue / sum, tge: weights.tge / sum, saturation: weights.saturation / sum };
  return Math.round(100 * (w.fdv * pctFdv + w.revenue * pctRevenue + w.tge * (tgeReadiness / 100) + w.saturation * saturation) * 100) / 100;
}

/** The three closest tokenized peers in the same category, by log TVL distance. */
function closestTokenizedPeers(
  p: SnapshotProtocol,
  snapshot: Snapshot,
  peerFees30d: Map<string, number>,
): PeerComparator[] {
  const peers = snapshot.protocols
    .filter((q) => q.slug !== p.slug && q.mcap_usd !== null && q.mcap_usd > 0 && q.category === p.category && q.tvl_usd >= 5_000_000)
    .map((q) => ({ q, dist: Math.abs(Math.log(q.tvl_usd) - Math.log(p.tvl_usd)) }))
    .sort((a, b) => a.dist - b.dist || (a.q.slug < b.q.slug ? -1 : 1));
  const picked = peers.slice(0, 3);
  if (picked.length < 3) {
    const extra = snapshot.protocols
      .filter((q) => q.slug !== p.slug && q.mcap_usd !== null && q.mcap_usd > 0 && !picked.some((x) => x.q.slug === q.slug))
      .map((q) => ({ q, dist: Math.abs(Math.log(q.tvl_usd) - Math.log(p.tvl_usd)) }))
      .sort((a, b) => a.dist - b.dist || (a.q.slug < b.q.slug ? -1 : 1))
      .slice(0, 3 - picked.length);
    picked.push(...extra);
  }
  return picked.map(({ q }) => {
    const peerFees = peerFees30d.get(q.slug);
    return {
      slug: q.slug,
      name: q.name,
      mcap_usd: q.mcap_usd as number,
      tvl_usd: q.tvl_usd,
      mult_tvl: Math.round((q.mcap_usd as number / q.tvl_usd) * 10000) / 10000,
      mult_fees:
        peerFees !== undefined && peerFees > 0
          ? Math.round((q.mcap_usd as number) / (peerFees * 12) * 10000) / 10000
          : null,
    };
  });
}

/** Why a board is not one the gate will take, or null: coverage, ranks, order, farm steps. */
export function boardIssue(board: ScoredRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slugs: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) {
    if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  }
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value`;
  }
  for (const r of board) {
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

/**
 * The board's universe out of the prep-gated list (enrichment.universe, the slugs of
 * data/snapshot/protocols_tokenless.json, in file order), resolved against the sealed
 * snapshot. Every row is validated against the snapshot, and a mismatch is fatal — the
 * prep bundle must agree with the sealed input: the slug must exist, its TVL must match
 * the file, and its token record must be empty (gate 2). Non-watchlist rows are also
 * re-checked against gates 1 (category) and 4 (TVL floor) from snapshot figures; watchlist
 * rows are exempt from those two, exactly as before — a watchlist slug stays on the board
 * and is flagged instead of dropped (see METHODOLOGY.md, "Watchlist flags"). Gates 3
 * (parent inheritance) and 5 (curated exclusions) ran at prep time and are not re-run
 * here: their inputs live only in the prep files.
 */
function resolveUniverse(snapshot: Snapshot, enrichment: Enrichment): SnapshotProtocol[] {
  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const watchlist = new Set(snapshot.watchlist);
  const universe: SnapshotProtocol[] = [];
  for (const row of enrichment.universe) {
    const p = index.get(row.slug);
    if (p === undefined) throw new Error(`universe slug ${row.slug} is not in the sealed snapshot`);
    if (p.tvl_usd !== row.tvl_usd) {
      throw new Error(`universe slug ${row.slug} TVL $${p.tvl_usd} does not match the prep bundle ($${row.tvl_usd})`);
    }
    if (!recordsNoToken(p)) {
      throw new Error(`universe slug ${row.slug} records a token in the sealed snapshot (gate 2)`);
    }
    if (!watchlist.has(row.slug)) {
      if (p.category === null || EXCLUDED_CATEGORIES.has(p.category)) {
        throw new Error(`universe slug ${row.slug} fails gate 1 (category ${p.category ?? 'null'})`);
      }
      if (p.tvl_usd < MIN_TVL_USD) {
        throw new Error(`universe slug ${row.slug} fails gate 4 (TVL $${p.tvl_usd})`);
      }
    }
    universe.push(p);
  }
  return universe;
}

/**
 * Score the whole board: peer-anchored FDV scenarios, credibility flags, TGE readiness,
 * saturation, and the composite Radar Score, then rank by adjusted implied value.
 * When precomputed benchmarks are given (data/snapshot/peer_benchmarks.json, built from
 * the full fees file at prep time), they are used; otherwise the benchmarks are rebuilt
 * from the snapshot and the fees index, which degrades fees multiples to null.
 * When a precomputed funnel is given (snapshot_meta.json, written at prep time), it is
 * reported as-is; otherwise it is recomputed with the prep-time filter, which needs the
 * prep index the runtime does not carry.
 */
export function buildBoard(
  snapshot: Snapshot,
  enrichment: Enrichment,
  precomputedBenchmarks: Benchmarks | null = null,
  precomputedFunnel: FunnelSummary | null = null,
): { board: ScoredRow[]; radar: RadarData; benchmarks: Benchmarks } {
  const benchmarks = precomputedBenchmarks ?? buildPeerBenchmarks(snapshot, enrichment.fees30d);
  const universe = resolveUniverse(snapshot, enrichment);
  const funnel =
    precomputedFunnel ??
    auditTokenlessFunnel(snapshot.protocols, enrichment);

  const categoryTvl = new Map<string, number>();
  const categoryTvls = new Map<string, number[]>();
  let totalTvl = 0;
  const allTvls: number[] = [];
  for (const p of snapshot.protocols) {
    totalTvl += p.tvl_usd;
    allTvls.push(p.tvl_usd);
    if (p.category === null) continue;
    categoryTvl.set(p.category, (categoryTvl.get(p.category) ?? 0) + p.tvl_usd);
    const arr = categoryTvls.get(p.category) ?? [];
    arr.push(p.tvl_usd);
    categoryTvls.set(p.category, arr);
  }

  const sortedTvl = [...universe].map((p) => p.tvl_usd).sort((a, b) => a - b);
  const sortedChange = [...universe].map((p) => p.change_7d ?? 0).sort((a, b) => a - b);
  const sortedFees = [...universe].map((p) => (enrichment.fees30d.get(p.slug) ?? 0) * 12).sort((a, b) => a - b);
  const sortedFeesTvl = [...universe]
    .map((p) => {
      const f = enrichment.fees30d.get(p.slug);
      return f !== undefined && f > 0 ? (f * 12) / p.tvl_usd : 0;
    })
    .sort((a, b) => a - b);

  interface Interim {
    p: SnapshotProtocol;
    ageD: number | null;
    ageM: number | null;
    fees30d: number | null;
    est: ReturnType<typeof estimateLaunchValue>;
    benchmark: ReturnType<typeof resolveBenchmark>;
    flag: ScoredRow['flag'];
    tge: ReturnType<typeof computeTgeReadiness>;
  }
  const interims: Interim[] = universe.map((p) => {
    const fees30d = enrichment.fees30d.get(p.slug) ?? null;
    const benchmark = resolveBenchmark(p.category, benchmarks);
    const est = estimateLaunchValue(
      p,
      benchmark,
      fees30d,
      p.category !== null ? (categoryTvl.get(p.category) ?? p.tvl_usd) : totalTvl,
      p.category !== null ? medianOf(categoryTvls.get(p.category) ?? [p.tvl_usd]) : medianOf(allTvls),
    );
    const ageD = ageDays(snapshot.as_of, p.listed_at);
    const ageM = ageMonths(snapshot.as_of, p.listed_at);
    const tge = computeTgeReadiness(
      p,
      ageM,
      {
        change7d: percentileRankOf(sortedChange, p.change_7d ?? 0),
        annualizedFees: percentileRankOf(sortedFees, (fees30d ?? 0) * 12),
        feesTvl: percentileRankOf(sortedFeesTvl, fees30d !== null && fees30d > 0 ? (fees30d * 12) / p.tvl_usd : 0),
        tvl: percentileRankOf(sortedTvl, p.tvl_usd),
      },
      fees30d,
    );
    return { p, ageD, ageM, fees30d, est, benchmark, flag: enrichment.flags.get(p.slug) ?? null, tge };
  });

  const sortedBase = [...interims]
    .map((x) => Math.max(1, Math.round(x.est.base * (x.flag !== null ? x.flag.factor : 1))))
    .sort((a, b) => a - b);
  const sortedSat = [...interims]
    .map((x) => (x.est.base * AIRDROP_SHARE) / x.p.tvl_usd * 1000)
    .sort((a, b) => a - b);
  const sortedRev = [...interims].map((x) => x.tge.revenue).sort((a, b) => a - b);

  const rows: ScoredRow[] = interims.map((x) => {
    const unadjusted = x.est.base;
    const adjusted = Math.max(1, Math.round(unadjusted * (x.flag !== null ? x.flag.factor : 1)));
    const pctFdv = percentileRankOf(sortedBase, adjusted);
    const pctRevenue = percentileRankOf(sortedRev, x.tge.revenue);
    const estPer1k = (unadjusted * AIRDROP_SHARE) / x.p.tvl_usd * 1000;
    const saturation = percentileRankOf(sortedSat, estPer1k);
    const radar = computeRadarScore(pctFdv, pctRevenue, x.tge.score, saturation, RADAR_PRESETS.balanced!);
    const pools = enrichment.pools.get(x.p.slug) ?? [];
    return {
      rank: 0,
      slug: x.p.slug,
      name: x.p.name,
      category: x.p.category,
      chains: x.p.chains,
      tvl_usd: x.p.tvl_usd,
      change_7d: x.p.change_7d,
      listed_at: x.p.listed_at,
      age_days: x.ageD,
      age_months: x.ageM !== null ? Math.round(x.ageM * 10) / 10 : null,
      implied_value_usd: adjusted,
      implied_unadjusted_usd: unadjusted,
      flag: x.flag,
      scenarios: {
        bear: Math.max(1, Math.round(x.est.bear * (x.flag !== null ? x.flag.factor : 1))),
        base: adjusted,
        bull: Math.max(1, Math.round(x.est.bull * (x.flag !== null ? x.flag.factor : 1))),
      },
      k_factor: Math.round(x.est.kFactor * 10000) / 10000,
      k_parts: {
        momentum: Math.round(x.est.kMomentum * 10000) / 10000,
        dominance: Math.round(x.est.kDominance * 10000) / 10000,
        scale: Math.round(x.est.kScale * 10000) / 10000,
      },
      multiples: {
        tvl: x.benchmark.tvl,
        fees: x.benchmark.fees,
        source: x.benchmark.sourceName,
      },
      fees30d: x.fees30d,
      annualized_fees: x.fees30d !== null ? x.fees30d * 12 : null,
      confidence: x.est.confidence,
      tge_readiness: x.tge.score,
      tge_components: { age: x.tge.age, velocity: x.tge.velocity, revenue: x.tge.revenue },
      tge_coverage: x.tge.coverage,
      radar_score: radar,
      pct_fdv: Math.round(pctFdv * 10000) / 10000,
      pct_revenue: Math.round(pctRevenue * 10000) / 10000,
      saturation_score: Math.round(saturation * 10000) / 10000,
      est_value_per_1k: Math.round(estPer1k * 100) / 100,
      peers: closestTokenizedPeers(x.p, snapshot, enrichment.peerFees30d),
      top_pools: pools,
      farm_steps: buildFarmSteps(x.p, x.ageD, pools, x.fees30d),
    };
  });

  rows.sort((a, b) => b.implied_value_usd - a.implied_value_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  rows.forEach((r, i) => {
    r.rank = i + 1;
  });

  const topPick = [...rows].filter((r) => r.flag === null).sort((a, b) => b.radar_score - a.radar_score || (a.slug < b.slug ? -1 : 1))[0];
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    watchlist_size: snapshot.watchlist.length,
    board_size: rows.length,
    funnel: {
      scanned: funnel.scanned,
      pretoken: funnel.pretoken,
      gate_pass: funnel.gate_pass,
      watchlist: snapshot.watchlist.length,
      board: rows.length,
    },
    raises_note: 'VC backing: unavailable — DefiLlama raises is a paid endpoint since Dec 2026 (HTTP 402); TGE readiness renormalizes without it.',
    top_pick_slug: topPick !== undefined ? topPick.slug : rows[0]!.slug,
    presets: RADAR_PRESETS,
    categories: [...new Set(rows.map((r) => r.category).filter((c): c is string => c !== null))].sort(),
    chains: [...new Set(rows.flatMap((r) => r.chains))].sort(),
    rows,
  };
  return { board: rows, radar, benchmarks };
}
