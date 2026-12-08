// TGE readiness: how close a protocol looks to issuing a token, 0-100, from age, traction
// and revenue — never from a VC signal, because DefiLlama's raises endpoint is paywalled
// (HTTP 402 since Dec 2026) and the model must not pretend to have data it cannot fetch.
// Financial assumption: launch pressure peaks around 18 months of operation (log-normal
// maturity curve) and grows with multi-chain traction and real fees. Clamp/fallback bounds:
// weights renormalize over the signals actually present, and a coverage modifier C of 1.00 /
// 0.95 / 0.88 discounts rows missing the listing date, the 7d change, or the fees record.
import type { SnapshotProtocol } from './types.ts';

/** Base weights before renormalization: age 0.35, velocity 0.30, revenue 0.35. */
export const TGE_WEIGHTS = { age: 0.35, velocity: 0.3, revenue: 0.35 };

export interface TgeReadiness {
  score: number;
  age: number | null;
  velocity: number | null;
  revenue: number;
  coverage: number;
  signalsPresent: number;
}

/**
 * The log-normal maturity curve: 1.0 at 18 months of operation, fading toward younger and
 * older protocols. Age is months since DefiLlama first tracked the protocol.
 */
export function maturityCurve(ageMonths: number): number {
  const z = (Math.log(Math.max(1, ageMonths)) - Math.log(18)) / 0.75;
  return Math.exp(-(z * z) / 2);
}

/** Velocity from 7d TVL momentum (percentile) and chain spread, each half of the signal. */
export function velocitySignal(pctChange7d: number, nChains: number): number {
  const chainPart = Math.min(1, Math.log(1 + nChains) / Math.log(7));
  return 0.6 * pctChange7d + 0.4 * chainPart;
}

/**
 * Compute TGE readiness. Percentile inputs (pctChange7d, pctAnnualizedFees, pctFeesTvl,
 * pctTvl) are the protocol's rank among the board universe, 0..1. Revenue uses the fees
 * formula when a fees record exists, else the TVL-and-momentum fallback. Missing age or
 * velocity signals drop out and the remaining weights renormalize to sum 1.
 */
export function computeTgeReadiness(
  p: SnapshotProtocol,
  ageMonths: number | null,
  pct: { change7d: number; annualizedFees: number; feesTvl: number; tvl: number },
  fees30d: number | null,
): TgeReadiness {
  const age = ageMonths !== null ? maturityCurve(ageMonths) : null;
  const velocity = p.change_7d !== null ? velocitySignal(pct.change7d, p.chains.length) : null;
  const revenue =
    fees30d !== null && fees30d > 0
      ? 0.5 * pct.annualizedFees + 0.5 * pct.feesTvl
      : 0.5 * pct.tvl + 0.5 * pct.change7d;
  const available: Array<{ w: number; v: number }> = [];
  if (age !== null) available.push({ w: TGE_WEIGHTS.age, v: age });
  if (velocity !== null) available.push({ w: TGE_WEIGHTS.velocity, v: velocity });
  available.push({ w: TGE_WEIGHTS.revenue, v: revenue });
  const wSum = available.reduce((n, s) => n + s.w, 0);
  const weighted = available.reduce((n, s) => n + (s.w / wSum) * s.v, 0);
  const signalsPresent = (p.listed_at !== null ? 1 : 0) + (p.change_7d !== null ? 1 : 0) + (fees30d !== null && fees30d > 0 ? 1 : 0);
  const coverage = signalsPresent >= 3 ? 1.0 : signalsPresent === 2 ? 0.95 : 0.88;
  return {
    score: Math.round(100 * weighted * coverage * 100) / 100,
    age,
    velocity,
    revenue: Math.round(revenue * 10000) / 10000,
    coverage,
    signalsPresent,
  };
}
