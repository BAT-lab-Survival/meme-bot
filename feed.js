// Live token list from the free GeckoTerminal public API (no key, no payment).
// Used by both the website and the paper-trading engine; they share one cache,
// so the engine running in the background doesn't add extra requests.

const API = 'https://api.geckoterminal.com/api/v2/networks/solana';
const CACHE_MS = 20_000; // page 1: reuse data for 20s to stay well under the free rate limit
const PAGE_2_3_CACHE_MS = 90_000;
const cache = {}; // view -> { time, data }
const pageCache = {}; // "view:page" -> { time, json }
const inFlight = {}; // view -> promise (so two callers at once share one fetch)

const net = require('./net');

// How long a page is reused before asking again. Low data mode (settings.js -> network)
// asks much less often.
function cacheTimes() {
  const c = net.cfg();
  if (!c.lowDataMode) return { first: CACHE_MS, more: PAGE_2_3_CACHE_MS };
  const l = c.lowData;
  return {
    first: Math.max(20, Number(l.tokenListSeconds) || 60) * 1000,
    more: Math.max(1.5, Number(l.morePagesMinutes) || 10) * 60_000,
  };
}

// Retries (with waits) on connection drops, "too busy" (429) and server errors are
// handled by net.js. Only 2 retries here: if GeckoTerminal is busy, the last good
// copy of the page is used instead (see fetchPools).
async function getJson(url) {
  const r = await net.request('gecko', url, { headers: { accept: 'application/json' } }, { waits: [3000, 8000] });
  if (r.status !== 200 || !r.body) throw new Error(`GeckoTerminal answered ${r.status}`);
  return r.body;
}

// Turn GeckoTerminal's format into simple rows.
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
      marketCapUsd: num(a.market_cap_usd), // often empty; then fully-diluted value is used instead
      buys5m: a.transactions?.m5?.buys ?? null,
      sells5m: a.transactions?.m5?.sells ?? null,
      buys1h: a.transactions?.h1?.buys ?? 0,
      sells1h: a.transactions?.h1?.sells ?? 0,
      createdAt: a.pool_created_at,
    };
  });
}

async function fetchPools(view) {
  const kind = view === 'trending' ? 'trending_pools' : 'new_pools';
  // GeckoTerminal's free service has a small request allowance, so page 1 (where
  // the newest tokens appear) is refreshed often and pages 2-3 less often.
  // If a page is refused, its last good copy is used instead.
  const results = [];
  let lastErr = null;
  let page1At = null; // when page 1 (the newest tokens) was really fetched
  const times = cacheTimes();
  for (const pg of [1, 2, 3]) {
    const key = `${view}:${pg}`;
    const saved = pageCache[key];
    const maxAge = pg === 1 ? times.first : times.more;
    let got = null;
    if (saved && Date.now() - saved.time < maxAge) {
      got = saved;
    } else if (!net.isOffline()) {
      try {
        const json = await getJson(`${API}/${kind}?page=${pg}&include=base_token,dex`);
        got = pageCache[key] = { time: Date.now(), json };
        await new Promise((r) => setTimeout(r, 1200));
      } catch (err) {
        lastErr = err;
      }
    } else {
      lastErr = new Error('the internet is down (offline mode)');
    }
    if (!got && saved) got = saved; // use the last good copy instead
    if (got) {
      results.push(got.json);
      if (pg === 1) page1At = got.time;
    }
  }
  if (!results.length) throw lastErr;
  const seen = new Set();
  const rows = results.flatMap(simplify).filter((r) => !seen.has(r.pool) && seen.add(r.pool));
  // updatedAt = when page 1 was really fetched (an old saved copy shows its own, older time).
  const data = { updatedAt: new Date(page1At || Date.now()).toISOString(), page1At, rows };
  cache[view] = { time: Date.now(), data };
  return data;
}

async function getPools(view) {
  view = view === 'trending' ? 'trending' : 'new';
  const hit = cache[view];
  if (hit && Date.now() - hit.time < CACHE_MS) return hit.data;
  if (!inFlight[view]) inFlight[view] = fetchPools(view).finally(() => { delete inFlight[view]; });
  return inFlight[view];
}

// The last token list we already have, WITHOUT asking the internet (used by the Recorder,
// so recording never adds requests to GeckoTerminal). null if there is none yet.
function peekPools(view) {
  const hit = cache[view === 'trending' ? 'trending' : 'new'];
  return hit ? hit.data : null;
}

module.exports = { getPools, peekPools };
