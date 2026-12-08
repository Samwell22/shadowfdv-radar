'use strict';
/* ShadowFDV dashboard model — pure functions first, no DOM at top level. */
function peerMultiple(row, scenario) {
  var q = scenario === 'bear' ? 'q25' : scenario === 'bull' ? 'q75' : 'q50';
  var m = row.multiples;
  return { tvl: m.tvl[q], fees: m.fees ? m.fees[q] : null, n: m.tvl.n, source: m.source };
}
function estimateLaunchValue(row, scenario) {
  var m = peerMultiple(row, scenario);
  var tvlAnchor = row.tvl_usd * m.tvl;
  var hasFees = row.annualized_fees !== null && row.annualized_fees > 0 && m.fees !== null;
  var v = tvlAnchor;
  if (hasFees) {
    var feeAnchor = row.annualized_fees * m.fees;
    v = Math.pow(feeAnchor, 0.55) * Math.pow(tvlAnchor, 0.45);
  }
  var w = 1;
  if (!hasFees) w = scenario === 'bear' ? 0.85 : scenario === 'bull' ? 1.15 : 1;
  var f = row.flag ? row.flag.factor : 1;
  return Math.max(1, Math.round(v * row.k_factor * w * f));
}
function tgeReadiness(row) {
  var c = row.tge_components, s = 0, w = 0;
  if (c.age !== null) { s += 0.35 * c.age; w += 0.35; }
  if (c.velocity !== null) { s += 0.30 * c.velocity; w += 0.30; }
  s += 0.35 * c.revenue; w += 0.35;
  return Math.round(100 * (s / w) * row.tge_coverage * 100) / 100;
}
function radarScore(row, weights) {
  var sum = weights.fdv + weights.revenue + weights.tge + weights.saturation;
  var w = { fdv: weights.fdv / sum, revenue: weights.revenue / sum, tge: weights.tge / sum, saturation: weights.saturation / sum };
  return Math.round(100 * (w.fdv * row.pct_fdv + w.revenue * row.pct_revenue + w.tge * (row.tge_readiness / 100) + w.saturation * row.saturation_score) * 100) / 100;
}
/* ---- pure helpers ---- */
function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function money(v) {
  if (v >= 1e9) return '$' + (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return '$' + (v / 1e6).toFixed(1) + 'M';
  if (v >= 1e3) return '$' + (v / 1e3).toFixed(1) + 'K';
  return '$' + Math.round(v);
}
function moneyFull(v) { return '$' + Math.round(v).toLocaleString('en-US'); }
function hueOf(slug) { var h = 0; for (var i = 0; i < slug.length; i++) h = (h * 31 + slug.charCodeAt(i)) % 360; return h; }
function initials(name) {
  var p = name.split(/\s+/).filter(Boolean);
  if (p.length >= 2) return (p[0][0] + p[1][0]).toUpperCase();
  return name.slice(0, 2).toUpperCase();
}
function avatar(name, slug, sz) {
  var h = hueOf(slug);
  return '<span class="av" style="width:' + sz + 'px;height:' + sz + 'px;background:hsl(' + h + ',55%,30%);color:hsl(' + h + ',85%,82%)">' + esc(initials(name)) + '</span>';
}
function chg(v) { return v === null || v === undefined ? '—' : (v >= 0 ? '+' : '') + v.toFixed(1) + '%'; }
/* ---- app state ---- */
var R = null, weights = { fdv: 0.35, revenue: 0.25, tge: 0.25, saturation: 0.15 }, preset = 'balanced';
var sortKey = 'score', sortDir = -1;
var F = { category: 'All', chain: 'All', minFdv: 0, hideFlagged: false, q: '' };
var LABEL_OFF = { 'predict-fun': [8, -2, 'start'], 'antarctic': [8, 16, 'start'], 'upshift': [-8, -6, 'end'], 'project-x': [-8, 16, 'end'], 'steakhouse-financial': [-8, -6, 'end'] };
function liveScore(row) { return radarScore(row, weights); }
function wShare() {
  var s = weights.fdv + weights.revenue + weights.tge + weights.saturation;
  return { fdv: weights.fdv / s, revenue: weights.revenue / s, tge: weights.tge / s, saturation: weights.saturation / s };
}
function topPick() {
  var best = null, bs = -1;
  for (var i = 0; i < R.rows.length; i++) {
    var r = R.rows[i]; if (r.flag) continue;
    var sc = liveScore(r); if (sc > bs) { bs = sc; best = r; }
  }
  return { row: best, score: bs };
}
function hottestCategory() {
  var tot = {}, best = '', bv = -1;
  for (var i = 0; i < R.rows.length; i++) { var r = R.rows[i]; tot[r.category] = (tot[r.category] || 0) + r.scenarios.base; }
  for (var k in tot) if (tot[k] > bv) { bv = tot[k]; best = k; }
  return { name: best, value: bv };
}
function sumTvl() { var s = 0; for (var i = 0; i < R.rows.length; i++) s += R.rows[i].tvl_usd; return s; }
function sumBase() { var s = 0; for (var i = 0; i < R.rows.length; i++) s += R.rows[i].scenarios.base; return s; }
function filteredRows() {
  var q = F.q.trim().toLowerCase();
  var out = [];
  for (var i = 0; i < R.rows.length; i++) {
    var r = R.rows[i];
    if (F.category !== 'All' && r.category !== F.category) continue;
    if (F.chain !== 'All' && r.chains.indexOf(F.chain) < 0) continue;
    if (F.hideFlagged && r.flag) continue;
    if (F.minFdv > 0 && r.scenarios.base < F.minFdv * 1e6) continue;
    if (q && (r.name.toLowerCase().indexOf(q) < 0 && r.slug.indexOf(q) < 0 && r.category.toLowerCase().indexOf(q) < 0)) continue;
    out.push(r);
  }
  var key = sortKey;
  out.sort(function (a, b) {
    var va, vb;
    if (key === 'score') { va = liveScore(a); vb = liveScore(b); }
    else if (key === 'name') { va = a.name; vb = b.name; }
    else if (key === 'category') { va = a.category; vb = b.category; }
    else if (key === 'tvl') { va = a.tvl_usd; vb = b.tvl_usd; }
    else if (key === 'chg') { va = a.change_7d === null ? -1e9 : a.change_7d; vb = b.change_7d === null ? -1e9 : b.change_7d; }
    else if (key === 'fdv') { va = a.scenarios.base; vb = b.scenarios.base; }
    else if (key === 'tge') { va = a.tge_readiness; vb = b.tge_readiness; }
    else { va = a.rank; vb = b.rank; }
    var c = va < vb ? -1 : va > vb ? 1 : (a.slug < b.slug ? -1 : 1);
    return sortDir * c;
  });
  return out;
}
/* ---- scatter ---- */
function tickLabel(t) {
  if (t >= 9) return '$1B';
  if (t === 8) return '$100M';
  if (t === 7) return '$10M';
  if (t === 6) return '$1M';
  if (t === 5) return '$100K';
  return '$10K';
}
function scatterSVG(rows) {
  var W = 430, H = 300, L = 46, Rm = 14, T = 12, B = 28;
  var logs = [];
  for (var i = 0; i < rows.length; i++) logs.push(Math.log10(rows[i].scenarios.base));
  logs.sort(function (a, b) { return a - b; });
  var lo = Math.floor(logs[0] * 10) / 10, hi = Math.ceil(logs[logs.length - 1] * 10) / 10;
  function X(v) { return L + (Math.log10(v) - lo) / (hi - lo) * (W - L - Rm); }
  function Y(s) { return T + (1 - s) * (H - T - B); }
  var s = '<svg viewBox="0 0 ' + W + ' ' + H + '" class="scatter" role="img" aria-label="Alpha Quadrant scatter">';
  for (var t = Math.ceil(lo); t <= Math.floor(hi); t++) {
    var gx = X(Math.pow(10, t));
    s += '<line x1="' + gx.toFixed(1) + '" y1="' + T + '" x2="' + gx.toFixed(1) + '" y2="' + (H - B) + '" class="grid"/>';
    s += '<text x="' + gx.toFixed(1) + '" y="' + (H - 8) + '" class="ax">' + tickLabel(t) + '</text>';
  }
  var yt = [0, 0.25, 0.5, 0.75, 1];
  for (var j = 0; j < yt.length; j++) {
    var gy = Y(yt[j]);
    s += '<line x1="' + L + '" y1="' + gy.toFixed(1) + '" x2="' + (W - Rm) + '" y2="' + gy.toFixed(1) + '" class="grid"/>';
    s += '<text x="' + (L - 5) + '" y="' + (gy + 3).toFixed(1) + '" class="ax" text-anchor="end">' + yt[j].toFixed(2) + '</text>';
  }
  var bases = [];
  for (var b = 0; b < rows.length; b++) bases.push(rows[b].scenarios.base);
  bases.sort(function (a, c) { return a - c; });
  var med = bases[Math.floor(bases.length / 2)];
  s += '<line x1="' + X(med).toFixed(1) + '" y1="' + T + '" x2="' + X(med).toFixed(1) + '" y2="' + (H - B) + '" class="quad"/>';
  s += '<line x1="' + L + '" y1="' + Y(0.5).toFixed(1) + '" x2="' + (W - Rm) + '" y2="' + Y(0.5).toFixed(1) + '" class="quad"/>';
  s += '<text x="' + (W - Rm) + '" y="' + (Y(0.75) + 3).toFixed(1) + '" class="gems" text-anchor="end">GEMS</text>';
  var tp = topPick().row;
  for (var k = 0; k < rows.length; k++) {
    var r = rows[k], cx = X(r.scenarios.base), cy = Y(r.saturation_score);
    var cls = r.flag ? 'dot flag' : 'dot';
    if (tp && r.slug === tp.slug) cls += ' pick';
    s += '<circle class="' + cls + '" cx="' + cx.toFixed(1) + '" cy="' + cy.toFixed(1) + '" r="' + (tp && r.slug === tp.slug ? 4.5 : 3) + '" data-slug="' + esc(r.slug) + '"><title>' + esc(r.name) + ' · ' + money(r.scenarios.base) + ' · sat ' + r.saturation_score.toFixed(2) + '</title></circle>';
  }
  var top5 = rows.slice().sort(function (a, c) { return liveScore(c) - liveScore(a); }).slice(0, 5);
  for (var n = 0; n < top5.length; n++) {
    var t2 = top5[n], off = LABEL_OFF[t2.slug] || [8, -6, 'start'];
    s += '<text x="' + (X(t2.scenarios.base) + off[0]).toFixed(1) + '" y="' + (Y(t2.saturation_score) + off[1]).toFixed(1) + '" class="dotlab" text-anchor="' + off[2] + '">' + esc(t2.name) + '</text>';
  }
  return s + '</svg>';
}
/* ---- board ---- */
function kpiHTML() {
  var tp = topPick(), hc = hottestCategory();
  return '<section class="kpis">' +
    '<div class="kpi"><div class="kpi-l">Tokenless TVL scanned</div><div class="kpi-v num">' + money(sumTvl()) + '</div><div class="kpi-s">' + R.board_size + ' protocols · floor ' + money(R.floor_usd) + '</div></div>' +
    '<div class="kpi"><div class="kpi-l">Combined est. launch value</div><div class="kpi-v num">' + money(sumBase()) + '</div><div class="kpi-s">sum of base scenarios · model ' + esc(R.model_version) + '</div></div>' +
    '<div class="kpi"><div class="kpi-l">Hottest category</div><div class="kpi-v">' + esc(hc.name) + '</div><div class="kpi-s num">' + money(hc.value) + ' combined base FDV</div></div>' +
    '<div class="kpi"><div class="kpi-l">#1 Top pick</div><div class="kpi-v">' + esc(tp.row.name) + '</div><div class="kpi-s num">radar ' + tp.score.toFixed(2) + ' · value rank #' + tp.row.rank + '</div></div>' +
    '</section>' +
    '<div class="funnel num">Funnel: ' + R.funnel.scanned + ' scanned → ' + R.funnel.pretoken + ' pre-token → ' + R.funnel.gate_pass + ' passed gate → ' + R.funnel.watchlist + ' watchlist → ' + R.funnel.board + ' on board</div>' +
    '<div class="method"><b>How the model works:</b> peer mcap/TVL and mcap/fees multiples, winsorized P5/P95, quartiles Q25/Q50/Q75 · dual-anchor geometric mean (0.55 fees / 0.45 TVL) × K · TGE readiness from age, velocity, revenue · saturation = est. value per $1k TVL ranked on the board. Every row records no token.</div>';
}
function labHTML() {
  var w = wShare();
  function slider(id, key, label) {
    return '<label class="sl"><span>' + label + ' <b class="num" id="' + id + '-v">' + Math.round(w[key] * 100) + '%</b></span>' +
      '<input type="range" min="0" max="100" value="' + Math.round(weights[key] * 100) + '" data-w="' + key + '" id="' + id + '"></label>';
  }
  return '<div class="card lab"><h2>Methodology Lab</h2>' +
    '<p class="muted">Drag the weights — radar scores recompute live from the same formulas as the engine, and the leaderboard re-sorts. Presets live in the top bar.</p>' +
    slider('sFdv', 'fdv', 'FDV percentile') + slider('sRev', 'revenue', 'Revenue percentile') +
    slider('sTge', 'tge', 'TGE readiness') + slider('sSat', 'saturation', 'Saturation') +
    '<p class="muted small">Score = 100 × (w<sub>fdv</sub>·pct FDV + w<sub>rev</sub>·pct revenue + w<sub>tge</sub>·TGE + w<sub>sat</sub>·saturation), weights renormalized to sum 1.</p></div>';
}
function tableHTML(rows) {
  function th(key, label, cls) {
    var arrow = sortKey === key ? (sortDir === -1 ? ' ▼' : ' ▲') : '';
    return '<th data-sort="' + key + '" class="' + (cls || '') + '">' + label + arrow + '</th>';
  }
  var s = '<table><thead><tr>' + th('rank', '#') + th('name', 'Protocol') + th('category', 'Category') + th('tvl', 'TVL', 'num') + th('chg', '7d %', 'num') + th('fdv', 'Est. launch FDV', 'num') + th('score', 'Radar Score', 'num') + th('tge', 'TGE', 'num') + '</tr></thead><tbody>';
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i], sc = liveScore(r);
    s += '<tr data-slug="' + esc(r.slug) + '" class="' + (r.flag ? 'flagged' : '') + '">' +
      '<td class="num rank">' + r.rank + '</td>' +
      '<td><span class="pname">' + avatar(r.name, r.slug, 26) + '<span><b>' + esc(r.name) + '</b>' + (r.flag ? ' <span class="flagbadge" title="' + esc(r.flag.reason) + '">⚑ flagged ×' + r.flag.factor + '</span>' : '') + '<br><span class="slug">' + esc(r.slug) + '</span></span></span></td>' +
      '<td>' + esc(r.category) + '</td>' +
      '<td class="num">' + money(r.tvl_usd) + '</td>' +
      '<td class="num ' + (r.change_7d === null ? '' : r.change_7d >= 0 ? 'up' : 'dn') + '">' + chg(r.change_7d) + '</td>' +
      '<td class="num">' + money(r.scenarios.base) + '</td>' +
      '<td class="num score">' + sc.toFixed(2) + '</td>' +
      '<td class="num">' + r.tge_readiness.toFixed(0) + '</td></tr>';
  }
  return s + '</tbody></table>';
}
function boardHTML() {
  var cats = '<option value="All">All categories</option>';
  for (var i = 0; i < R.categories.length; i++) cats += '<option value="' + esc(R.categories[i]) + '"' + (F.category === R.categories[i] ? ' selected' : '') + '>' + esc(R.categories[i]) + '</option>';
  var chs = '<option value="All">All chains</option>';
  for (var j = 0; j < R.chains.length; j++) chs += '<option value="' + esc(R.chains[j]) + '"' + (F.chain === R.chains[j] ? ' selected' : '') + '>' + esc(R.chains[j]) + '</option>';
  var banner = '';
  if (F.category !== 'All' || F.chain !== 'All' || F.q) banner = '<div class="banner">Filtered view' + (F.category !== 'All' ? ' · category <b>' + esc(F.category) + '</b>' : '') + (F.chain !== 'All' ? ' · chain <b>' + esc(F.chain) + '</b>' : '') + (F.q ? ' · search “' + esc(F.q) + '”' : '') + ' <button class="mini" id="clearF">Clear</button></div>';
  return kpiHTML() +
    '<div class="boardgrid"><div class="col">' +
    '<div class="card"><h2>Alpha Quadrant</h2><p class="muted">Est. launch FDV (log) vs saturation — top-right is high value, under-farmed. Click a dot to open the protocol.</p><div id="scatter">' + scatterSVG(R.rows) + '</div></div>' +
    labHTML() +
    '</div><div class="col"><div class="card board-card"><h2>Leaderboard <span class="count num" id="count"></span></h2>' +
    banner +
    '<div class="filters">' +
    '<select id="fCat" aria-label="Category">' + cats + '</select>' +
    '<select id="fChain" aria-label="Chain">' + chs + '</select>' +
    '<input id="fMin" type="number" min="0" step="1" placeholder="Min est. FDV ($M)" value="' + (F.minFdv || '') + '">' +
    '<label class="chk"><input type="checkbox" id="fHide"' + (F.hideFlagged ? ' checked' : '') + '> hide flagged</label>' +
    '<input id="fQ" type="search" placeholder="Search name / slug" value="' + esc(F.q) + '">' +
    '</div><div id="tblwrap"></div></div></div></div>';
}
function refreshTable() {
  var rows = filteredRows();
  var w = document.getElementById('tblwrap');
  if (w) w.innerHTML = tableHTML(rows);
  var c = document.getElementById('count');
  if (c) c.textContent = '· ' + rows.length + ' of ' + R.rows.length;
}
function refreshScatter() {
  var el = document.getElementById('scatter');
  if (el) el.innerHTML = scatterSVG(R.rows);
}
function refreshKpis() {
  var v = document.getElementById('view');
  if (!v) return;
  var k = v.querySelector('.kpis');
  if (k) { var tmp = document.createElement('div'); tmp.innerHTML = kpiHTML(); var nk = tmp.querySelector('.kpis'); if (nk) k.replaceWith(nk); }
}
function applyWeights() { syncLab(); refreshTable(); refreshScatter(); refreshKpis(); }
/* ---- detail ---- */
function detailHTML(r) {
  var w = wShare(), sc = liveScore(r);
  var pb = (R.playbooks && R.playbooks[r.category]) || { action: 'Use the protocol weekly and track its points program.', difficulty: 'Medium', risks: ['Smart-contract risk'], capital_min_usd: 100 };
  var bear = estimateLaunchValue(r, 'bear'), base = estimateLaunchValue(r, 'base'), bull = estimateLaunchValue(r, 'bull');
  var m = peerMultiple(r, 'base');
  var hasFees = r.annualized_fees !== null && r.annualized_fees > 0 && r.multiples.fees !== null;
  var comps = [
    ['Est. FDV percentile', r.pct_fdv, w.fdv],
    ['Revenue percentile', r.pct_revenue, w.revenue],
    ['TGE readiness', r.tge_readiness / 100, w.tge],
    ['Saturation (under-farmed)', r.saturation_score, w.saturation]
  ];
  var bars = '';
  for (var i = 0; i < comps.length; i++) {
    var c = comps[i], contrib = c[2] * c[1] * 100;
    bars += '<div class="comp"><div class="comp-h"><span>' + c[0] + '</span><span class="num">' + (c[1] * 100).toFixed(1) + ' · w ' + Math.round(c[2] * 100) + '% · +' + contrib.toFixed(2) + '</span></div><div class="bar"><i style="width:' + (c[1] * 100).toFixed(1) + '%"></i></div></div>';
  }
  var flagBox = '';
  if (r.flag) {
    flagBox = '<div class="flagbox"><b>⚑ Credibility flag — ' + esc(r.flag.kind) + ' (×' + r.flag.factor + ')</b><p>' + esc(r.flag.reason) + '</p><p class="muted small">Source: ' + esc(r.flag.source) + '</p><p class="num">Unadjusted value ' + moneyFull(r.implied_unadjusted_usd) + ' → adjusted ' + moneyFull(r.implied_value_usd) + '</p></div>';
  }
  var peers = '';
  for (var j = 0; j < r.peers.length; j++) {
    var p = r.peers[j];
    peers += '<tr><td>' + avatar(p.name, p.slug, 22) + ' ' + esc(p.name) + '</td><td class="num">' + money(p.mcap_usd) + '</td><td class="num">' + money(p.tvl_usd) + '</td><td class="num">' + p.mult_tvl.toFixed(2) + '×</td><td class="num">' + (p.mult_fees === null ? '—' : p.mult_fees.toFixed(2) + '×') + '</td></tr>';
  }
  var steps = '';
  for (var k = 0; k < r.farm_steps.length; k++) steps += '<li><span class="box">☐</span><span>' + esc(r.farm_steps[k]) + '</span></li>';
  var pools = '';
  if (r.top_pools.length) {
    for (var n = 0; n < r.top_pools.length; n++) {
      var pl = r.top_pools[n];
      pools += '<tr><td>' + esc(pl.symbol) + '</td><td>' + esc(pl.chain) + '</td><td class="num">' + pl.apy.toFixed(1) + '%</td><td class="num">' + money(pl.tvlUsd) + '</td></tr>';
    }
    pools = '<table class="mini-t"><thead><tr><th>Pool</th><th>Chain</th><th class="num">APY</th><th class="num">TVL</th></tr></thead><tbody>' + pools + '</tbody></table>';
  } else pools = '<p class="muted">No yield pools on record.</p>';
  var risks = '';
  for (var q = 0; q < pb.risks.length; q++) risks += '<span class="tag">' + esc(pb.risks[q]) + '</span>';
  var chains = r.chains.slice(0, 8).join(' · ') + (r.chains.length > 8 ? ' +' + (r.chains.length - 8) + ' more' : '');
  var scen = [['Bear', bear, r.scenarios.bear, 'Q25'], ['Base', base, r.scenarios.base, 'Q50'], ['Bull', bull, r.scenarios.bull, 'Q75']];
  var scHtml = '';
  for (var s2 = 0; s2 < scen.length; s2++) {
    var sc2 = scen[s2];
    scHtml += '<div class="scen ' + sc2[0].toLowerCase() + '"><div class="scen-l">' + sc2[0] + ' <span class="muted">(' + sc2[3] + ' × K ' + r.k_factor + ')</span></div><div class="scen-v num">' + moneyFull(sc2[1]) + '</div><div class="muted small">engine stored ' + moneyFull(sc2[2]) + '</div></div>';
  }
  var anchorNote = hasFees
    ? 'Dual anchor: TVL × peer mcap/TVL ' + esc(m.source) + ' quartile and annualized fees × peer mcap/fees quartile, combined by geometric mean (0.55 fees / 0.45 TVL), × K (' + r.k_parts.momentum.toFixed(3) + ' momentum · ' + r.k_parts.dominance.toFixed(3) + ' dominance · ' + r.k_parts.scale.toFixed(3) + ' scale).'
    : 'TVL-only anchor: no fees on record, so the bear/bull range widens ±15%. K = ' + r.k_parts.momentum.toFixed(3) + ' momentum · ' + r.k_parts.dominance.toFixed(3) + ' dominance · ' + r.k_parts.scale.toFixed(3) + ' scale.';
  return '<button class="mini back" id="backBtn">← Back to board</button>' +
    '<div class="card dhead">' + avatar(r.name, r.slug, 52) +
    '<div class="dhead-t"><h1>' + esc(r.name) + ' <span class="muted">#' + r.rank + ' by value</span></h1>' +
    '<div class="dmeta">' + esc(r.category) + ' · ' + esc(chains) + ' · listed ' + (r.listed_at || 'unknown') + ' · ' + r.age_months + ' mo · <span class="num">' + money(r.tvl_usd) + ' TVL</span> · 7d <span class="num ' + (r.change_7d === null ? '' : r.change_7d >= 0 ? 'up' : 'dn') + '">' + chg(r.change_7d) + '</span> · confidence <b>' + esc(r.confidence) + '</b></div></div>' +
    '<div class="dscore"><div class="kpi-l">Radar score</div><div class="kpi-v num">' + sc.toFixed(2) + '</div><div class="kpi-s">TGE ' + r.tge_readiness.toFixed(0) + ' · ' + money(r.est_value_per_1k) + ' per $1k TVL</div></div></div>' +
    flagBox +
    '<div class="dgrid"><div class="col">' +
    '<div class="card"><h2>Score breakdown <span class="muted small">— weights: ' + preset + '</span></h2><div class="comps">' + bars + '</div>' +
    '<p class="muted small">Σ contributions = <b class="num">' + sc.toFixed(2) + '</b> · TGE readiness recomputed live: <b class="num">' + tgeReadiness(r).toFixed(2) + '</b> (stored ' + r.tge_readiness.toFixed(2) + ', coverage ' + r.tge_coverage + ')</p></div>' +
    '<div class="card"><h2>Launch scenarios — recomputed live</h2><div class="scens">' + scHtml + '</div>' +
    '<p class="muted small">' + anchorNote + '</p></div>' +
    '<div class="card"><h2>Tokenized peers</h2><table class="mini-t"><thead><tr><th>Peer</th><th class="num">Mcap</th><th class="num">TVL</th><th class="num">mcap/TVL</th><th class="num">mcap/Fees</th></tr></thead><tbody>' + peers + '</tbody></table>' +
    '<p class="muted small">Multiples use mcap/TVL (market cap, not FDV) — peers are already tokenized.</p></div>' +
    '</div><div class="col">' +
    '<div class="card"><h2>Farming checklist</h2><ol class="steps">' + steps + '</ol></div>' +
    '<div class="card"><h2>Top pools</h2>' + pools + '</div>' +
    '<div class="card"><h2>Playbook — ' + esc(r.category) + '</h2><p>' + esc(pb.action) + '</p><p class="muted">Difficulty <b>' + esc(pb.difficulty) + '</b> · min. capital <b class="num">' + money(pb.capital_min_usd) + '</b></p><div class="tags">' + risks + '</div>' +
    '<p class="muted small">' + esc(R.raises_note) + '</p></div>' +
    '</div></div>';
}
/* ---- routing / init ---- */
function params() {
  var q = {};
  var s = window.location.search.replace(/^\?/, '');
  if (!s) return q;
  var parts = s.split('&');
  for (var i = 0; i < parts.length; i++) {
    var kv = parts[i].split('=');
    q[decodeURIComponent(kv[0])] = kv.length > 1 ? decodeURIComponent(kv[1]) : '';
  }
  return q;
}
function go(url) { window.history.pushState(null, '', url); route(); }
function route() {
  var p = params(), v = document.getElementById('view');
  if (!v) return;
  if (p.view === 'detail' && p.slug) {
    var row = null;
    for (var i = 0; i < R.rows.length; i++) if (R.rows[i].slug === p.slug) row = R.rows[i];
    if (row) {
      v.innerHTML = detailHTML(row);
      var b = document.getElementById('backBtn');
      if (b) b.addEventListener('click', function () { go('?view=board'); });
      return;
    }
  }
  if (p.view === 'filtered') {
    if (p.category) F.category = p.category;
    if (p.chain) F.chain = p.chain;
    if (p.preset && R.presets[p.preset]) { preset = p.preset; weights = R.presets[p.preset]; }
  }
  v.innerHTML = boardHTML();
  bindBoard();
  refreshTable();
  refreshScatter();
}
function bindBoard() {
  var v = document.getElementById('view');
  var tbl = document.getElementById('tblwrap');
  if (tbl) tbl.addEventListener('click', function (e) {
    var th = e.target.closest('th[data-sort]');
    if (th) {
      var k = th.getAttribute('data-sort');
      if (sortKey === k) sortDir = -sortDir; else { sortKey = k; sortDir = k === 'name' || k === 'category' ? 1 : -1; }
      refreshTable();
      return;
    }
    var tr = e.target.closest('tr[data-slug]');
    if (tr) go('?view=detail&slug=' + encodeURIComponent(tr.getAttribute('data-slug')));
  });
  var sc = document.getElementById('scatter');
  if (sc) sc.addEventListener('click', function (e) {
    var c = e.target.closest('[data-slug]');
    if (c) go('?view=detail&slug=' + encodeURIComponent(c.getAttribute('data-slug')));
  });
  var cat = document.getElementById('fCat');
  if (cat) cat.addEventListener('change', function () { F.category = this.value; refreshTable(); });
  var ch = document.getElementById('fChain');
  if (ch) ch.addEventListener('change', function () { F.chain = this.value; refreshTable(); });
  var mn = document.getElementById('fMin');
  if (mn) mn.addEventListener('input', function () { F.minFdv = parseFloat(this.value) || 0; refreshTable(); });
  var hd = document.getElementById('fHide');
  if (hd) hd.addEventListener('change', function () { F.hideFlagged = this.checked; refreshTable(); });
  var qq = document.getElementById('fQ');
  if (qq) qq.addEventListener('input', function () { F.q = this.value; refreshTable(); });
  var cl = document.getElementById('clearF');
  if (cl) cl.addEventListener('click', function () { F = { category: 'All', chain: 'All', minFdv: 0, hideFlagged: false, q: '' }; route(); });
  var sls = v.querySelectorAll('input[data-w]');
  for (var j = 0; j < sls.length; j++) sls[j].addEventListener('input', function () {
    preset = 'custom'; weights[this.getAttribute('data-w')] = parseFloat(this.value) / 100;
    applyWeights();
  });
}
function syncLab() {
  var w = wShare();
  var ids = { fdv: 'sFdv', revenue: 'sRev', tge: 'sTge', saturation: 'sSat' };
  for (var k in ids) {
    var el = document.getElementById(ids[k]), lab = document.getElementById(ids[k] + '-v');
    if (el) el.value = Math.round(weights[k] * 100);
    if (lab) lab.textContent = Math.round(w[k] * 100) + '%';
  }
  var btns = document.querySelectorAll('[data-preset]');
  for (var i = 0; i < btns.length; i++) btns[i].classList.toggle('on', btns[i].getAttribute('data-preset') === preset);
}
function setPreset(p) {
  preset = p; weights = R.presets[p] || weights;
  syncLab(); refreshTable(); refreshScatter(); refreshKpis();
}
function init() {
  R = window.RADAR;
  if (!R) { document.getElementById('view').innerHTML = '<p class="muted">No radar data loaded.</p>'; return; }
  weights = R.presets.balanced;
  var hdr = document.querySelector('header');
  var btns = hdr ? hdr.querySelectorAll('[data-preset]') : [];
  for (var i = 0; i < btns.length; i++) btns[i].addEventListener('click', function () { setPreset(this.getAttribute('data-preset')); });
  window.addEventListener('popstate', route);
  route();
}
if (typeof document !== 'undefined') { init(); }
