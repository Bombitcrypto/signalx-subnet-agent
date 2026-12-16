import './style.css';
import { initVisuals } from './visual';

// ---------------------------------------------------------------------------
// SignalX Subnet Agent — autonomous Bittensor subnet monitoring.
// Data sources (both public, no API key):
//   1. Subtensor Finney JSON-RPC: https://entrypoint-finney.opentensor.ai:443
//      (CORS: access-control-allow-origin: * — verified 2026-12-16)
//      Storage keys = twox128("SubtensorModule") ++ twox128(item) ++ netuid
//      (Identity hasher: netuid as u16 little-endian). Prefixes below were
//      verified live against finney on 2026-12-16.
//   2. CoinGecko public simple/price for TAO/USD (cached 60s, errors shown).
// Nothing is simulated: failed requests surface as real errors in the UI.
// ---------------------------------------------------------------------------

// Endpoint overrides for self-hosting / local relays: ?rpc=<url>&price=<url>
const QUERY = new URLSearchParams(location.search);
const RPC = QUERY.get('rpc') ?? 'https://entrypoint-finney.opentensor.ai:443';
const MODULE_PREFIX = '658faa385070e074c85bf6b568cf0555'; // twox128("SubtensorModule")
const MAPS = {
  uid: 'a1048e9d244171852dfe8db314dc68ca', // SubnetworkN: u16
  tempo: '7641384bb339f3758acddfd7053d3317', // Tempo: u16
  alphaIn: '2ce12f7007574647d692ac7edf8b7a53', // SubnetAlphaIn: u64 (raw, /1e9 = alpha)
  price: '1abf1b0f4fd14f7b72ee50f9d91d5915', // SubnetMovingPrice: u128 fixed point (/1e9 = tau/alpha, indicative)
  burn: '01be1755d08418802946bca51b686325', // Burn: u64 rao (/1e9 = TAO)
  volume: '3c3226e141696000b4b239c65bc2b2b4', // SubnetVolume: u128 (raw, /1e9 = token units)
  registeredAt: '271d29b9b717ce3d8c571f1cbc180fa2', // NetworkRegisteredAt: u64 block
} as const;
const TOTAL_NETWORKS_KEY = '0x' + MODULE_PREFIX + '5f3bb7bcd0a076a48abf8c256d221721'; // u16
const TOTAL_ISSUANCE_KEY = '0x' + MODULE_PREFIX + '57c875e4cff74148e4628f264b974c80'; // u64 rao
const CG_URL = QUERY.get('price') ??
  'https://api.coingecko.com/api/v3/simple/price?ids=bittensor&vs_currencies=usd&include_24hr_change=true&include_market_cap=true';

type MapName = keyof typeof MAPS;
interface Subnet {
  netuid: number;
  uid: number | null;
  tempo: number | null;
  alphaIn: number | null; // alpha units
  volume: number | null; // token units
  price: number | null; // tau per alpha (indicative)
  burn: number | null; // TAO
  registeredAt: number | null;
  ageBlocks: number | null;
  score: number;
  breakdown: { liquidity: number; volume: number; uid: number; age: number; price: number };
  alerts: Alert[];
}
interface Alert { netuid: number; severity: 'high' | 'med' | 'info'; text: string }

const $ = (id: string) => document.getElementById(id)!;
const fmt = (n: number, d = 0) =>
  n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const compact = (n: number) =>
  n >= 1e12 ? fmt(n / 1e12, 2) + 'T' : n >= 1e9 ? fmt(n / 1e9, 2) + 'B' : n >= 1e6 ? fmt(n / 1e6, 2) + 'M' : n >= 1e3 ? fmt(n / 1e3, 1) + 'K' : fmt(n, n < 10 ? 2 : 0);
const ageLabel = (blocks: number | null) => {
  if (blocks == null) return '—';
  const days = (blocks * 12) / 86400; // ~12s block time
  if (days < 1) return fmt(days * 24, 1) + 'h';
  if (days < 365) return fmt(days, 0) + 'd';
  return fmt(days / 365, 1) + 'y';
};

// --- JSON-RPC ---------------------------------------------------------------
let rpcId = 0;
async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  const res = await fetch(RPC, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  if (!res.ok) throw new Error(`Finney RPC HTTP ${res.status} on ${method}`);
  const json = (await res.json()) as { result?: T; error?: { message?: string } };
  if (json.error) throw new Error(`Finney RPC ${method}: ${json.error.message ?? 'unknown error'}`);
  return json.result as T;
}
function decodeLE(hex: string | null): bigint | null {
  if (!hex) return null;
  const bytes = hex.replace('0x', '');
  let v = 0n;
  for (let i = bytes.length - 2; i >= 0; i -= 2) v = (v << 8n) | BigInt(parseInt(bytes.slice(i, i + 2), 16));
  return v;
}
async function fetchMap(name: MapName): Promise<Map<number, bigint>> {
  const prefix = '0x' + MODULE_PREFIX + MAPS[name];
  const keys = await rpc<string[]>('state_getKeysPaged', [prefix, 300, null]);
  const out = new Map<number, bigint>();
  for (let i = 0; i < keys.length; i += 200) {
    const chunk = keys.slice(i, i + 200);
    const res = await rpc<Array<{ changes: Array<[string, string | null]> }>>('state_queryStorageAt', [chunk]);
    for (const [key, value] of res[0]?.changes ?? []) {
      const netuidHex = key.slice(-4); // u16 little-endian
      const netuid = parseInt(netuidHex.slice(2, 4) + netuidHex.slice(0, 2), 16);
      const v = decodeLE(value);
      if (v != null) out.set(netuid, v);
    }
  }
  return out;
}

// --- Agent state --------------------------------------------------------------
let subnets: Subnet[] = [];
let blockHeight: number | null = null;
let totalNetworks: number | null = null;
let issuanceTao: number | null = null;
let taoPrice: { usd: number; change24h: number; mcap: number; at: number } | null = null;
let scans = 0;
let failures = 0;
let autoRefresh = true;
let chartMetric: 'score' | 'volume' = 'score';
let sortKey: keyof Subnet = 'score';
let sortDir = -1;
let selected: number | null = null;
const watchlist = new Set<number>(JSON.parse(localStorage.getItem('sx-subnet-watchlist') ?? '[]') as number[]);

function saveWatchlist() {
  localStorage.setItem('sx-subnet-watchlist', JSON.stringify([...watchlist]));
  $('countSkip').textContent = String(watchlist.size).padStart(2, '0');
}

// --- Activity log ---------------------------------------------------------------
function addLog(level: string, msg: string) {
  const log = $('log');
  const row = document.createElement('div');
  row.className = 'log-row';
  row.dataset.level = level;
  const t = document.createElement('time');
  t.textContent = new Date().toLocaleTimeString('en-GB', { hour12: false });
  const l = document.createElement('strong');
  l.textContent = level;
  const m = document.createElement('span');
  m.textContent = msg;
  row.append(t, l, m);
  log.prepend(row);
  while (log.children.length > 60) log.lastElementChild?.remove();
}

// --- Scoring ---------------------------------------------------------------------
// Health score (0-100), shown verbatim in the UI:
//   35 * log-liquidity (alpha-in, min-max normalised in log10 across subnets)
// + 25 * log-volume    (same normalisation; zero volume = 0)
// + 20 * UID fullness  (uid / 256, capped at 1)
// + 10 * log-age       (log10(ageBlocks+1) / log10(2_160_000), capped — ~300 days)
// + 10 * price signal  (moving price / 0.05 tau, capped)
function scoreAll(list: Subnet[]) {
  const scored = list.filter((s) => s.netuid !== 0);
  const logRange = (vals: Array<number | null>) => {
    const logs = vals.filter((v): v is number => v != null && v > 0).map((v) => Math.log10(v));
    return { min: Math.min(...logs), max: Math.max(...logs) };
  };
  const liq = logRange(scored.map((s) => s.alphaIn));
  const vol = logRange(scored.map((s) => s.volume));
  const norm = (v: number | null, r: { min: number; max: number }) =>
    v == null || v <= 0 || r.max === r.min ? 0 : Math.min(1, Math.max(0, (Math.log10(v) - r.min) / (r.max - r.min)));
  for (const s of list) {
    s.breakdown = {
      liquidity: 35 * norm(s.alphaIn, liq),
      volume: 25 * norm(s.volume, vol),
      uid: 20 * Math.min(1, (s.uid ?? 0) / 256),
      age: 10 * Math.min(1, Math.log10((s.ageBlocks ?? 0) + 1) / Math.log10(2_160_000)),
      price: 10 * Math.min(1, (s.price ?? 0) / 0.05),
    };
    s.score = Math.round(
      (s.breakdown.liquidity + s.breakdown.volume + s.breakdown.uid + s.breakdown.age + s.breakdown.price) * 10,
    ) / 10;
  }
}

function detectAlerts(list: Subnet[]): Alert[] {
  const alerts: Alert[] = [];
  for (const s of list) {
    s.alerts = [];
    if (s.netuid === 0) continue;
    const push = (severity: Alert['severity'], text: string) => {
      const a = { netuid: s.netuid, severity, text };
      s.alerts.push(a);
      alerts.push(a);
    };
    if (s.uid != null && s.uid < 64) push('high', `SN${s.netuid}: only ${s.uid} UIDs registered (below 64)`);
    else if (s.uid != null && s.uid < 192) push('med', `SN${s.netuid}: UID count ${s.uid} below typical 256`);
    if (s.volume === 0) push('high', `SN${s.netuid}: zero recorded volume`);
    if (s.ageBlocks != null && s.ageBlocks < 7200)
      push('info', `SN${s.netuid}: brand new subnet — registered ${fmt(s.ageBlocks)} blocks ago (~${ageLabel(s.ageBlocks)})`);
    else if (s.ageBlocks != null && s.ageBlocks < 50400)
      push('info', `SN${s.netuid}: young subnet, age ~${ageLabel(s.ageBlocks)}`);
    if (s.price == null) push('med', `SN${s.netuid}: no moving price in storage`);
    if (s.tempo != null && s.tempo > 1000) push('med', `SN${s.netuid}: unusual tempo ${fmt(s.tempo)} blocks`);
  }
  const order = { high: 0, med: 1, info: 2 };
  return alerts.sort((a, b) => order[a.severity] - order[b.severity] || a.netuid - b.netuid);
}

// --- Data fetch --------------------------------------------------------------------
async function fetchPrice() {
  const cached = localStorage.getItem('sx-tao-price');
  if (cached) {
    const c = JSON.parse(cached) as typeof taoPrice;
    if (c && Date.now() - c.at < 60_000) { taoPrice = c; return; }
  }
  const res = await fetch(CG_URL);
  if (!res.ok) throw new Error(`CoinGecko HTTP ${res.status}${res.status === 429 ? ' (rate limited — showing last cached price if any)' : ''}`);
  const json = (await res.json()) as { bittensor?: { usd: number; usd_24h_change: number; usd_market_cap: number } };
  if (!json.bittensor) throw new Error('CoinGecko returned no bittensor price');
  taoPrice = { usd: json.bittensor.usd, change24h: json.bittensor.usd_24h_change, mcap: json.bittensor.usd_market_cap, at: Date.now() };
  localStorage.setItem('sx-tao-price', JSON.stringify(taoPrice));
}

async function scan(reason: string) {
  const started = performance.now();
  $('scanStatus').textContent = `Scanning (${reason})…`;
  $('routeStatus').textContent = 'Reading SubtensorModule storage from Finney…';
  $('networkMap').classList.add('active');
  try {
    const [header, totalNetHex, issuanceHex, ...maps] = await Promise.all([
      rpc<{ number: string }>('chain_getHeader', []),
      rpc<string | null>('state_getStorage', [TOTAL_NETWORKS_KEY]),
      rpc<string | null>('state_getStorage', [TOTAL_ISSUANCE_KEY]),
      ...((Object.keys(MAPS) as MapName[]).map((name) => fetchMap(name))),
    ]);
    blockHeight = parseInt(header.number, 16);
    totalNetworks = Number(decodeLE(totalNetHex) ?? 0n);
    issuanceTao = Number(decodeLE(issuanceHex) ?? 0n) / 1e9;
    const byName = Object.fromEntries((Object.keys(MAPS) as MapName[]).map((n, i) => [n, maps[i]])) as Record<MapName, Map<number, bigint>>;
    const netuids = new Set<number>();
    for (const m of Object.values(byName)) for (const k of m.keys()) netuids.add(k);
    subnets = [...netuids].sort((a, b) => a - b).map((netuid) => {
      const get = (name: MapName, scale = 1) => {
        const v = byName[name].get(netuid);
        return v == null ? null : Number(v) / scale;
      };
      const registeredAt = get('registeredAt');
      return {
        netuid,
        uid: get('uid'),
        tempo: get('tempo'),
        alphaIn: get('alphaIn', 1e9),
        volume: get('volume', 1e9),
        price: get('price', 1e9),
        burn: get('burn', 1e9),
        registeredAt,
        ageBlocks: registeredAt != null && blockHeight != null ? Math.max(0, blockHeight - registeredAt) : null,
        score: 0,
        breakdown: { liquidity: 0, volume: 0, uid: 0, age: 0, price: 0 },
        alerts: [],
      };
    });
    scoreAll(subnets);
    const alerts = detectAlerts(subnets);
    scans++;
    $('countStart').textContent = String(scans).padStart(2, '0');
    $('countOK').textContent = String(subnets.filter((s) => s.netuid !== 0).length);
    $('countError').textContent = String(alerts.length);
    const ms = Math.round(performance.now() - started);
    $('scanStatus').textContent = `Last scan ${new Date().toLocaleTimeString('en-GB', { hour12: false })} · ${ms} ms`;
    $('routeStatus').textContent = `Finney block ${fmt(blockHeight)} · ${subnets.length} subnets read · ${alerts.length} alerts`;
    $('sideStatus').textContent = 'Finney RPC connected';
    $('topStatus').textContent = 'Live';
    $('sideDot').classList.add('good');
    $('topDot').classList.add('good');
    $('routeDot').classList.add('good');
    addLog('OK', `Scan #${scans} (${reason}): block ${fmt(blockHeight)}, ${subnets.length} subnets, ${alerts.length} alerts, ${ms} ms`);
    render();
  } catch (err) {
    failures++;
    const msg = err instanceof Error ? err.message : String(err);
    $('scanStatus').textContent = 'Scan failed — see log';
    $('routeStatus').textContent = 'Error: ' + msg;
    $('sideStatus').textContent = 'Finney RPC error';
    $('topStatus').textContent = 'Error';
    $('sideDot').classList.remove('good');
    $('topDot').classList.remove('good');
    addLog('ERROR', `Scan failed (${reason}): ${msg}`);
    $('tableNote').innerHTML = `<span class="err">Live data unavailable: ${msg}. Retrying on the next cycle — no numbers are faked.</span>`;
  } finally {
    $('networkMap').classList.remove('active');
  }
  // Price is independent: a CoinGecko failure must not blank chain data.
  try {
    await fetchPrice();
    renderMetrics();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    addLog('ERROR', `TAO price: ${msg}`);
    if (!taoPrice) $('mPrice').textContent = 'Unavailable';
  }
}

async function pollBlock() {
  try {
    const header = await rpc<{ number: string }>('chain_getHeader', []);
    blockHeight = parseInt(header.number, 16);
    $('mBlock').textContent = fmt(blockHeight);
  } catch (err) {
    addLog('ERROR', `Block poll: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// --- Rendering -----------------------------------------------------------------------
function renderMetrics() {
  if (blockHeight != null) $('mBlock').textContent = fmt(blockHeight);
  if (totalNetworks != null) $('mSubnets').textContent = fmt(totalNetworks);
  if (issuanceTao != null) $('mIssuance').textContent = fmt(issuanceTao) + ' τ';
  if (taoPrice) {
    const up = taoPrice.change24h >= 0;
    $('mPrice').innerHTML =
      `$${fmt(taoPrice.usd, 2)} <span class="sub${up ? '' : ' down'}">${up ? '▲' : '▼'} ${fmt(Math.abs(taoPrice.change24h), 2)}%</span>` +
      `<div style="font-size:10px;color:#929aa5;font-weight:500">mcap $${compact(taoPrice.mcap)}</div>`;
  }
}

function scorePill(s: Subnet) {
  const cls = s.score >= 70 ? 'hi' : s.score < 40 ? 'lo' : '';
  return `<span class="scorepill ${cls}">${s.score.toFixed(1)}</span>`;
}

function render() {
  renderMetrics();
  const ranked = subnets.filter((s) => s.netuid !== 0).sort((a, b) => b.score - a.score);
  $('rankList').innerHTML = ranked.slice(0, 10).map((s, i) =>
    `<div class="rankrow" data-netuid="${s.netuid}"><span class="ranknum">#${i + 1}</span><b>SN${s.netuid}</b>` +
    `<span class="bar"><i style="width:${s.score}%"></i></span><span>${s.score.toFixed(1)}</span></div>`).join('');
  renderChart(ranked);
  renderTable();
  const alerts = subnets.flatMap((s) => s.alerts);
  const order = { high: 0, med: 1, info: 2 };
  alerts.sort((a, b) => order[a.severity] - order[b.severity] || a.netuid - b.netuid);
  $('alertList').innerHTML = alerts.length
    ? alerts.slice(0, 30).map((a) =>
        `<div class="alertrow" data-netuid="${a.netuid}"><span class="sev ${a.severity}">${a.severity.toUpperCase()}</span><span>${a.text}</span></div>`).join('') +
      (alerts.length > 30 ? `<p class="empty">…and ${alerts.length - 30} more (see table filter “With alerts”).</p>` : '')
    : '<p class="empty">No anomalies detected in the latest scan.</p>';
  renderWatchlist();
  if (selected != null) renderDetail(selected);
  document.querySelectorAll<HTMLElement>('[data-netuid]').forEach((el) =>
    el.addEventListener('click', () => selectSubnet(Number(el.dataset.netuid))));
}

function renderChart(ranked: Subnet[]) {
  const top = [...ranked].sort((a, b) =>
    chartMetric === 'score' ? b.score - a.score : (b.volume ?? 0) - (a.volume ?? 0)).slice(0, 10);
  const max = Math.max(...top.map((s) => (chartMetric === 'score' ? s.score : s.volume ?? 0)), 1);
  const W = 640, rowH = 34, H = top.length * rowH + 10, labelW = 64, valW = 92;
  const bars = top.map((s, i) => {
    const v = chartMetric === 'score' ? s.score : s.volume ?? 0;
    const w = Math.max(2, ((W - labelW - valW) * v) / max);
    const y = 8 + i * rowH;
    return `<g data-netuid="${s.netuid}" style="cursor:pointer"><text x="0" y="${y + 16}" fill="#d6d9de" font-size="12" font-weight="700">SN${s.netuid}</text>` +
      `<rect x="${labelW}" y="${y}" width="${w}" height="20" rx="4" fill="url(#goldGrad)"/>` +
      `<text x="${labelW + w + 8}" y="${y + 15}" fill="#f0b90b" font-size="12" font-weight="700">${chartMetric === 'score' ? v.toFixed(1) : compact(v)}</text></g>`;
  }).join('');
  $('chart').innerHTML =
    `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Top 10 subnets by ${chartMetric}">` +
    `<defs><linearGradient id="goldGrad" x1="0" x2="1"><stop offset="0" stop-color="#b47a09"/><stop offset="1" stop-color="#f8cb42"/></linearGradient></defs>${bars}</svg>`;
}

function renderTable() {
  const q = ($('search') as HTMLInputElement).value.trim();
  const filter = ($('filter') as HTMLSelectElement).value;
  let rows = [...subnets];
  if (q) rows = rows.filter((s) => String(s.netuid).includes(q));
  if (filter === 'watch') rows = rows.filter((s) => watchlist.has(s.netuid));
  if (filter === 'alerts') rows = rows.filter((s) => s.alerts.length > 0);
  if (filter === 'new') rows = rows.filter((s) => s.ageBlocks != null && s.ageBlocks < 50400);
  if (filter === 'top') rows = rows.filter((s) => s.netuid !== 0).sort((a, b) => b.score - a.score).slice(0, 25);
  rows.sort((a, b) => {
    const av = (a[sortKey] as number | null) ?? -Infinity;
    const bv = (b[sortKey] as number | null) ?? -Infinity;
    return (av - bv) * sortDir;
  });
  $('tbody').innerHTML = rows.length ? rows.map((s) => {
    const badges =
      (s.netuid === 0 ? '<span class="badge">ROOT</span>' : '') +
      (s.ageBlocks != null && s.ageBlocks < 50400 && s.netuid !== 0 ? '<span class="badge new">NEW</span>' : '') +
      (s.alerts.length ? `<span class="badge alert">${s.alerts.length} ALERT${s.alerts.length > 1 ? 'S' : ''}</span>` : '');
    return `<tr data-netuid="${s.netuid}" class="${selected === s.netuid ? 'selected' : ''}">` +
      `<td><b>SN${s.netuid}</b>${badges}</td><td>${scorePill(s)}</td>` +
      `<td>${s.uid ?? '—'}</td><td>${s.tempo != null ? fmt(s.tempo) : '—'}</td>` +
      `<td>${s.alphaIn != null ? compact(s.alphaIn) : '—'}</td>` +
      `<td>${s.volume != null ? compact(s.volume) : '—'}</td>` +
      `<td>${s.price != null ? s.price.toFixed(4) : '—'}</td>` +
      `<td>${s.burn != null ? fmt(s.burn, 4) : '—'}</td>` +
      `<td>${ageLabel(s.ageBlocks)}</td>` +
      `<td><button class="star ${watchlist.has(s.netuid) ? 'on' : ''}" data-star="${s.netuid}" aria-label="Watch SN${s.netuid}">${watchlist.has(s.netuid) ? '★' : '☆'}</button></td></tr>`;
  }).join('') : '<tr><td colspan="10" class="empty">No subnets match this filter.</td></tr>';
  $('tableMeta').textContent = `${rows.length} of ${subnets.length} subnets · block ${blockHeight != null ? fmt(blockHeight) : '—'} · click a row for detail`;
  document.querySelectorAll<HTMLElement>('[data-star]').forEach((el) =>
    el.addEventListener('click', (e) => { e.stopPropagation(); toggleWatch(Number(el.dataset.star)); }));
}

function renderWatchlist() {
  const watched = subnets.filter((s) => watchlist.has(s.netuid)).sort((a, b) => b.score - a.score);
  $('watchList').innerHTML = watched.length
    ? watched.map((s) =>
        `<div class="rankrow" data-netuid="${s.netuid}"><span class="ranknum">★</span><b>SN${s.netuid}</b>` +
        `<span class="bar"><i style="width:${s.score}%"></i></span><span>${s.score.toFixed(1)}</span></div>`).join('')
    : '<p class="empty">No subnets watched yet — tap ★ in the table.</p>';
  saveWatchlist();
}

function toggleWatch(netuid: number) {
  if (watchlist.has(netuid)) { watchlist.delete(netuid); addLog('INFO', `Removed SN${netuid} from watchlist`); }
  else { watchlist.add(netuid); addLog('INFO', `Watching SN${netuid}`); }
  render();
}

function selectSubnet(netuid: number) {
  selected = netuid;
  renderTable();
  renderDetail(netuid);
  $('detail').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function renderDetail(netuid: number) {
  const s = subnets.find((x) => x.netuid === netuid);
  if (!s) return;
  $('detail').style.display = '';
  $('detailTitle').textContent = `Subnet SN${s.netuid}${s.netuid === 0 ? ' (root)' : ''} — health ${s.score.toFixed(1)} / 100`;
  const cell = (label: string, value: string) =>
    `<div class="result"><div class="result-top">${label}</div><div class="value">${value}</div></div>`;
  $('detailGrid').innerHTML =
    cell('UID COUNT', s.uid != null ? fmt(s.uid) : '—') +
    cell('TEMPO (BLOCKS)', s.tempo != null ? fmt(s.tempo) : '—') +
    cell('α-IN (ALPHA)', s.alphaIn != null ? fmt(s.alphaIn) : '—') +
    cell('VOLUME (UNITS)', s.volume != null ? fmt(s.volume) : '—') +
    cell('MOVING PRICE τ/α', s.price != null ? s.price.toFixed(6) : '—') +
    cell('BURN (TAO)', s.burn != null ? fmt(s.burn, 6) : '—') +
    cell('REGISTERED AT BLOCK', s.registeredAt != null ? fmt(s.registeredAt) : '—') +
    cell('AGE', s.ageBlocks != null ? `${fmt(s.ageBlocks)} blocks (~${ageLabel(s.ageBlocks)})` : '—');
  const part = (label: string, v: number, max: number) =>
    `<div class="row"><span>${label}</span><span class="bar"><i style="width:${(v / max) * 100}%"></i></span><span>${v.toFixed(1)} / ${max}</span></div>`;
  $('detailBreakdown').innerHTML =
    part('Liquidity (α-in)', s.breakdown.liquidity, 35) +
    part('Volume', s.breakdown.volume, 25) +
    part('UID fullness', s.breakdown.uid, 20) +
    part('Age / maturity', s.breakdown.age, 10) +
    part('Price signal', s.breakdown.price, 10);
  $('detailAlerts').innerHTML = s.alerts.length
    ? s.alerts.map((a) => `<div class="alertrow"><span class="sev ${a.severity}">${a.severity.toUpperCase()}</span><span>${a.text}</span></div>`).join('')
    : '<p class="empty">No alerts for this subnet.</p>';
  $('detailWatch').textContent = watchlist.has(s.netuid) ? `Remove SN${s.netuid} from watchlist` : `Add SN${s.netuid} to watchlist`;
  $('detailWatch').onclick = () => toggleWatch(s.netuid);
}

// --- Export ----------------------------------------------------------------------------
function exportReport() {
  const report = {
    agent: 'SignalX Subnet Agent',
    generatedAt: new Date().toISOString(),
    sources: { chain: RPC, price: 'CoinGecko public API' },
    blockHeight,
    totalNetworks,
    totalIssuanceTao: issuanceTao,
    taoPrice,
    scoringFormula:
      '35*log-liquidity(alphaIn) + 25*log-volume + 20*min(uid/256,1) + 10*log-age + 10*min(price/0.05,1); log terms min-max normalised; SN0 excluded from ranking',
    watchlist: [...watchlist],
    subnets: subnets.map((s) => ({ ...s, alerts: s.alerts.map((a) => a.text) })),
  };
  const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `signalx-subnet-report-block-${blockHeight ?? 'unknown'}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
  addLog('OK', `Exported JSON report (${subnets.length} subnets, block ${blockHeight ?? '—'})`);
}

// --- Wiring -------------------------------------------------------------------------------
initVisuals();
saveWatchlist();
addLog('INFO', 'Agent initialised — connecting to Finney RPC');
$('scanNow').addEventListener('click', () => void scan('manual'));
$('exportBtn').addEventListener('click', exportReport);
$('search').addEventListener('input', renderTable);
$('filter').addEventListener('change', renderTable);
$('clearLog').addEventListener('click', () => { $('log').replaceChildren(); addLog('INFO', 'Session log cleared'); });
$('chartScore').addEventListener('click', () => {
  chartMetric = 'score';
  $('chartScore').setAttribute('aria-pressed', 'true');
  $('chartVolume').setAttribute('aria-pressed', 'false');
  render();
});
$('chartVolume').addEventListener('click', () => {
  chartMetric = 'volume';
  $('chartVolume').setAttribute('aria-pressed', 'true');
  $('chartScore').setAttribute('aria-pressed', 'false');
  render();
});
$('autoToggle').addEventListener('click', () => {
  autoRefresh = !autoRefresh;
  $('autoToggle').textContent = `Auto-refresh 60s: ${autoRefresh ? 'ON' : 'OFF'}`;
  $('autoToggle').setAttribute('aria-pressed', String(autoRefresh));
  addLog('INFO', `Auto-refresh ${autoRefresh ? 'enabled (60s full scan)' : 'disabled'}`);
});
document.querySelectorAll<HTMLElement>('th[data-key]').forEach((th) =>
  th.addEventListener('click', () => {
    const key = th.dataset.key as keyof Subnet;
    if (sortKey === key) sortDir *= -1;
    else { sortKey = key; sortDir = key === 'netuid' ? 1 : -1; }
    renderTable();
  }));

void scan('initial').then(() => {
  const m = location.hash.match(/^#subnet-(\d+)$/);
  if (m) selectSubnet(Number(m[1]));
});
setInterval(() => { if (autoRefresh && !document.hidden) void scan('auto'); }, 60_000);
setInterval(() => { if (!document.hidden) void pollBlock(); }, 12_000);
