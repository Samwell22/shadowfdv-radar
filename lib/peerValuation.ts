// Peer valuation: what a tokenless protocol's token would be worth, anchored on the market
// caps of tokenized peers in the same category. Financial assumption: mcap/TVL and
// mcap/annualized-fees multiples are comparable within a category, and the median peer — not
// the mean — is the honest anchor. Clamp/fallback bounds: multiples winsorize at P5/P95,
// sparse categories (<5 peers) fall back to their parent group, then to the global DeFi
// median; the combined modifier K clamps to [0.70, 1.45].
import type { Benchmark, Benchmarks, Quartiles, Snapshot, SnapshotProtocol } from './types.ts';

/** A tokenized peer needs at least this many siblings before its category stands alone. */
export const MIN_PEERS_PER_CATEGORY = 5;

/** Parent groups for sparse categories: sub-sectors that share one valuation regime. */
export const CATEGORY_GROUPS: Record<string, string> = {
  Dexs: 'Trading',
  Derivatives: 'Trading',
  Options: 'Trading',
  'Options Vault': 'Trading',
  'Prediction Market': 'Trading',
  'Basis Trading': 'Trading',
  Synthetics: 'Trading',
  'Interest Rate Derivatives': 'Trading',
  Lending: 'Lending & Credit',
  CDP: 'Lending & Credit',
  'CDP Manager': 'Lending & Credit',
  'Uncollateralized Lending': 'Lending & Credit',
  'Collateral Markets': 'Lending & Credit',
  'Collateral Management': 'Lending & Credit',
  'Leveraged Farming': 'Lending & Credit',
  Yield: 'Yield & Vaults',
  'Yield Aggregator': 'Yield & Vaults',
  'Risk Curators': 'Yield & Vaults',
  'Onchain Capital Allocator': 'Yield & Vaults',
  'Liquidity Manager': 'Yield & Vaults',
  Farm: 'Yield & Vaults',
  'Liquid Staking': 'Staking',
  'Liquid Restaking': 'Staking',
  Restaking: 'Staking',
  'Staking Pool': 'Staking',
  'Restaked BTC': 'Staking',
  RWA: 'RWA & Stable',
  'Algo-Stables': 'RWA & Stable',
  'Stablecoin Issuer': 'RWA & Stable',
  'Stablecoin Wrapper': 'RWA & Stable',
  'Dual-Token Stablecoin': 'RWA & Stable',
  'Reserve Currency': 'RWA & Stable',
  'Anchor BTC': 'RWA & Stable',
  'Decentralized BTC': 'RWA & Stable',
  'Crypto Card Issuer': 'RWA & Stable',
};

/** The parent group of a category, or 'Infra & Other' for everything else. */
export function parentGroupOf(category: string | null): string {
  if (category === null) return 'Infra & Other';
  return CATEGORY_GROUPS[category] ?? 'Infra & Other';
}

/** Chains that count as tier-1 for the multi-chain dominance bonus. */
export const TIER_1_CHAINS = new Set([
  'Ethereum',
  'Solana',
  'Base',
  'Arbitrum',
  'Binance',
  'Avalanche',
  'Polygon',
  'Optimism',
  'Sui',
  'Aptos',
]);

/** Linear-interpolation quantile of a sorted ascending array (the numpy 'linear' method). */
export function quantileOfSorted(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0]!;
  const pos = q * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

/**
 * Winsorize a set of multiples at P5/P95, then take Q25/Q50/Q75: one outlier protocol can
 * never drag a whole category's anchor. Returns zeros when the set is empty.
 */
export function calculateWinsorizedQuantiles(values: number[]): Quartiles {
  if (values.length === 0) return { q25: 0, q50: 0, q75: 0, n: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const p5 = quantileOfSorted(sorted, 0.05);
  const p95 = quantileOfSorted(sorted, 0.95);
  const clipped = sorted.map((v) => Math.min(p95, Math.max(p5, v)));
  return {
    q25: quantileOfSorted(clipped, 0.25),
    q50: quantileOfSorted(clipped, 0.5),
    q75: quantileOfSorted(clipped, 0.75),
    n: values.length,
  };
}

/** Median of a numeric array, 0 when empty. */
export function medianOf(values: number[]): number {
  if (values.length === 0) return 0;
  return quantileOfSorted([...values].sort((a, b) => a - b), 0.5);
}

interface PeerLists {
  tvlMultiples: number[];
  feeMultiples: number[];
}

/** Collect one category's tokenized peers: mcap/TVL for every peer, mcap/fees where fees exist. */
function collectPeerLists(
  protocols: SnapshotProtocol[],
  fees30d: Map<string, number>,
  category: string | null,
  group: string | null,
): PeerLists {
  const tvlMultiples: number[] = [];
  const feeMultiples: number[] = [];
  for (const p of protocols) {
    if (p.mcap_usd === null || p.mcap_usd <= 0 || p.tvl_usd < 5_000_000) continue;
    const inCategory = category !== null && p.category === category;
    const inGroup = group !== null && parentGroupOf(p.category) === group;
    const globalScope = category === null && group === null;
    if (!inCategory && !inGroup && !globalScope) continue;
    tvlMultiples.push(p.mcap_usd / p.tvl_usd);
    const fees = fees30d.get(p.slug);
    if (fees !== undefined && fees > 0) feeMultiples.push(p.mcap_usd / (fees * 12));
  }
  return { tvlMultiples, feeMultiples };
}

function benchmarkFromLists(lists: PeerLists, source: Benchmark['source'], sourceName: string): Benchmark {
  const tvl = calculateWinsorizedQuantiles(lists.tvlMultiples);
  const fees = lists.feeMultiples.length > 0 ? calculateWinsorizedQuantiles(lists.feeMultiples) : null;
  return { tvl, fees, source, sourceName };
}

/**
 * Build every benchmark from the snapshot itself: per category, per parent group, and global.
 * A benchmark is only used when its TVL peer count reaches MIN_PEERS_PER_CATEGORY; the
 * resolver below walks category -> group -> global.
 */
export function buildPeerBenchmarks(snapshot: Snapshot, fees30d: Map<string, number>): Benchmarks {
  const byCategory = new Map<string, Benchmark>();
  const byGroup = new Map<string, Benchmark>();
  const categories = new Set(snapshot.protocols.map((p) => p.category).filter((c): c is string => c !== null));
  for (const category of categories) {
    byCategory.set(category, benchmarkFromLists(collectPeerLists(snapshot.protocols, fees30d, category, null), 'category', category));
  }
  const groups = new Set([...categories].map((c) => parentGroupOf(c)));
  groups.add('Infra & Other');
  for (const group of groups) {
    byGroup.set(group, benchmarkFromLists(collectPeerLists(snapshot.protocols, fees30d, null, group), 'group', group));
  }
  const global = benchmarkFromLists(collectPeerLists(snapshot.protocols, fees30d, null, null), 'global', 'Global DeFi');
  return { byCategory, byGroup, global };
}

/**
 * Resolve the benchmark for a category: the category's own when it has enough tokenized
 * peers, else its parent group, else the global DeFi median. Fees quartiles fall back
 * independently: a category with too few fee-paying peers inherits its group's fees anchor.
 */
export function resolveBenchmark(category: string | null, benchmarks: Benchmarks): Benchmark {
  const group = parentGroupOf(category);
  const cat = category !== null ? benchmarks.byCategory.get(category) : undefined;
  const grp = benchmarks.byGroup.get(group);
  const useTvl = cat !== undefined && cat.tvl.n >= MIN_PEERS_PER_CATEGORY ? cat : grp !== undefined && grp.tvl.n >= MIN_PEERS_PER_CATEGORY ? grp : benchmarks.global;
  const feesSource =
    cat !== undefined && cat.fees !== null && cat.fees.n >= MIN_PEERS_PER_CATEGORY
      ? cat
      : grp !== undefined && grp.fees !== null && grp.fees.n >= MIN_PEERS_PER_CATEGORY
        ? grp
        : benchmarks.global;
  const source: Benchmark['source'] = useTvl === cat ? 'category' : useTvl === grp ? 'group' : 'global';
  return {
    tvl: useTvl.tvl,
    fees: feesSource.fees,
    source,
    sourceName: source === 'category' ? (category ?? 'Global DeFi') : source === 'group' ? group : 'Global DeFi',
  };
}

export interface LaunchEstimate {
  bear: number;
  base: number;
  bull: number;
  kFactor: number;
  kMomentum: number;
  kDominance: number;
  kScale: number;
  alphaFees: number;
  confidence: 'High' | 'Medium' | 'Low';
  feesWidened: boolean;
}

/**
 * Estimate a launch FDV per scenario from the dual anchor: TVL x the peer mcap/TVL quartile
 * and annualized fees x the peer mcap/fees quartile, combined by weighted geometric mean
 * (alpha 0.55 fees / 0.45 TVL). No fees on record means TVL only, a Bear-Bull range widened
 * by +-15%, and Medium confidence (Low when the listing date is missing too).
 */
export function estimateLaunchValue(
  p: SnapshotProtocol,
  benchmark: Benchmark,
  fees30d: number | null,
  categoryTvlTotal: number,
  categoryMedianTvl: number,
): LaunchEstimate {
  const change = p.change_7d ?? 0;
  const kMomentum = 1 + 0.15 * Math.tanh(change / 100);
  const share = categoryTvlTotal > 0 ? p.tvl_usd / categoryTvlTotal : 0;
  const tier1 = p.chains.filter((c) => TIER_1_CHAINS.has(c)).length;
  const kDominance = Math.min(1.2, 1 + 0.1 * Math.min(1, share / 0.5) + (tier1 > 2 ? 0.05 : 0));
  const kScale = Math.min(1.15, Math.max(0.85, Math.pow(categoryMedianTvl / Math.max(1, p.tvl_usd), 0.08)));
  const kFactor = Math.min(1.45, Math.max(0.7, kMomentum * kDominance * kScale));
  const annualizedFees = fees30d !== null && fees30d > 0 ? fees30d * 12 : null;
  const alphaFees = annualizedFees !== null && benchmark.fees !== null ? 0.55 : 0;
  const scenario = (which: 'bear' | 'base' | 'bull'): number => {
    const tvlQ = which === 'bear' ? benchmark.tvl.q25 : which === 'base' ? benchmark.tvl.q50 : benchmark.tvl.q75;
    const tvlAnchor = p.tvl_usd * tvlQ;
    if (annualizedFees === null || benchmark.fees === null) return tvlAnchor;
    const feeQ = which === 'bear' ? benchmark.fees.q25 : which === 'base' ? benchmark.fees.q50 : benchmark.fees.q75;
    const feeAnchor = annualizedFees * feeQ;
    return Math.pow(feeAnchor, alphaFees) * Math.pow(tvlAnchor, 1 - alphaFees);
  };
  const bear = Math.max(1, Math.round(scenario('bear') * kFactor * (alphaFees === 0 ? 0.85 : 1)));
  const base = Math.max(1, Math.round(scenario('base') * kFactor));
  const bull = Math.max(1, Math.round(scenario('bull') * kFactor * (alphaFees === 0 ? 1.15 : 1)));
  const confidence: 'High' | 'Medium' | 'Low' =
    annualizedFees !== null ? 'High' : p.listed_at === null ? 'Low' : 'Medium';
  return { bear, base, bull, kFactor, kMomentum, kDominance, kScale, alphaFees, confidence, feesWidened: alphaFees === 0 };
}
