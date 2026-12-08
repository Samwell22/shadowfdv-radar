import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computeTgeReadiness, maturityCurve } from '../../lib/tgeReadiness.ts';
import type { SnapshotProtocol } from '../../lib/types.ts';

function protocol(overrides: Partial<SnapshotProtocol> = {}): SnapshotProtocol {
  return {
    slug: 'test-protocol',
    name: 'Test Protocol',
    category: 'Lending',
    chains: ['Ethereum', 'Base', 'Arbitrum'],
    tvl_usd: 60_000_000,
    change_7d: 5,
    mcap_usd: null,
    listed_at: '2025-05-14',
    gecko_id: null,
    symbol: null,
    ...overrides,
  };
}

const FULL_PCT = { change7d: 0.8, annualizedFees: 0.9, feesTvl: 0.7, tvl: 0.6 };

describe('maturityCurve', () => {
  it('peaks at 18 months', () => {
    assert.ok(Math.abs(maturityCurve(18) - 1) < 0.001);
    assert.ok(maturityCurve(6) < maturityCurve(18));
    assert.ok(maturityCurve(48) < maturityCurve(18));
    assert.ok(maturityCurve(1) < 0.5);
  });
});

describe('computeTgeReadiness', () => {
  it('scores a complete record near the top of the range', () => {
    const r = computeTgeReadiness(protocol(), 18, FULL_PCT, 1_000_000);
    assert.ok(r.score > 50 && r.score <= 100);
    assert.equal(r.coverage, 1);
    assert.equal(r.signalsPresent, 3);
    assert.ok(r.age !== null && Math.abs(r.age - 1) < 0.001);
  });

  it('renormalizes when the listing date is missing', () => {
    const full = computeTgeReadiness(protocol(), 18, FULL_PCT, 1_000_000);
    const noAge = computeTgeReadiness(protocol({ listed_at: null }), null, FULL_PCT, 1_000_000);
    assert.equal(noAge.age, null);
    assert.equal(noAge.coverage, 0.95);
    assert.ok(noAge.score > 0 && noAge.score <= 100);
    assert.ok(Math.abs(noAge.score - full.score) < 30);
  });

  it('drops coverage to 0.88 when only one signal is present', () => {
    const r = computeTgeReadiness(protocol({ listed_at: null, change_7d: null }), null, FULL_PCT, null);
    assert.equal(r.coverage, 0.88);
    assert.equal(r.signalsPresent, 0);
    assert.ok(r.score >= 0 && r.score <= 100);
  });

  it('uses the TVL fallback for revenue when no fees exist', () => {
    const withFees = computeTgeReadiness(protocol(), 18, FULL_PCT, 1_000_000);
    const noFees = computeTgeReadiness(protocol(), 18, FULL_PCT, null);
    assert.notEqual(withFees.revenue, noFees.revenue);
    assert.ok(Math.abs(noFees.revenue - (0.5 * 0.6 + 0.5 * 0.8)) < 0.001);
  });

  it('never leaves 0..100', () => {
    const r = computeTgeReadiness(protocol({ change_7d: -90 }), 1, { change7d: 0, annualizedFees: 0, feesTvl: 0, tvl: 0 }, null);
    assert.ok(r.score >= 0 && r.score <= 100);
  });
});
