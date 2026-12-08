// Build the offline snapshot bundle (prep-time only, never at runtime): read the sealed
// snapshot plus the already-fetched DefiLlama prep files, clean them, and write the trimmed
// data/snapshot/*.json bundle the dashboard and main.ts consume. Run it as:
//
//   node scripts/build-snapshot.ts --snapshot <snapshot.json> --prep <prep dir> --out <repo data dir>
//
// With --fetch it first downloads /protocols, /overview/fees and /yields/pools from DefiLlama
// into --prep; /raises is attempted too and recorded as unavailable when the endpoint
// answers 402 (paid plan), which it has since Dec 2026 — the model renormalizes without it.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { parseSnapshot } from '../lib/snapshotLoader.ts';
import { applyTokenlessGates, auditTokenlessFunnel } from '../lib/tokenlessFilter.ts';
import { buildPeerBenchmarks } from '../lib/peerValuation.ts';
import { EARLY_ROWS, MODEL_VERSION } from '../lib/compositeRanker.ts';
import type { Benchmarks, Enrichment, FlagInfo, PrepProtocol, Snapshot, TopPool } from '../lib/types.ts';

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

const snapshotPath = arg('snapshot', '');
const prepDir = arg('prep', 'prep');
const outDir = arg('out', 'data');
const curatedDir = arg('curated', join(outDir, 'curated'));
const doFetch = process.argv.includes('--fetch');

if (snapshotPath === '' || !existsSync(snapshotPath)) {
  process.stderr.write('build-snapshot: pass --snapshot <snapshot.json>\n');
  process.exit(2);
}

const snapshotBytes = readFileSync(snapshotPath);
const snapshotSha = createHash('sha256').update(snapshotBytes).digest('hex');
const snapshot: Snapshot = parseSnapshot(snapshotBytes.toString('utf8'));

async function fetchJson(url: string): Promise<unknown> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}`);
  return (await res.json()) as unknown;
}

async function maybeFetch(): Promise<void> {
  if (!doFetch) return;
  mkdirSync(prepDir, { recursive: true });
  const jobs: Array<[string, string]> = [
    ['https://api.llama.fi/protocols', 'protocols.json'],
    ['https://api.llama.fi/overview/fees', 'fees.json'],
    ['https://yields.llama.fi/pools', 'pools.json'],
  ];
  for (const [url, file] of jobs) {
    if (existsSync(join(prepDir, file))) continue;
    process.stdout.write(`build-snapshot: fetching ${url}\n`);
    writeFileSync(join(prepDir, file), JSON.stringify(await fetchJson(url)));
  }
  if (!existsSync(join(prepDir, 'raises.json'))) {
    try {
      const raises = await fetchJson('https://api.llama.fi/raises');
      writeFileSync(join(prepDir, 'raises.json'), JSON.stringify(raises));
    } catch (err) {
      writeFileSync(
        join(prepDir, 'raises.json'),
        `DefiLlama /raises unavailable: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }
}

interface PrepProtocolsRow {
  slug?: unknown;
  gecko_id?: unknown;
  symbol?: unknown;
  mcap?: unknown;
  parentProtocol?: unknown;
}

function asPrepProtocol(row: PrepProtocolsRow): PrepProtocol | null {
  if (typeof row.slug !== 'string') return null;
  let parent: PrepProtocol['parent'] = null;
  let parentSlug: string | null = null;
  const rawParent = row.parentProtocol;
  if (rawParent !== null && typeof rawParent === 'object' && !Array.isArray(rawParent)) {
    const pp = rawParent as Record<string, unknown>;
    parent = {
      name: typeof pp.name === 'string' ? pp.name : '',
      gecko_id: typeof pp.gecko_id === 'string' ? pp.gecko_id : null,
      symbol: typeof pp.symbol === 'string' ? pp.symbol : null,
      mcap: typeof pp.mcap === 'number' ? pp.mcap : null,
    };
  } else if (typeof rawParent === 'string' && rawParent.startsWith('parent#')) {
    parentSlug = rawParent.slice('parent#'.length);
  }
  return {
    slug: row.slug,
    gecko_id: typeof row.gecko_id === 'string' ? row.gecko_id : null,
    symbol: typeof row.symbol === 'string' ? row.symbol : null,
    mcap: typeof row.mcap === 'number' ? row.mcap : null,
    parent,
    parentSlug,
  };
}

function readJsonFile(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

function mtimeOf(path: string): string {
  try {
    return statSync(path).mtime.toISOString();
  } catch {
    return 'unknown';
  }
}

function benchmarkToJson(b: Benchmarks['global']): Record<string, unknown> {
  return {
    tvl: b.tvl,
    fees: b.fees,
    source: b.source,
    source_name: b.sourceName,
  };
}

async function main(): Promise<void> {
  await maybeFetch();

  const protocolsRaw = readJsonFile(join(prepDir, 'protocols.json'));
  if (!Array.isArray(protocolsRaw)) throw new Error('prep/protocols.json is not an array');
  const prepBySlug = new Map<string, PrepProtocol>();
  for (const row of protocolsRaw as PrepProtocolsRow[]) {
    const p = asPrepProtocol(row);
    if (p !== null) prepBySlug.set(p.slug, p);
  }

  const feesRaw = readJsonFile(join(prepDir, 'fees.json')) as { protocols?: unknown };
  const fees30d = new Map<string, number>();
  if (Array.isArray(feesRaw.protocols)) {
    for (const row of feesRaw.protocols as Array<Record<string, unknown>>) {
      if (typeof row.slug === 'string' && typeof row.total30d === 'number' && Number.isFinite(row.total30d) && row.total30d > 0) {
        fees30d.set(row.slug, row.total30d);
      }
    }
  }

  const poolsRaw = readJsonFile(join(prepDir, 'pools.json')) as { data?: unknown };
  const poolsBySlug = new Map<string, TopPool[]>();
  if (Array.isArray(poolsRaw.data)) {
    for (const row of poolsRaw.data as Array<Record<string, unknown>>) {
      if (typeof row.project !== 'string' || typeof row.symbol !== 'string' || typeof row.chain !== 'string') continue;
      if (typeof row.apy !== 'number' || typeof row.tvlUsd !== 'number') continue;
      const list = poolsBySlug.get(row.project) ?? [];
      list.push({ symbol: row.symbol, chain: row.chain, apy: row.apy, tvlUsd: row.tvlUsd });
      poolsBySlug.set(row.project, list);
    }
  }
  for (const [slug, list] of poolsBySlug) {
    list.sort((a, b) => b.tvlUsd - a.tvlUsd || (a.symbol < b.symbol ? -1 : 1));
    poolsBySlug.set(slug, list.slice(0, 3));
  }

  const flagsRaw = readJsonFile(join(curatedDir, 'exclusions_overrides.json')) as { flags?: unknown };
  const flags = new Map<string, FlagInfo>();
  if (Array.isArray(flagsRaw.flags)) {
    for (const f of flagsRaw.flags as Array<Record<string, unknown>>) {
      if (typeof f.slug !== 'string' || typeof f.factor !== 'number' || typeof f.reason !== 'string') continue;
      flags.set(f.slug, {
        factor: f.factor,
        kind: f.kind === 'not-a-launch-candidate' ? 'not-a-launch-candidate' : 'token-exists',
        reason: f.reason,
        source: typeof f.source === 'string' ? f.source : '',
      });
    }
  }

  const enrichment: Enrichment = { fees30d, pools: poolsBySlug, flags, prepBySlug, tokenless: new Set(), peerFees30d: new Map() };
  const funnel = auditTokenlessFunnel(snapshot.protocols, enrichment);

  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const chosen = new Map<string, (typeof snapshot.protocols)[number]>();
  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  const early = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && applyTokenlessGates(p, enrichment).pass && p.tvl_usd < snapshot.floor_usd)
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
    .slice(0, EARLY_ROWS);
  for (const p of early) chosen.set(p.slug, p);
  const universe = [...chosen.values()].sort((a, b) => (a.slug < b.slug ? -1 : 1));
  for (const p of universe) enrichment.tokenless.add(p.slug);

  const benchmarks = buildPeerBenchmarks(snapshot, fees30d);
  const snapshotOut = join(outDir, 'snapshot');
  mkdirSync(snapshotOut, { recursive: true });

  const tokenless = universe.map((p) => ({
    slug: p.slug,
    name: p.name,
    category: p.category,
    chains: p.chains,
    tvl_usd: p.tvl_usd,
    change_7d: p.change_7d,
    listed_at: p.listed_at,
    fees30d: fees30d.get(p.slug) ?? null,
    flagged: flags.get(p.slug) ?? null,
    parent_token: null as string | null,
  }));
  writeFileSync(join(snapshotOut, 'protocols_tokenless.json'), `${JSON.stringify(tokenless, null, 2)}\n`);

  const peerJson: Record<string, unknown> = { global: benchmarkToJson(benchmarks.global), by_category: {}, by_group: {} };
  for (const [k, v] of benchmarks.byCategory) (peerJson.by_category as Record<string, unknown>)[k] = benchmarkToJson(v);
  for (const [k, v] of benchmarks.byGroup) (peerJson.by_group as Record<string, unknown>)[k] = benchmarkToJson(v);
  writeFileSync(join(snapshotOut, 'peer_benchmarks.json'), `${JSON.stringify(peerJson, null, 2)}\n`);

  const feesIndex: Record<string, number> = {};
  for (const p of universe) {
    const f = fees30d.get(p.slug);
    if (f !== undefined) feesIndex[p.slug] = f;
  }
  writeFileSync(join(snapshotOut, 'fees_index.json'), `${JSON.stringify(feesIndex, null, 2)}\n`);

  // 30d fees for tokenized peers (mcap present in the snapshot): the engine needs these
  // for the peer mcap/fees multiples in the detail view. The fees index stays trimmed to
  // ranked protocols; this file carries only the peers, a few KB.
  const peerFees: Record<string, number> = {};
  for (const p of snapshot.protocols) {
    if (p.mcap_usd === null) continue;
    const f = fees30d.get(p.slug);
    if (f !== undefined) peerFees[p.slug] = f;
  }
  writeFileSync(join(snapshotOut, 'peer_fees.json'), `${JSON.stringify(peerFees, null, 2)}\n`);

  const poolsIndex: Record<string, TopPool[]> = {};
  for (const p of universe) {
    const pools = poolsBySlug.get(p.slug);
    if (pools !== undefined && pools.length > 0) poolsIndex[p.slug] = pools;
  }
  writeFileSync(join(snapshotOut, 'yield_pools_trimmed.json'), `${JSON.stringify(poolsIndex, null, 2)}\n`);

  // The parent index: every snapshot protocol with a parentProtocol record, trimmed to the
  // parent slug plus whether the parent's token status resolves from the prep file. The
  // parent entity itself is not carried in /protocols, so most parents stay unresolvable
  // (parent_tokenized null) — the filter excludes any sub-product regardless, and records
  // the reason. This is what makes gate 3 live at runtime without shipping 9.8 MB.
  const parentIndex: Record<string, { parent_slug: string; parent_resolved: boolean; parent_gecko_id: string | null; parent_symbol: string | null; parent_mcap: number | null }> = {};
  for (const p of snapshot.protocols) {
    const prep = prepBySlug.get(p.slug);
    if (prep === undefined) continue;
    if (prep.parent !== null) {
      parentIndex[p.slug] = {
        parent_slug: prep.parent.name,
        parent_resolved: true,
        parent_gecko_id: prep.parent.gecko_id,
        parent_symbol: prep.parent.symbol,
        parent_mcap: prep.parent.mcap,
      };
    } else if (prep.parentSlug !== null) {
      const resolved = prepBySlug.get(prep.parentSlug);
      parentIndex[p.slug] = {
        parent_slug: prep.parentSlug,
        parent_resolved: resolved !== undefined,
        parent_gecko_id: resolved?.gecko_id ?? null,
        parent_symbol: resolved?.symbol ?? null,
        parent_mcap: resolved?.mcap ?? null,
      };
    }
  }
  writeFileSync(join(snapshotOut, 'parent_index.json'), `${JSON.stringify(parentIndex, null, 2)}\n`);

  let raisesNote = 'DefiLlama /raises unavailable: endpoint returns HTTP 402 (paid plan) since Dec 2026; TGE readiness renormalizes without the VC signal.';
  try {
    const raisesText = readFileSync(join(prepDir, 'raises.json'), 'utf8');
    if (!raisesText.trimStart().startsWith('Upgrade')) {
      JSON.parse(raisesText);
      raisesNote = 'DefiLlama /raises fetched successfully.';
    }
  } catch {
    raisesNote = 'DefiLlama /raises unavailable (see prep/raises.json); TGE readiness renormalizes without the VC signal.';
  }

  // Preserve a top-15 audit recorded by an earlier run: the audit verifies the board's
  // top rows against the prep record, and a rebuild must not wipe it.
  let priorAudit: Array<Record<string, unknown>> = [];
  let priorAuditNote = '';
  try {
    const existingMeta = readJsonFile(join(snapshotOut, 'snapshot_meta.json')) as Record<string, unknown> | null;
    if (existingMeta !== null && Array.isArray(existingMeta.top15_audit)) {
      priorAudit = existingMeta.top15_audit as Array<Record<string, unknown>>;
      priorAuditNote = typeof existingMeta.top15_audit_note === 'string' ? existingMeta.top15_audit_note : '';
    }
  } catch {
    // First build: no prior meta to preserve.
  }

  const meta = {
    model_version: MODEL_VERSION,
    snapshot_as_of: snapshot.as_of,
    snapshot_source: snapshot.source,
    snapshot_sha256: snapshotSha,
    sources: {
      protocols: { endpoint: 'https://api.llama.fi/protocols', fetched: mtimeOf(join(prepDir, 'protocols.json')) },
      fees: { endpoint: 'https://api.llama.fi/overview/fees', fetched: mtimeOf(join(prepDir, 'fees.json')) },
      pools: { endpoint: 'https://yields.llama.fi/pools', fetched: mtimeOf(join(prepDir, 'pools.json')) },
      raises: { endpoint: 'https://api.llama.fi/raises', status: 'unavailable (HTTP 402, paid plan)' },
    },
    funnel: {
      scanned: funnel.scanned,
      pretoken: funnel.pretoken,
      gate1_category: funnel.gate1_category,
      gate2_token: funnel.gate2_token,
      gate3_parent_or_name: funnel.gate3_parent_or_name,
      gate4_tvl: funnel.gate4_tvl,
      gate5_curated: funnel.gate5_curated,
      gate_pass: funnel.gate_pass,
      watchlist: snapshot.watchlist.length,
      early_selected: early.length,
      board_rows: universe.length,
    },
    raises_note: raisesNote,
    top15_audit: priorAudit,
    top15_audit_note: priorAuditNote,
    notes: [
      'Peer multiples use mcap (market cap), not FDV: DefiLlama publishes mcap, and the dashboard labels them honestly.',
      'VC backing is omitted from TGE readiness: the raises endpoint is paywalled, so weights renormalize over age, velocity and revenue.',
    ],
  };
  writeFileSync(join(snapshotOut, 'snapshot_meta.json'), `${JSON.stringify(meta, null, 2)}\n`);

  process.stdout.write(
    `build-snapshot: snapshot ${snapshot.as_of}, ${funnel.scanned} protocols, ${funnel.pretoken} pre-token, ${funnel.gate_pass} pass all gates\n` +
      `build-snapshot: universe ${universe.length} rows (${snapshot.watchlist.length} watchlist + ${early.length} early), ` +
      `fees for ${Object.keys(feesIndex).length}, pools for ${Object.keys(poolsIndex).length}, peer fees for ${Object.keys(peerFees).length}\n` +
      `build-snapshot: wrote ${snapshotOut}/ (protocols_tokenless, peer_benchmarks, fees_index, yield_pools_trimmed, snapshot_meta)\n`,
  );
}

main().catch((err: unknown) => {
  process.stderr.write(`build-snapshot: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
