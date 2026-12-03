/**
 * Track-record test: on past Solana meme tokens that collapsed, did repeat
 * winners' selling come before 50% falls more often than at other times?
 *
 *   npx tsx scripts/track-record.ts [path/to/long-tail-ledger] [sampleSize]
 *
 * Tokens: Long Tail Ledger's seeded random sample of collapsed tokens
 * (data/deep-selection.json), with mints from its lifecycle results.
 * Prices: CoinGecko daily prices (read from the Ledger's local response cache
 * when present, read-only; otherwise fetched). Wallets: today's repeat winners
 * (data/results.json). For each token: its top traders; for each repeat winner
 * among them, its trades from the token's first pool to a week after collapse.
 *
 * A day "comes before a 50% fall" when the daily price closes at or below half
 * of that day's price within the next 7 days. The test compares the share of
 * the wallets' selling days that came before a fall with the share of their
 * buying days and of all days of the same tokens.
 *
 * Writes data/track-record.json: counts and rates only, no CoinGecko responses.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CoinGecko } from "../engine/src/coingecko.js";
import { DiskCache } from "../engine/src/cache.js";
import { buildUrl } from "../engine/src/source.js";
import { sha256, type Sourced } from "../engine/src/receipts.js";
import { CallCounter } from "../src/settings.js";
import { launchTime } from "../src/rules.js";
import { fallAhead, wilson, type DailyPrices } from "../src/behaviour.js";
import { pool, readResults, scanTrades } from "../src/pipeline.js";
import { settings } from "../src/settings.js";

const ledger = resolve(process.argv[2] ?? "../long-tail-ledger");
const sampleSize = Number(process.argv[3] ?? 300);
const s = settings();
const results = readResults(s.dataDir);
if (!results) throw new Error("Run the pipeline first: no data/results.json");
const winners = new Map(results.wallets.map((w) => [w.address, w]));

const counter = new CallCounter();
const cg = new CoinGecko({ apiKey: s.apiKey || "injected-by-proxy", baseUrl: s.baseUrl, cache: new DiskCache(resolve(".cache/study")), fetchImpl: counter.wrap(), perMinute: 400 });
const keep = <T>(x: Sourced<T>) => x;

const selection = JSON.parse(readFileSync(join(ledger, "data/deep-selection.json"), "utf8"));
const lifecycle = JSON.parse(readFileSync(join(ledger, "data/results/lifecycle.json"), "utf8"));
const byId = new Map<string, any>(lifecycle.tokens.map((t: any) => [t.id, t]));
const sample: any[] = (selection.sample as string[]).slice(0, sampleSize).map((id) => byId.get(id)).filter((t) => t?.mint && t.collapseDay);

/** Daily prices from the Ledger's own response cache (read-only), else from CoinGecko. */
async function pricesFor(id: string): Promise<DailyPrices | null> {
  const url = buildUrl("https://pro-api.coingecko.com/api/v3", `/coins/${id}/market_chart`, { vs_currency: "usd", days: "max", interval: "daily" });
  const h = sha256(`coingecko|${url}`);
  const f = join(ledger, "data/raw/cache", h.slice(0, 2), `${h}.json`);
  let body: any = null;
  if (existsSync(f)) {
    const e = JSON.parse(readFileSync(f, "utf8"));
    if (Date.now() - Date.parse(e.receipt.fetchedAt) < 24 * 3600_000) body = JSON.parse(e.body);
  }
  if (!body) { try { body = (await cg.coinMarketChart(id, "max")).data; } catch { return null; } }
  const p = (body?.prices ?? []).filter((x: any) => Array.isArray(x) && x[1] > 0) as DailyPrices;
  return p.length > 8 ? p : null;
}

const skipped: Record<string, number> = {};
const skip = (why: string) => (skipped[why] = (skipped[why] ?? 0) + 1);
let tokensWithPrices = 0, tokensWithTraders = 0;
const matchedTokens = new Set<string>(), matchedWallets = new Set<string>();
let pairs = 0, pairsUsed = 0;
const sellDays = { n: 0, hits: 0 }, buyDays = { n: 0, hits: 0 }, allDays = { n: 0, hits: 0 };
const t0 = Date.now();

await pool(sample, 6, async (t) => {
  const prices = await pricesFor(t.id);
  if (!prices) { skip("token: no daily prices"); return; }
  tokensWithPrices++;
  let traders: any[] = [];
  try { traders = ((await cg.topTraders(t.mint, { traders: "max" })).data as any)?.data?.attributes?.traders ?? []; }
  catch { skip("token: no top-trader list"); return; }
  tokensWithTraders++;
  const ahead = fallAhead(prices);
  for (const v of ahead.values()) { allDays.n++; if (v) allDays.hits++; }
  const hits = traders.filter((x) => winners.has(x.address));
  if (!hits.length) return;
  matchedTokens.add(t.mint);
  let launchAt: string | null = null;
  try { launchAt = launchTime(((await cg.tokenPools(t.mint)).data as any)?.data ?? [])?.at ?? null; } catch { /* below */ }
  for (const x of hits) {
    pairs++;
    matchedWallets.add(x.address);
    if (!launchAt) { skip("pair: no pool date"); continue; }
    const until = new Date(Date.parse(t.collapseDay) + 8 * 86_400_000).toISOString();
    try {
      const scan = await scanTrades(cg, keep, x.address, t.mint, launchAt, prices, { maxWindows: 14, untilIso: until });
      if (!scan.complete) { skip("pair: too many trades to read in full"); continue; }
      if (!scan.trades.length) { skip("pair: no trades found before collapse"); continue; }
      pairsUsed++;
      const sells = new Set(scan.trades.filter((tr) => tr.kind === "sell").map((tr) => tr.at.slice(0, 10)));
      const buys = new Set(scan.trades.filter((tr) => tr.kind === "buy").map((tr) => tr.at.slice(0, 10)));
      for (const d of sells) { const v = ahead.get(d); if (v === undefined) continue; sellDays.n++; if (v) sellDays.hits++; }
      for (const d of buys) { const v = ahead.get(d); if (v === undefined) continue; buyDays.n++; if (v) buyDays.hits++; }
    } catch { skip("pair: trades could not be read"); }
  }
});

const rate = (x: { n: number; hits: number }) => ({ ...x, rate: x.n ? x.hits / x.n : null, ci95: wilson(x.hits, x.n) });
const sell = rate(sellDays), buy = rate(buyDays), all = rate(allDays);
let verdict: string;
if (sell.n < 30) verdict = `Not enough cases to say: only ${sell.n} selling days by repeat winners on these collapsed tokens. No signal can be claimed.`;
else if (sell.ci95 && all.rate !== null && sell.ci95[0] > all.rate) verdict = `Repeat winners' selling days came before a 50% fall more often than the average day of the same tokens (${(sell.rate! * 100).toFixed(1)}% vs ${(all.rate * 100).toFixed(1)}%; ${sell.n} selling days).`;
else if (sell.ci95 && all.rate !== null && sell.ci95[1] < all.rate) verdict = `Repeat winners' selling days came before a 50% fall less often than the average day of the same tokens (${(sell.rate! * 100).toFixed(1)}% vs ${(all.rate * 100).toFixed(1)}%).`;
else verdict = `No signal: repeat winners' selling days came before a 50% fall about as often as the average day of the same tokens (${(sell.rate! * 100).toFixed(1)}% vs ${(all.rate! * 100).toFixed(1)}%; the difference is within chance).`;

const out = {
  asOf: new Date().toISOString().slice(0, 10),
  listAsOf: results.dataAsOf,
  question: "On past tokens that collapsed, how often did repeat winners' selling come before a 50% fall, compared with their buying and with all days?",
  method: "Tokens: Long Tail Ledger's seeded random sample of Solana meme tokens that collapsed (first close at or below 10% of peak on or after 2024-11-15). For each, CoinGecko's top-trader list (up to 50 wallets) was matched against the current repeat-winner list, and each match's trades were read from the token's first pool to a week after the collapse. A day counts as 'before a 50% fall' when the daily price closes at or below half of that day's price within the next 7 days. 95% intervals are Wilson intervals.",
  sample: { collapsedTokens: sample.length, withPrices: tokensWithPrices, withTopTraders: tokensWithTraders, matchedTokens: matchedTokens.size, matchedWallets: matchedWallets.size, pairs, pairsUsed, skipped },
  sellDays: sell,
  buyDays: buy,
  allDays: all,
  verdict,
  limits: "The repeat-winner list is today's; wallets that won on these tokens but are not on today's list are not counted. Only wallets in a token's top-50 trader list are found. Daily prices hide moves within a day. These wallets were picked because they took profit, and taking profit on a token that later collapses means selling before its fall, so part of this difference comes from how the list was built. It describes the past and is not a forecast.",
  calls: counter.calls,
  durationSec: Math.round((Date.now() - t0) / 1000),
};
writeFileSync("data/track-record.json", JSON.stringify(out, null, 1) + "\n");
console.log(JSON.stringify(out, null, 1));
