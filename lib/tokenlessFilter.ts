// Tokenless filter: five gates that decide whether a protocol records no token and is a
// genuine launch candidate. Financial assumption: DefiLlama's record is not proof, so a pass
// means "records no token", never "has no token"; the watchlist is always kept and flagged
// instead of dropped when a gate would remove it. Gate 3 excludes any protocol with a
// parentProtocol record: the parent entity is not carried in the snapshot, so its token
// status cannot be resolved from the data, and a sub-product is never its own launch —
// this is also exactly the house watchlist's rule. Clamp/fallback bounds: a protocol missing
// from the prep index skips the parent check (snapshot-only verdict); every gate failure
// names its gate and reason so the funnel audit can count it.
//
// PREP / RUNTIME SPLIT: this filter runs at PREP time only, in scripts/build-snapshot.ts,
// over the full DefiLlama /protocols file. It writes the gated universe to
// data/snapshot/protocols_tokenless.json and the funnel to snapshot_meta.json. At runtime
// main.ts takes that universe as given and only re-checks what the sealed snapshot can
// prove per row (slug exists, TVL matches, no token record — gates 1, 2 and 4 from snapshot
// figures; see resolveUniverse in lib/compositeRanker.ts). Gates 3 (parent inheritance)
// and 5 (curated exclusions) cannot run at runtime — the parent records and the full
// protocol list live only in the prep files — so they are prep-time gates, audited by
// scripts/verify-snapshot.ts against snapshot_meta.json. The generated per-file indexes
// this used to ship were removed: fees ride on each universe row, peer fees ride in
// peer_benchmarks.json, and the parent index is not shipped at all.
import type { Enrichment, PrepProtocol, SnapshotProtocol } from './types.ts';

/** Categories that are not DeFi app protocols: exchanges, bridges, staking products, chains. */
export const EXCLUDED_CATEGORIES = new Set([
  'CEX',
  'Bridge',
  'Canonical Bridge',
  'Liquid Staking',
  'Liquid Restaking',
  'Restaked BTC',
  'Chain',
]);

/** DefiLlama's version-marker rule: a name ending in a release is a pool of another protocol. */
export const VERSIONED_NAME = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

/** A whole word wrapped, staked or staking anywhere in the name. */
export const WRAPPED_OR_STAKED_NAME = /\b(wrapped|staked|staking)\b/i;

/** Exchange names a protocol name must not begin with (the house watchlist rule). */
export const EXCHANGE_PREFIXES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];

/** Minimum TVL for a board row, in whole US dollars (the sealed snapshot's own floor). */
export const MIN_TVL_USD = 5_000_000;

/** Which gate failed, or null when the protocol passes all five. */
export interface GateResult {
  pass: boolean;
  gate: number | null;
  reason: string | null;
}

/** Whether the snapshot record carries no token at all: no mcap, no CoinGecko id, no symbol. */
export function recordsNoToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** Whether a prep record carries a token: a CoinGecko id, a real symbol, or a market cap. */
export function prepRecordsToken(p: PrepProtocol): boolean {
  if (p.gecko_id !== null && p.gecko_id !== undefined && p.gecko_id !== '') return true;
  if (p.symbol !== null && p.symbol !== undefined && p.symbol !== '' && p.symbol !== '-') return true;
  if (typeof p.mcap === 'number' && Number.isFinite(p.mcap) && p.mcap > 0) return true;
  return false;
}

/**
 * Resolve a protocol's parent from the prep index. DefiLlama names a parent in two shapes:
 * an object (older format, token fields inline) or the string "parent#<slug>" (current
 * format). The parent entity itself is NOT carried in /protocols or the snapshot — only 12
 * of 1022 parent slugs resolve to a record — so a string parent's token status is
 * unresolvable from the data. The gate therefore excludes any protocol with a parent
 * record at all: a sub-product is never its own token launch (a GMX deployment is GMX's
 * token, not a new one), which is also exactly the house watchlist's rule.
 */
export function resolveParentTokenStatus(
  slug: string,
  prepBySlug: Map<string, PrepProtocol>,
): { name: string; gecko_id: string | null; symbol: string | null; tokenized: boolean | null } | null {
  const own = prepBySlug.get(slug);
  if (own === undefined) return null;
  if (own.parent !== null) {
    const parent = own.parent;
    const tokenized =
      (parent.gecko_id !== null && parent.gecko_id !== '') ||
      (parent.symbol !== null && parent.symbol !== '' && parent.symbol !== '-') ||
      (parent.mcap !== null && parent.mcap > 0);
    return { name: parent.name, gecko_id: parent.gecko_id, symbol: parent.symbol, tokenized };
  }
  if (own.parentSlug !== null) {
    const resolved = prepBySlug.get(own.parentSlug);
    if (resolved !== undefined) {
      return {
        name: own.parentSlug,
        gecko_id: resolved.gecko_id,
        symbol: resolved.symbol,
        tokenized: prepRecordsToken(resolved),
      };
    }
    return { name: own.parentSlug, gecko_id: null, symbol: null, tokenized: null };
  }
  return null;
}

/** Run the five gates over one protocol, in order; the first failure stops the check. */
export function applyTokenlessGates(
  p: SnapshotProtocol,
  enrichment: Enrichment,
): GateResult {
  if (p.category === null || EXCLUDED_CATEGORIES.has(p.category)) {
    return { pass: false, gate: 1, reason: `category ${p.category ?? 'null'} is not a DeFi app protocol` };
  }
  if (!recordsNoToken(p)) {
    return { pass: false, gate: 2, reason: 'snapshot records a token (mcap, gecko_id or symbol present)' };
  }
  const parent = resolveParentTokenStatus(p.slug, enrichment.prepBySlug);
  if (parent !== null) {
    const status =
      parent.tokenized === true ? 'already has a token' : parent.tokenized === false ? 'records no token yet' : 'token status not carried in the snapshot';
    return { pass: false, gate: 3, reason: `sub-product of parent protocol ${parent.name} (${status}); a sub-product is never its own launch` };
  }
  if (VERSIONED_NAME.test(p.name) || WRAPPED_OR_STAKED_NAME.test(p.name)) {
    return { pass: false, gate: 3, reason: `name ${JSON.stringify(p.name)} is a versioned, wrapped or staked product` };
  }
  if (EXCHANGE_PREFIXES.some((prefix) => p.name.startsWith(prefix))) {
    return { pass: false, gate: 3, reason: `name begins with exchange name ${p.name.split(' ')[0]}` };
  }
  if (p.tvl_usd < MIN_TVL_USD) {
    return { pass: false, gate: 4, reason: `TVL $${p.tvl_usd} is below the $${MIN_TVL_USD} floor` };
  }
  if (enrichment.flags.has(p.slug)) {
    return { pass: false, gate: 5, reason: 'curated exclusion: verified token exists or not a launch candidate' };
  }
  return { pass: true, gate: null, reason: null };
}

/** The funnel audit: how many protocols fall at each gate, for snapshot_meta.json and the UI. */
export interface FunnelAudit {
  scanned: number;
  pretoken: number;
  gate1_category: number;
  gate2_token: number;
  gate3_parent_or_name: number;
  gate4_tvl: number;
  gate5_curated: number;
  gate_pass: number;
}

export function auditTokenlessFunnel(protocols: SnapshotProtocol[], enrichment: Enrichment): FunnelAudit {
  const audit: FunnelAudit = {
    scanned: protocols.length,
    pretoken: 0,
    gate1_category: 0,
    gate2_token: 0,
    gate3_parent_or_name: 0,
    gate4_tvl: 0,
    gate5_curated: 0,
    gate_pass: 0,
  };
  for (const p of protocols) {
    if (recordsNoToken(p)) audit.pretoken++;
    const r = applyTokenlessGates(p, enrichment);
    if (r.pass) {
      audit.gate_pass++;
    } else if (r.gate === 1) {
      audit.gate1_category++;
    } else if (r.gate === 2) {
      audit.gate2_token++;
    } else if (r.gate === 3) {
      audit.gate3_parent_or_name++;
    } else if (r.gate === 4) {
      audit.gate4_tvl++;
    } else if (r.gate === 5) {
      audit.gate5_curated++;
    }
  }
  return audit;
}
