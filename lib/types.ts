// ShadowFDV shared types: the sealed snapshot, the prep enrichment, the scored board row.
// Financial assumption: every money field is whole US dollars; every multiple is mcap/TVL
// (market cap, never FDV — DefiLlama publishes mcap, and calling it FDV would overstate value).
// Clamp/fallback bounds: implied values are whole dollars >= 1; scores are 0..100; a missing
// enrichment file degrades a row to snapshot-only inputs, never to a crash.
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** One DefiLlama /protocols record, trimmed to what the filter needs. */
export interface PrepProtocol {
  slug: string;
  gecko_id: string | null;
  symbol: string | null;
  mcap: number | null;
  /** The parent protocol when DefiLlama names one as an object (older format). */
  parent: { name: string; gecko_id: string | null; symbol: string | null; mcap: number | null } | null;
  /** The parent's slug when DefiLlama names one as "parent#<slug>" (current format). */
  parentSlug: string | null;
}

/** A curated credibility flag for a watchlist slug the gates would otherwise pass. */
export interface FlagInfo {
  factor: number;
  kind: 'token-exists' | 'not-a-launch-candidate';
  reason: string;
  source: string;
}

/** One top yield pool for a protocol, trimmed from DefiLlama yields. */
export interface TopPool {
  symbol: string;
  chain: string;
  apy: number;
  tvlUsd: number;
}

/** Everything main.ts merges from data/snapshot/ and data/curated/, keyed by slug.
 * The ranked universe comes from data/snapshot/protocols_tokenless.json — the prep-time
 * gated list (watchlist + early rows that passed all five gates) — not from re-running
 * the gates at runtime. prepBySlug is prep-time only (build-snapshot.ts builds it from
 * the full DefiLlama /protocols file); the runtime leaves it empty because gates 3
 * (parent inheritance) and 5 (curated exclusions) already ran at prep time. */
export interface Enrichment {
  fees30d: Map<string, number>;
  pools: Map<string, TopPool[]>;
  flags: Map<string, FlagInfo>;
  prepBySlug: Map<string, PrepProtocol>;
  /** The prep-gated universe, in protocols_tokenless.json file order. */
  universe: UniverseRow[];
  /** 30d fees for tokenized peers (used only for peer mcap/fees multiples). */
  peerFees30d: Map<string, number>;
}

/** One row of the prep-gated universe (data/snapshot/protocols_tokenless.json). */
export interface UniverseRow {
  slug: string;
  tvl_usd: number;
  fees30d: number | null;
}

/** The funnel audit as recorded in snapshot_meta.json at prep time. */
export interface FunnelSummary {
  scanned: number;
  pretoken: number;
  gate_pass: number;
  watchlist: number;
  board: number;
}

/** Winsorized peer quartiles for one multiple, plus how the benchmark was resolved. */
export interface Quartiles {
  q25: number;
  q50: number;
  q75: number;
  n: number;
}

export interface Benchmark {
  tvl: Quartiles;
  fees: Quartiles | null;
  source: 'category' | 'group' | 'global';
  sourceName: string;
}

/** All peer benchmarks: per category, per parent group, and the global DeFi fallback. */
export interface Benchmarks {
  byCategory: Map<string, Benchmark>;
  byGroup: Map<string, Benchmark>;
  global: Benchmark;
}

/** A tokenized peer shown as a comparator in the detail view. */
export interface PeerComparator {
  slug: string;
  name: string;
  mcap_usd: number;
  tvl_usd: number;
  mult_tvl: number;
  mult_fees: number | null;
}

/** One scored board row: the model's full claim, serialized to board.json and data.js. */
export interface ScoredRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  age_months: number | null;
  implied_value_usd: number;
  implied_unadjusted_usd: number;
  flag: FlagInfo | null;
  scenarios: { bear: number; base: number; bull: number };
  k_factor: number;
  k_parts: { momentum: number; dominance: number; scale: number };
  multiples: { tvl: Quartiles; fees: Quartiles | null; source: string };
  fees30d: number | null;
  annualized_fees: number | null;
  confidence: 'High' | 'Medium' | 'Low';
  tge_readiness: number;
  tge_components: { age: number | null; velocity: number | null; revenue: number };
  tge_coverage: number;
  radar_score: number;
  pct_fdv: number;
  pct_revenue: number;
  saturation_score: number;
  est_value_per_1k: number;
  peers: PeerComparator[];
  top_pools: TopPool[];
  farm_steps: string[];
}

/** Everything the dashboard renders, written by main.ts as window.RADAR in data.js. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  watchlist_size: number;
  board_size: number;
  funnel: { scanned: number; pretoken: number; gate_pass: number; watchlist: number; board: number };
  raises_note: string;
  top_pick_slug: string;
  presets: Record<string, { fdv: number; revenue: number; tge: number; saturation: number }>;
  categories: string[];
  chains: string[];
  rows: ScoredRow[];
}
