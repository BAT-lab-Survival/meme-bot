// Stage 1: a tiny private web server that shows live Solana meme coin data.
// It only listens on 127.0.0.1, so only this laptop can open it.
// Data comes from the free GeckoTerminal public API (no key, no payment).

const http = require('http');
const fs = require('fs');
const path = require('path');
const checks = require('./checks');

const PORT = Number(process.env.PORT) || 3000;
const HOST = '127.0.0.1';
const API = 'https://api.geckoterminal.com/api/v2/networks/solana';
const CACHE_MS = 20_000; // reuse data for 20s to stay well under the free rate limit

const PAGE_2_3_CACHE_MS = 90_000;
const cache = {}; // view -> { time, data }
const pageCache = {}; // "view:page" -> { time, json }

async function getJson(url, retry = true) {
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (res.status === 429 && retry) {
    // "Too many requests" — wait a few seconds and try once more.
    await new Promise((r) => setTimeout(r, 4000));
    return getJson(url, false);
  }
  if (!res.ok) throw new Error(`GeckoTerminal answered ${res.status}`);
  return res.json();
}

// Turn GeckoTerminal's format into simple rows for the page.
function simplify(json) {
  const tokens = {};
  for (const inc of json.included || []) {
    if (inc.type === 'token') tokens[inc.id] = inc.attributes;
  }
  return (json.data || []).map((p) => {
    const a = p.attributes;
    const baseId = p.relationships?.base_token?.data?.id;
    const base = tokens[baseId] || {};
    const num = (v) => (v == null ? null : Number(v));
    return {
      pool: a.address,
      token: base.address || (baseId || '').replace('solana_', ''),
      symbol: base.symbol || (a.name || '').split(' / ')[0],
      name: base.name || a.name,
      pair: a.name,
      dex: p.relationships?.dex?.data?.id || '',
      priceUsd: num(a.base_token_price_usd),
      change5m: num(a.price_change_percentage?.m5),
      change1h: num(a.price_change_percentage?.h1),
      volume5m: num(a.volume_usd?.m5),
      volume1h: num(a.volume_usd?.h1),
      volume24h: num(a.volume_usd?.h24),
      liquidityUsd: num(a.reserve_in_usd),
      fdvUsd: num(a.fdv_usd),
      buys1h: a.transactions?.h1?.buys ?? 0,
      sells1h: a.transactions?.h1?.sells ?? 0,
      createdAt: a.pool_created_at,
    };
  });
}

async function getPools(view) {
  const hit = cache[view];
  if (hit && Date.now() - hit.time < CACHE_MS) return hit.data;

  const kind = view === 'trending' ? 'trending_pools' : 'new_pools';
  // GeckoTerminal's free service has a small request allowance, so page 1 (where
  // the newest tokens appear) is refreshed often and pages 2-3 less often.
  // If a page is refused, its last good copy is used instead.
  const results = [];
  let lastErr = null;
  for (const pg of [1, 2, 3]) {
    const key = `${view}:${pg}`;
    const saved = pageCache[key];
    const maxAge = pg === 1 ? CACHE_MS : PAGE_2_3_CACHE_MS;
    if (saved && Date.now() - saved.time < maxAge) { results.push(saved.json); continue; }
    try {
      const json = await getJson(`${API}/${kind}?page=${pg}&include=base_token,dex`);
      pageCache[key] = { time: Date.now(), json };
      results.push(json);
      await new Promise((r) => setTimeout(r, 1200));
    } catch (err) {
      lastErr = err;
      if (saved) results.push(saved.json);
    }
  }
  if (!results.length) throw lastErr;
  const seen = new Set();
  const rows = results.flatMap(simplify).filter((r) => !seen.has(r.pool) && seen.add(r.pool));
  const data = { updatedAt: new Date().toISOString(), rows };
  cache[view] = { time: Date.now(), data };
  return data;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}`);
  if (url.pathname === '/api/pools') {
    try {
      const view = url.searchParams.get('view') === 'trending' ? 'trending' : 'new';
      const data = await getPools(view);
      checks.track(data.rows);
      const hidden = [];
      const rows = [];
      for (const r of data.rows) {
        const why = checks.nonMemeReason(r);
        if (why) hidden.push({ symbol: r.symbol, why });
        else rows.push({ ...r, safety: checks.judge(r) });
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...data, rows, hidden, settings: checks.getSettings() }));
    } catch (err) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    fs.createReadStream(path.join(__dirname, 'public', 'index.html')).pipe(res);
    return;
  }
  res.writeHead(404);
  res.end('Not found');
});

checks.start();

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  Meme coin dashboard is running.');
  console.log(`  Open this in your browser:  http://localhost:${PORT}`);
  console.log('  To stop it, click this window and press Ctrl + C.');
  console.log('');
});
