import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPeerBenchmarks,
  calculateWinsorizedQuantiles,
  estimateLaunchValue,
  resolveBenchmark,
} from '../../lib/peerValuation.ts';
import type { Snapshot, SnapshotProtocol } from '../../lib/types.ts';

function protocol(overrides: Partial<SnapshotProtocol> & { slug: string }): SnapshotProtocol {
  return {
    name: overrides.slug,
    category: 'Lending',
    chains: ['Ethereum'],
    tvl_usd: 100_000_000,
    change_7d: 0,
    mcap_usd: null,
    listed_at: null,
    gecko_id: null,
    symbol: null,
    ...overrides,
  };
}

describe('calculateWinsorizedQuantiles', () => {
  it('returns the quartiles of a clean set', () => {
    const q = calculateWinsorizedQuantiles([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.equal(q.n, 9);
    assert.ok(q.q25 < q.q50 && q.q50 < q.q75);
    assert.ok(Math.abs(q.q50 - 5) < 0.001);
  });
  it('clips one extreme outlier so it cannot drag the anchor', () => {
    const clean = calculateWinsorizedQuantiles([0.1, 0.12, 0.11, 0.13, 0.1]);
    const dirty = calculateWinsorizedQuantiles([0.1, 0.12, 0.11, 0.13, 100]);
    assert.ok(Math.abs(dirty.q50 - clean.q50) < 0.05);
    assert.ok(dirty.q75 < 1);
  });
  it('returns zeros for an empty set', () => {
    const q = calculateWinsorizedQuantiles([]);
    assert.deepEqual(q, { q25: 0, q50: 0, q75: 0, n: 0 });
  });
});

describe('buildPeerBenchmarks and resolveBenchmark', () => {
  function snapshotWithPeers(): Snapshot {
    const protocols: SnapshotProtocol[] = [];
    for (let i = 0; i < 8; i++) {
      protocols.push(
        protocol({ slug: `peer-${i}`, category: 'Lending', tvl_usd: 100_000_000, mcap_usd: 20_000_000 + i * 1_000_000, gecko_id: `peer-${i}`, symbol: `P${i}` }),
      );
    }
    protocols.push(protocol({ slug: 'target', category: 'Lending', tvl_usd: 50_000_000 }));
    protocols.push(protocol({ slug: 'lonely', category: 'Synthetics', tvl_usd: 50_000_000 }));
    return { as_of: '2026-11-14', source: 'test', floor_usd: 50_000_000, protocols, watchlist: ['target'] };
  }

  it('uses the category benchmark when it has enough peers', () => {
    const snap = snapshotWithPeers();
    const benchmarks = buildPeerBenchmarks(snap, new Map());
    const b = resolveBenchmark('Lending', benchmarks);
    assert.equal(b.source, 'category');
    assert.ok(b.tvl.q50 > 0.15 && b.tvl.q50 < 0.3);
    assert.equal(b.fees, null);
  });

  it('falls back to the parent group, then to global, for a sparse category', () => {
    const snap = snapshotWithPeers();
    const benchmarks = buildPeerBenchmarks(snap, new Map());
    const b = resolveBenchmark('Synthetics', benchmarks);
    assert.notEqual(b.source, 'category');
    assert.ok(b.tvl.q50 > 0);
  });

  it('falls back to global for a null category', () => {
    const snap = snapshotWithPeers();
    const benchmarks = buildPeerBenchmarks(snap, new Map());
    const b = resolveBenchmark(null, benchmarks);
    assert.equal(b.source, 'global');
  });
});

describe('estimateLaunchValue', () => {
  it('anchors on TVL alone when no fees exist, and widens the range', () => {
    const snap: Snapshot = {
      as_of: '2026-11-14',
      source: 'test',
      floor_usd: 50_000_000,
      protocols: [protocol({ slug: 'target', tvl_usd: 100_000_000, change_7d: 0 })],
      watchlist: [],
    };
    const benchmarks = buildPeerBenchmarks(
      {
        ...snap,
        protocols: [
          ...snap.protocols,
          protocol({ slug: 'peer', tvl_usd: 100_000_000, mcap_usd: 20_000_000, gecko_id: 'peer', symbol: 'P' }),
        ],
      },
      new Map(),
    );
    const benchmark = resolveBenchmark('Lending', benchmarks);
    const est = estimateLaunchValue(protocol({ slug: 'target', tvl_usd: 100_000_000, listed_at: '2025-01-01', change_7d: 0 }), benchmark, null, 100_000_000, 100_000_000);
    assert.equal(est.alphaFees, 0);
    assert.equal(est.feesWidened, true);
    assert.equal(est.confidence, 'Medium');
    assert.ok(est.bear < est.base && est.base < est.bull);
    assert.ok(est.kFactor >= 0.7 && est.kFactor <= 1.45);
  });

  it('uses the fees anchor when fees exist and reports High confidence', () => {
    const benchmarks = buildPeerBenchmarks(
      {
        as_of: '2026-11-14',
        source: 'test',
        floor_usd: 50_000_000,
        protocols: [protocol({ slug: 'peer', tvl_usd: 100_000_000, mcap_usd: 20_000_000, gecko_id: 'peer', symbol: 'P' })],
        watchlist: [],
      },
      new Map([['peer', 1_000_000]]),
    );
    const benchmark = resolveBenchmark('Lending', benchmarks);
    const est = estimateLaunchValue(
      protocol({ slug: 'target', tvl_usd: 100_000_000 }),
      benchmark,
      2_000_000,
      100_000_000,
      100_000_000,
    );
    assert.equal(est.alphaFees, 0.55);
    assert.equal(est.confidence, 'High');
    assert.ok(est.base > 0);
  });

  it('reports Low confidence when fees and the listing date are both missing', () => {
    const benchmarks = buildPeerBenchmarks(
      {
        as_of: '2026-11-14',
        source: 'test',
        floor_usd: 50_000_000,
        protocols: [protocol({ slug: 'peer', tvl_usd: 100_000_000, mcap_usd: 20_000_000, gecko_id: 'peer', symbol: 'P' })],
        watchlist: [],
      },
      new Map(),
    );
    const benchmark = resolveBenchmark('Lending', benchmarks);
    const est = estimateLaunchValue(protocol({ slug: 'target', tvl_usd: 100_000_000 }), benchmark, null, 100_000_000, 100_000_000);
    assert.equal(est.confidence, 'Low');
  });

  it('clamps the combined modifier K to [0.70, 1.45] under extreme momentum', () => {
    const benchmarks = buildPeerBenchmarks(
      {
        as_of: '2026-11-14',
        source: 'test',
        floor_usd: 50_000_000,
        protocols: [protocol({ slug: 'peer', tvl_usd: 100_000_000, mcap_usd: 20_000_000, gecko_id: 'peer', symbol: 'P' })],
        watchlist: [],
      },
      new Map(),
    );
    const benchmark = resolveBenchmark('Lending', benchmarks);
    const est = estimateLaunchValue(
      protocol({ slug: 'target', tvl_usd: 100_000_000, change_7d: 500 }),
      benchmark,
      null,
      100_000_000,
      100_000_000,
    );
    assert.ok(est.kFactor <= 1.45);
    assert.ok(est.kMomentum <= 1.15);
  });
});
