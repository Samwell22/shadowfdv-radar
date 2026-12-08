// Verify the offline snapshot bundle (prep-time audit, no network): schema checks, funnel
// numbers matching snapshot_meta.json, no tokenized protocol in the board's top ranks, and
// no external URL in dashboard/. Run it as:
//
//   node scripts/verify-snapshot.ts --repo <repo root> --board <board.json>
//
// It exits 1 on any failed check and prints one line per check.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

const repo = arg('repo', '.');
const boardPath = arg('board', '');
const failures: string[] = [];
const notes: string[] = [];

function check(name: string, ok: boolean, detail: string): void {
  if (ok) {
    process.stdout.write(`ok   ${name}: ${detail}\n`);
  } else {
    failures.push(name);
    process.stdout.write(`FAIL ${name}: ${detail}\n`);
  }
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

const snapDir = join(repo, 'data', 'snapshot');
const meta = readJson(join(snapDir, 'snapshot_meta.json')) as Record<string, unknown>;
const funnel = meta.funnel as Record<string, number>;
const funnelNum = (key: string): number => funnel[key] ?? 0;
const tokenless = readJson(join(snapDir, 'protocols_tokenless.json')) as Array<Record<string, unknown>>;
const poolsIndex = readJson(join(snapDir, 'yield_pools_trimmed.json')) as Record<string, unknown>;
const peers = readJson(join(snapDir, 'peer_benchmarks.json')) as Record<string, unknown>;

check('meta-schema', typeof meta.model_version === 'string' && typeof meta.snapshot_as_of === 'string', `model ${String(meta.model_version)}, as_of ${String(meta.snapshot_as_of)}`);
check('meta-funnel-board', funnelNum('board_rows') === tokenless.length, `meta board_rows ${funnelNum('board_rows')} vs tokenless file ${tokenless.length}`);
check('meta-funnel-watchlist', funnelNum('watchlist') === 40, `watchlist ${funnelNum('watchlist')}`);
check(
  'meta-funnel-sum',
  funnelNum('gate_pass') + funnelNum('gate1_category') + funnelNum('gate2_token') + funnelNum('gate3_parent_or_name') + funnelNum('gate4_tvl') + funnelNum('gate5_curated') === funnelNum('scanned'),
  `gates sum to scanned ${funnelNum('scanned')}`,
);
check('tokenless-slugs-unique', new Set(tokenless.map((r) => r.slug)).size === tokenless.length, `${tokenless.length} rows, slugs unique`);
check(
  'tokenless-fields',
  tokenless.every((r) => typeof r.slug === 'string' && typeof r.name === 'string' && typeof r.tvl_usd === 'number'),
  'every row has slug, name, tvl_usd',
);
// 30d fees ride on each universe row (number or null), not in a separate index file.
check(
  'tokenless-fees-field',
  tokenless.every((r) => r.fees30d === null || (typeof r.fees30d === 'number' && Number.isFinite(r.fees30d) && (r.fees30d as number) > 0)),
  `${tokenless.filter((r) => typeof r.fees30d === 'number').length} of ${tokenless.length} rows carry 30d fees`,
);
check('pools-index-subset', Object.keys(poolsIndex).every((s) => tokenless.some((r) => r.slug === s)), `${Object.keys(poolsIndex).length} pool rows, all in the tokenless universe`);
check(
  'pools-top3',
  Object.values(poolsIndex).every((v) => Array.isArray(v) && v.length >= 1 && v.length <= 3),
  '1-3 pools per protocol',
);
check('peers-global', typeof peers.global === 'object' && peers.global !== null, 'global benchmark present');
const totalBytes =
  ['protocols_tokenless.json', 'peer_benchmarks.json', 'yield_pools_trimmed.json', 'snapshot_meta.json']
    .map((f) => (existsSync(join(snapDir, f)) ? readFileSync(join(snapDir, f)).length : 0))
    .reduce((a, b) => a + b, 0);
check('snapshot-size', totalBytes < 300_000, `data/snapshot/ totals ${totalBytes} bytes (< 300 KB)`);
// Tokenized peers' 30d fees ride in peer_benchmarks.json under peer_fees_30d.
const peerFees = (peers.peer_fees_30d ?? {}) as Record<string, unknown>;
check(
  'peer-fees',
  Object.keys(peerFees).length > 0 && Object.values(peerFees).every((v) => typeof v === 'number' && v > 0),
  `${Object.keys(peerFees).length} tokenized peers carry 30d fees`,
);

// No external URL in dashboard/ source (attributes, CSS, JS imports).
const dashDir = join(repo, 'dashboard');
const urlInAttr = /<(?:a|img|link|script|iframe)[^>]*(?:href|src)\s*=\s*["']https?:\/\//i;
const urlInCss = /url\(\s*["']?https?:\/\//i;
const urlInImport = /(?:import|export\s+from|require\s*\()\s*["']https?:\/\//i;
let badFiles: string[] = [];
if (existsSync(dashDir)) {
  for (const name of readdirSync(dashDir)) {
    const text = readFileSync(join(dashDir, name), 'utf8');
    if (urlInAttr.test(text) || urlInCss.test(text) || urlInImport.test(text)) badFiles.push(name);
    if (/fetch\s*\(|XMLHttpRequest|axios/.test(text)) badFiles.push(`${name} (network call)`);
  }
}
check('dashboard-offline', badFiles.length === 0, badFiles.length === 0 ? 'no external URL or network call in dashboard/' : `offenders: ${badFiles.join(', ')}`);
const dashBytes = existsSync(dashDir)
  ? readdirSync(dashDir).map((n) => readFileSync(join(dashDir, n)).length).reduce((a, b) => a + b, 0)
  : 0;
check('dashboard-size', dashBytes <= 62_000, `dashboard/ source totals ${dashBytes} bytes (<= 62,000)`);

// Top-rank audit against the board, when one is given.
if (boardPath !== '' && existsSync(boardPath)) {
  const board = readJson(boardPath) as { rows?: Array<Record<string, unknown>> };
  const rows = Array.isArray(board.rows) ? board.rows : [];
  const top15 = rows.slice(0, 15);
  const flaggedTop = top15.filter((r) => r.flag !== null && r.flag !== undefined);
  check('board-top15-unflagged', flaggedTop.length === 0, `top 15 has ${flaggedTop.length} flagged rows`);
  check(
    'board-farm-steps',
    rows.every((r) => Array.isArray(r.farm_steps) && r.farm_steps.length >= 3 && r.farm_steps.length <= 12),
    `${rows.length} rows, farm steps 3-12 each`,
  );
  const implied = rows.map((r) => r.implied_value_usd as number);
  check('board-ordered', implied.every((v, i) => i === 0 || v <= implied[i - 1]!), 'implied value non-rising by rank');
  notes.push(`top 5: ${rows.slice(0, 5).map((r) => `${String(r.slug)} $${Number(r.implied_value_usd).toLocaleString('en-US')}`).join(', ')}`);
} else {
  notes.push('board not given: pass --board <board.json> to audit the top ranks too');
}

for (const n of notes) process.stdout.write(`note ${n}\n`);
if (failures.length > 0) {
  process.stderr.write(`verify-snapshot: ${failures.length} check(s) failed: ${failures.join(', ')}\n`);
  process.exit(1);
}
process.stdout.write('verify-snapshot: all checks passed\n');
