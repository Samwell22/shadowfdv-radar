import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { applyTokenlessGates, recordsNoToken, resolveParentTokenStatus } from '../../lib/tokenlessFilter.ts';
import type { Enrichment, SnapshotProtocol } from '../../lib/types.ts';

function enrichment(overrides: Partial<Enrichment> = {}): Enrichment {
  return {
    fees30d: new Map(),
    pools: new Map(),
    flags: new Map(),
    prepBySlug: new Map(),
    tokenless: new Set(),
    peerFees30d: new Map(),
    ...overrides,
  };
}

function protocol(overrides: Partial<SnapshotProtocol> = {}): SnapshotProtocol {
  return {
    slug: 'test-protocol',
    name: 'Test Protocol',
    category: 'Lending',
    chains: ['Ethereum'],
    tvl_usd: 60_000_000,
    change_7d: 5,
    mcap_usd: null,
    listed_at: '2025-01-01',
    gecko_id: null,
    symbol: null,
    ...overrides,
  };
}

describe('recordsNoToken', () => {
  it('passes when mcap, gecko_id and symbol are all null', () => {
    assert.equal(recordsNoToken(protocol()), true);
  });
  it('fails when any token field is present', () => {
    assert.equal(recordsNoToken(protocol({ mcap_usd: 1000 })), false);
    assert.equal(recordsNoToken(protocol({ gecko_id: 'test' })), false);
    assert.equal(recordsNoToken(protocol({ symbol: 'TEST' })), false);
  });
});

describe('applyTokenlessGates', () => {
  it('passes a clean pre-token protocol', () => {
    const r = applyTokenlessGates(protocol(), enrichment());
    assert.equal(r.pass, true);
    assert.equal(r.gate, null);
  });
  it('gate 1 rejects CEX, Bridge and Chain categories', () => {
    for (const category of ['CEX', 'Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'Chain']) {
      const r = applyTokenlessGates(protocol({ category }), enrichment());
      assert.equal(r.pass, false);
      assert.equal(r.gate, 1);
    }
  });
  it('gate 1 rejects a null category', () => {
    const r = applyTokenlessGates(protocol({ category: null }), enrichment());
    assert.equal(r.gate, 1);
  });
  it('gate 2 rejects a protocol whose snapshot records a token', () => {
    const r = applyTokenlessGates(protocol({ symbol: 'TEST' }), enrichment());
    assert.equal(r.gate, 2);
  });
  it('gate 3 rejects a sub-product of a tokenized parent', () => {
    const en = enrichment();
    en.prepBySlug.set('test-protocol', {
      slug: 'test-protocol',
      gecko_id: null,
      symbol: null,
      mcap: null,
      parent: { name: 'Parent', gecko_id: 'parent', symbol: 'PRNT', mcap: 1_000_000 },
      parentSlug: null,
    });
    const r = applyTokenlessGates(protocol(), en);
    assert.equal(r.gate, 3);
    assert.match(r.reason ?? '', /Parent/);
  });
  it('gate 3 rejects a sub-product whose parent is named only by slug', () => {
    const en = enrichment();
    en.prepBySlug.set('test-protocol', {
      slug: 'test-protocol',
      gecko_id: null,
      symbol: null,
      mcap: null,
      parent: null,
      parentSlug: 'some-parent',
    });
    const r = applyTokenlessGates(protocol(), en);
    assert.equal(r.gate, 3);
  });
  it('gate 3 passes when the prep index has no record for the protocol', () => {
    const r = applyTokenlessGates(protocol(), enrichment());
    assert.equal(r.pass, true);
  });
  it('gate 3 rejects versioned and wrapped names', () => {
    assert.equal(applyTokenlessGates(protocol({ name: 'Test V2' }), enrichment()).gate, 3);
    assert.equal(applyTokenlessGates(protocol({ name: 'Test 2.0' }), enrichment()).gate, 3);
    assert.equal(applyTokenlessGates(protocol({ name: 'Wrapped Test' }), enrichment()).gate, 3);
    assert.equal(applyTokenlessGates(protocol({ name: 'Staked Test' }), enrichment()).gate, 3);
  });
  it('gate 4 rejects TVL below $5M', () => {
    const r = applyTokenlessGates(protocol({ tvl_usd: 4_999_999 }), enrichment());
    assert.equal(r.gate, 4);
  });
  it('gate 5 rejects a curated exclusion', () => {
    const en = enrichment();
    en.flags.set('test-protocol', { factor: 0.1, kind: 'token-exists', reason: 'test', source: 'test' });
    const r = applyTokenlessGates(protocol(), en);
    assert.equal(r.gate, 5);
  });
});

describe('resolveParentTokenStatus', () => {
  it('resolves a string parent slug to the prep record when present', () => {
    const en = enrichment();
    en.prepBySlug.set('parent-protocol', { slug: 'parent-protocol', gecko_id: 'parent', symbol: 'PRNT', mcap: 5_000_000, parent: null, parentSlug: null });
    en.prepBySlug.set('child', { slug: 'child', gecko_id: null, symbol: null, mcap: null, parent: null, parentSlug: 'parent-protocol' });
    const resolved = resolveParentTokenStatus('child', en.prepBySlug);
    assert.equal(resolved?.tokenized, true);
  });
  it('returns tokenized null when the parent slug resolves to nothing', () => {
    const en = enrichment();
    en.prepBySlug.set('child', { slug: 'child', gecko_id: null, symbol: null, mcap: null, parent: null, parentSlug: 'ghost-parent' });
    const resolved = resolveParentTokenStatus('child', en.prepBySlug);
    assert.equal(resolved?.tokenized, null);
    assert.equal(resolved?.name, 'ghost-parent');
  });
});
