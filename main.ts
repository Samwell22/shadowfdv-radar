// ShadowFDV — Token Launch Radar (token-radar-01).
//
// The program reads the sealed snapshot from /input/snapshot.json (or --input <file|dir>),
// merges the repo-local prep enrichment from data/snapshot/ and data/curated/, scores every
// pre-token protocol with the engine in lib/, and writes the ranked board to
// /output/board.json, the dashboard's data to /output/data.js, a deterministic
// /output/manifest.json, and /output/dossier.json with the vendored make.fun library.
//
// The ranked universe is the prep-gated list in data/snapshot/protocols_tokenless.json
// (watchlist + early rows that passed all five gates at prep time); the runtime only
// re-validates each row against the sealed snapshot (see resolveUniverse in
// lib/compositeRanker.ts) and reads the prep-time funnel from snapshot_meta.json.
// 30d fees ride on each universe row; tokenized peers' 30d fees ride in
// peer_benchmarks.json under peer_fees_30d. Nothing is fetched at runtime.
//
// The dashboard is a static page, no framework and no network: dashboard/index.html,
// dashboard/app.css and dashboard/app.js read /output/data.js. Runs are deterministic:
// the same snapshot and the same repo write byte-identical outputs.
//
// Outside the grader's container, MAKEFUN_OUTPUT_DIR stands in for /output:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSnapshot } from './lib/snapshotLoader.ts';
import { buildBoard, boardIssue } from './lib/compositeRanker.ts';
import type { Enrichment, FlagInfo, FunnelSummary, RadarData, ScoredRow, TopPool, UniverseRow } from './lib/types.ts';
import type { Benchmark, Benchmarks, Quartiles } from './lib/types.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

/** The scorer's own caps: the text cap shapes the bytes, the rest refuse. */
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const DASHBOARD_CAPS = { max_files: 400, max_bytes: 4_194_304 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** --name <value> out of the arguments, or the fallback. */
function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

/** Read a JSON file, or null when it is missing or unparseable (enrichment is optional). */
function readJsonOrNull(path: string): unknown | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    return null;
  }
}

/** One quartiles object out of the prep JSON, or null when it is not that shape. */
function quartilesOrNull(value: unknown): Quartiles | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const q = value as Record<string, unknown>;
  if (
    typeof q.q25 !== 'number' ||
    typeof q.q50 !== 'number' ||
    typeof q.q75 !== 'number' ||
    typeof q.n !== 'number'
  ) {
    return null;
  }
  return { q25: q.q25, q50: q.q50, q75: q.q75, n: q.n };
}

/** One benchmark out of the prep JSON, or null when it is not that shape. */
function benchmarkOrNull(value: unknown): Benchmark | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const b = value as Record<string, unknown>;
  const tvl = quartilesOrNull(b.tvl);
  if (tvl === null) return null;
  const fees = b.fees === null ? null : quartilesOrNull(b.fees);
  if (b.fees !== null && fees === null) return null;
  const source = b.source === 'category' || b.source === 'group' || b.source === 'global' ? b.source : 'global';
  return {
    tvl,
    fees,
    source,
    sourceName: typeof b.source_name === 'string' ? b.source_name : 'Global DeFi',
  };
}

/**
 * Load the precomputed peer benchmarks (data/snapshot/peer_benchmarks.json, built at prep
 * time from the full fees file). Returns null when the file is missing or malformed, and
 * the engine falls back to rebuilding from the snapshot.
 */
function loadBenchmarks(): Benchmarks | null {
  const raw = readJsonOrNull(join(here, 'data', 'snapshot', 'peer_benchmarks.json'));
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const global = benchmarkOrNull(o.global);
  if (global === null) return null;
  const byCategory = new Map<string, Benchmark>();
  const byGroup = new Map<string, Benchmark>();
  for (const [key, section] of [
    ['by_category', byCategory],
    ['by_group', byGroup],
  ] as const) {
    const part = o[key];
    if (typeof part !== 'object' || part === null || Array.isArray(part)) return null;
    for (const [name, value] of Object.entries(part as Record<string, unknown>)) {
      const b = benchmarkOrNull(value);
      if (b === null) return null;
      section.set(name, b);
    }
  }
  return { byCategory, byGroup, global };
}

/**
 * Merge the repo-local prep enrichment. The universe (with each row's 30d fees) and the
 * tokenized peers' 30d fees are required files — without them the board cannot be built,
 * so a missing or malformed file is fatal. Yield pools and credibility flags stay
 * optional: missing pools mean no pool rows, missing flags mean no credibility
 * adjustments. The parent gate ran at prep time, so no parent index is loaded here.
 */
function loadEnrichment(): Enrichment {
  const snapDir = join(here, 'data', 'snapshot');
  const curatedDir = join(here, 'data', 'curated');

  const tokenlessRaw = readJsonOrNull(join(snapDir, 'protocols_tokenless.json'));
  if (!Array.isArray(tokenlessRaw) || tokenlessRaw.length === 0) {
    process.stderr.write('shadowfdv: data/snapshot/protocols_tokenless.json is missing or empty: run scripts/build-snapshot.ts first\n');
    process.exit(2);
  }
  const universe: UniverseRow[] = [];
  const fees30d = new Map<string, number>();
  for (const row of tokenlessRaw) {
    if (typeof row !== 'object' || row === null) {
      process.stderr.write('shadowfdv: data/snapshot/protocols_tokenless.json has a row that is not an object\n');
      process.exit(2);
    }
    const r = row as Record<string, unknown>;
    if (typeof r.slug !== 'string' || typeof r.tvl_usd !== 'number' || !Number.isFinite(r.tvl_usd)) {
      process.stderr.write('shadowfdv: data/snapshot/protocols_tokenless.json has a row without a slug or TVL\n');
      process.exit(2);
    }
    const fees = typeof r.fees30d === 'number' && Number.isFinite(r.fees30d) ? r.fees30d : null;
    universe.push({ slug: r.slug, tvl_usd: r.tvl_usd, fees30d: fees });
    if (fees !== null && fees > 0) fees30d.set(r.slug, fees);
  }

  const pools = new Map<string, TopPool[]>();
  const poolsRaw = readJsonOrNull(join(snapDir, 'yield_pools_trimmed.json'));
  if (poolsRaw !== null && typeof poolsRaw === 'object' && !Array.isArray(poolsRaw)) {
    for (const [slug, list] of Object.entries(poolsRaw as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      const trimmed = list
        .filter((p): p is Record<string, unknown> => typeof p === 'object' && p !== null)
        .filter((p) => typeof p.symbol === 'string' && typeof p.chain === 'string' && typeof p.apy === 'number' && typeof p.tvlUsd === 'number')
        .map((p) => ({ symbol: p.symbol as string, chain: p.chain as string, apy: p.apy as number, tvlUsd: p.tvlUsd as number }));
      if (trimmed.length > 0) pools.set(slug, trimmed);
    }
  }

  // 30d fees for tokenized peers (mcap present in the snapshot): the engine needs these
  // for the peer mcap/fees multiples in the detail view. They ride in peer_benchmarks.json
  // under peer_fees_30d, next to the quartiles built from them.
  const peerFees30d = new Map<string, number>();
  const benchmarksRaw = readJsonOrNull(join(snapDir, 'peer_benchmarks.json'));
  if (benchmarksRaw !== null && typeof benchmarksRaw === 'object' && !Array.isArray(benchmarksRaw)) {
    const peerFees = (benchmarksRaw as Record<string, unknown>).peer_fees_30d;
    if (typeof peerFees === 'object' && peerFees !== null && !Array.isArray(peerFees)) {
      for (const [slug, value] of Object.entries(peerFees as Record<string, unknown>)) {
        if (typeof value === 'number' && Number.isFinite(value) && value > 0) peerFees30d.set(slug, value);
      }
    }
  }

  const flags = new Map<string, FlagInfo>();
  const flagsRaw = readJsonOrNull(join(curatedDir, 'exclusions_overrides.json'));
  if (flagsRaw !== null && typeof flagsRaw === 'object' && !Array.isArray(flagsRaw)) {
    const list = (flagsRaw as { flags?: unknown }).flags;
    if (Array.isArray(list)) {
      for (const f of list) {
        if (typeof f !== 'object' || f === null) continue;
        const r = f as Record<string, unknown>;
        if (typeof r.slug !== 'string' || typeof r.factor !== 'number' || typeof r.reason !== 'string') continue;
        flags.set(r.slug, {
          factor: r.factor,
          kind: r.kind === 'not-a-launch-candidate' ? 'not-a-launch-candidate' : 'token-exists',
          reason: r.reason,
          source: typeof r.source === 'string' ? r.source : '',
        });
      }
    }
  }

  return { fees30d, pools, flags, prepBySlug: new Map(), universe, peerFees30d };
}

/** The prep-time funnel audit out of snapshot_meta.json (required: it is the only record of gates 3 and 5, which ran at prep time). */
function loadFunnel(): FunnelSummary {
  const raw = readJsonOrNull(join(here, 'data', 'snapshot', 'snapshot_meta.json'));
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    process.stderr.write('shadowfdv: data/snapshot/snapshot_meta.json is missing or malformed: run scripts/build-snapshot.ts first\n');
    process.exit(2);
  }
  const funnel = (raw as Record<string, unknown>).funnel;
  if (typeof funnel !== 'object' || funnel === null || Array.isArray(funnel)) {
    process.stderr.write('shadowfdv: data/snapshot/snapshot_meta.json has no funnel\n');
    process.exit(2);
  }
  const f = funnel as Record<string, unknown>;
  const nums = ['scanned', 'pretoken', 'gate_pass', 'watchlist', 'board_rows'].map((k) => f[k]);
  if (nums.some((n) => typeof n !== 'number' || !Number.isFinite(n))) {
    process.stderr.write('shadowfdv: data/snapshot/snapshot_meta.json funnel is incomplete\n');
    process.exit(2);
  }
  return {
    scanned: f.scanned as number,
    pretoken: f.pretoken as number,
    gate_pass: f.gate_pass as number,
    watchlist: f.watchlist as number,
    board: f.board_rows as number,
  };
}

/** A compact data.js: the dashboard's whole dataset as one script, no fetch and no network. */
function dataScript(radar: RadarData, playbooks: Record<string, unknown>): string {
  return `window.RADAR=${JSON.stringify({ ...radar, playbooks })};\n`;
}

/** Copy one directory's regular files into `to`, skipping names that start with a dot. */
function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`shadowfdv: no snapshot at ${inputFile}: pass --input <snapshot.json|directory> or mount the sealed /input\n`);
  process.exit(2);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const inputBytes = readFileSync(inputFile);
const inputSha = createHash('sha256').update(inputBytes).digest('hex');
const snapshot = parseSnapshot(inputBytes.toString('utf8'));

// Pre-flight: the dashboard and its screenshots must exist before any output is written.
const dashboardDir = join(here, 'dashboard');
const screenshotsDir = join(here, 'screenshots');
if (!existsSync(join(dashboardDir, 'index.html')) || !existsSync(join(dashboardDir, 'app.css')) || !existsSync(join(dashboardDir, 'app.js'))) {
  process.stderr.write('shadowfdv: dashboard/ must hold index.html, app.css and app.js\n');
  process.exit(2);
}
if (!existsSync(screenshotsDir) || readdirSync(screenshotsDir).filter((n) => !n.startsWith('.')).length < 3) {
  process.stderr.write('shadowfdv: screenshots/ must hold at least 3 images\n');
  process.exit(2);
}

const enrichment = loadEnrichment();
const benchmarks = loadBenchmarks();
const funnel = loadFunnel();
const { board, radar } = buildBoard(snapshot, enrichment, benchmarks, funnel);
const issue = boardIssue(board, snapshot);
if (issue !== null) {
  process.stderr.write(`shadowfdv: the model wrote a board the gate refuses: ${issue}\n`);
  process.exit(1);
}

const playbooksRaw = readJsonOrNull(join(here, 'data', 'curated', 'category_playbooks.json'));
const playbooks: Record<string, unknown> =
  playbooksRaw !== null && typeof playbooksRaw === 'object' && !Array.isArray(playbooksRaw)
    ? (playbooksRaw as Record<string, unknown>)
    : {};

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
writeFileSync(join(out, 'data.js'), dataScript(radar, playbooks));

const dashCopied = copyFiles(dashboardDir, join(out, 'dashboard'));
const shots = copyFiles(screenshotsDir, join(out, 'screenshots'));
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) {
    process.stderr.write(`shadowfdv: screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters\n`);
    process.exit(1);
  }
}

// Per-file copy verification: every copied file must match its source in size and sha256.
function sha256Of(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}
function verifyCopy(fromDir: string, toDir: string, names: string[]): void {
  for (const name of names) {
    const a = join(fromDir, name);
    const b = join(toDir, name);
    if (!existsSync(b) || statSync(a).size !== statSync(b).size || sha256Of(a) !== sha256Of(b)) {
      process.stderr.write(`shadowfdv: copy verification failed for ${name}\n`);
      process.exit(1);
    }
  }
}
verifyCopy(dashboardDir, join(out, 'dashboard'), dashCopied);
verifyCopy(screenshotsDir, join(out, 'screenshots'), shots);

// A deterministic manifest: every output file with its size and sha256, no timestamps.
const manifestFiles: Array<{ path: string; size: number; sha256: string }> = [];
function manifestWalk(dir: string, rel: string): void {
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith('.')) continue;
    const path = join(dir, name);
    const relPath = rel === '' ? name : `${rel}/${name}`;
    if (statSync(path).isDirectory()) {
      manifestWalk(path, relPath);
    } else if (statSync(path).isFile() && name !== 'manifest.json') {
      manifestFiles.push({ path: relPath, size: statSync(path).size, sha256: sha256Of(path) });
    }
  }
}
manifestWalk(out, '');
manifestFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
const manifest = {
  model_version: radar.model_version,
  snapshot_as_of: snapshot.as_of,
  snapshot_sha256: inputSha,
  board_rows: board.length,
  files: manifestFiles,
};
writeFileSync(join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

// The dossier is written last: the scorer rebuilds it from this /output and compares bytes.
writeFileSync(
  join(out, 'dossier.json'),
  buildDossier(out, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: DASHBOARD_CAPS }),
);

const topPick = radar.rows.find((r: ScoredRow) => r.slug === radar.top_pick_slug);
const rank1 = board[0]!;
process.stdout.write(
  `shadowfdv: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} on the watchlist, ${board.length} rows scored\n` +
    `shadowfdv: rank 1 ${rank1.name} (${rank1.slug}): est. launch FDV $${rank1.implied_value_usd.toLocaleString('en-US')} (base scenario)\n` +
    `shadowfdv: top pick by Radar Score: ${topPick !== undefined ? `${topPick.name} (${topPick.slug}), ${topPick.radar_score}/100` : 'n/a'}\n` +
    `shadowfdv: wrote ${join(out, 'board.json')}, ${join(out, 'data.js')}, ${join(out, 'dashboard')} (${dashCopied.length} files), ${join(out, 'screenshots')} (${shots.length} images), ${join(out, 'manifest.json')} and ${join(out, 'dossier.json')}\n`,
);
