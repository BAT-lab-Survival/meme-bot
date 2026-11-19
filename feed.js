// Live token list from the free GeckoTerminal public API (no key, no payment).
// Used by both the website and the paper-trading engine; they share one cache,
// so the engine running in the background doesn't add extra requests.

const API = 'https://api.geckoterminal.com/api/v2/networks/solana';
const CACHE_MS = 20_000; // page 1: reuse data for 20s to stay well under the free rate limit
const PAGE_2_3_CACHE_MS = 90_000;
const cache = {}; // view -> { time, data }
const pageCache = {}; // "view:page" -> { time, json }
const inFlight = {}; // view -> promise (so two callers at once share one fetch)

async function getJson(url, retry = true) {
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(25_000) });
  if (res.status === 429 && retry) {
    // "Too many requests" — wait a few seconds and try once more.
    await new Promise((r) => setTimeout(r, 4000));
    return getJson(url, false);
  }
  if (!res.ok) throw new Error(`GeckoTerminal answered ${res.status}`);
  return res.json();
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

async function getPools(view) {
  view = view === 'trending' ? 'trending' : 'new';
  const hit = cache[view];
  if (hit && Date.now() - hit.time < CACHE_MS) return hit.data;
  if (!inFlight[view]) inFlight[view] = fetchPools(view).finally(() => { delete inFlight[view]; });
  return inFlight[view];
}

module.exports = { getPools };
