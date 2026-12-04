/**
 * The "If you'd copied them" job. Runs after the daily update (or from
 * scripts/copy-check.ts): takes a seeded random sample of the repeat winners'
 * wallet-token pairs, reads each pair's trades and the token's prices at the
 * delayed times from CoinGecko's on-chain API, and keeps only the aggregates
 * (copyCheck.ts). Responses live in a run cache under <dataDir>/copy-run/ that
 * is deleted when the job ends; only <dataDir>/copy-check.json is kept.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CoinGecko } from "../engine/src/coingecko.js";
import { sha256, type Sourced } from "../engine/src/receipts.js";
import { HttpError } from "../engine/src/http.js";
import type { Trade } from "./behaviour.js";
import type { Results } from "./pipeline.js";
import { scanTrades } from "./pipeline.js";
import { CallCounter, makeClient } from "./settings.js";
import {
  COPY, CandleSeries, aggregate, pairAtDelay, relevantTrades, requestsNeeded, resultSentence,
  type DelayRow, type Miss, type PairDelayResult,
} from "./copyCheck.js";
import { listDate } from "./fingerprint.js";

export const COPY_VERSION = 1;
const MIN = 60, HOUR = 3_600, DAY = 86_400;

export interface CopyCheckResult {
  version: number;
  asOf: string;
  listGeneratedAt: string;
  listDate: string;
  question: string;
  sentence: string;
  method: string[];
  limits: string[];
  params: { stakeUsd: number; roundTripCost: number; maxBuysPerPair: number; readDays: number; minuteWindowMin: number; hourWindowHours: number; samplePairs: number; maxPriceRequestsPerPair: number; requestBudget: number; seed: string };
  sample: { eligiblePairs: number; tried: number; pairsUsed: number; wallets: number; tokens: number; skipped: Record<string, number> };
  rows: DelayRow[];
  calls: number;
  callsByEndpoint: Record<string, number>;
  /** SHA-256 over the sorted sha256 of every response used: one receipt for the whole aggregate. */
  responses: { count: number; digest: string };
  durationSec: number;
}

export function copyCheckFile(dataDir: string) {
  return join(dataDir, "copy-check.json");
}

export function readCopyCheck(...files: string[]): CopyCheckResult | null {
  for (const f of files) {
    if (!existsSync(f)) continue;
    try {
      const v = JSON.parse(readFileSync(f, "utf8"));
      // An empty run (no pairs priced) never hides an earlier real result.
      if (v?.version === COPY_VERSION && v.sample?.pairsUsed > 0) return v as CopyCheckResult;
    } catch { /* try the next one */ }
  }
  return null;
}

/** Seeded shuffle (mulberry32 seeded from the SHA-256 of the seed text), so a sample can be drawn again. */
export function seededShuffle<T>(items: T[], seed: string): T[] {
  let a = parseInt(sha256(seed).slice(0, 8), 16) >>> 0;
  const rand = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

const errText = (e: unknown) => (e instanceof HttpError ? `HTTP ${e.status}` : e instanceof Error ? e.message.slice(0, 120) : String(e));
const floorTo = (t: number, tf: number) => Math.floor(t / tf) * tf;

/** One price source (a token or a pool) at one timeframe, read on demand. */
class Book {
  readonly series: CandleSeries;
  constructor(readonly tfS: number, private readonly fetchPage: (beforeS: number) => Promise<Sourced<any>>, private readonly keep: (s: Sourced<any>) => void) {
    this.series = new CandleSeries(tfS);
  }
  async price(t: number, windowS: number): Promise<number | null> {
    if (!this.series.covers(t, windowS)) {
      const before = floorTo(t + windowS, this.tfS) + this.tfS;
      const r = await this.fetchPage(before);
      this.keep(r);
      this.series.addPage(r.data?.data?.attributes?.ohlcv_list ?? [], before);
    }
    return this.series.priceAt(t, windowS);
  }
}

export interface CopyRunOptions {
  results: Results;
  dataDir: string;
  apiKey: string;
  baseUrl: string;
  log?: (m: string) => void;
  /** For tests and short runs. */
  samplePairs?: number;
  requestBudget?: number;
  /** A client to use instead of building one (tests). */
  client?: { cg: CoinGecko; counter: CallCounter };
}

export async function runCopyCheck(opts: CopyRunOptions): Promise<CopyCheckResult> {
  const log = opts.log ?? ((m: string) => console.log(m));
  const r = opts.results;
  const t0 = Date.now();
  const nowS = Math.floor(t0 / 1000);
  const runDir = join(opts.dataDir, "copy-run");
  if (process.env.RW_KEEP_RUN_CACHE !== "1") rmSync(runDir, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  const counter = opts.client?.counter ?? new CallCounter();
  const cg = opts.client?.cg ?? makeClient({ apiKey: opts.apiKey, baseUrl: opts.baseUrl, cacheDir: join(runDir, "cache"), counter, perMinute: 300 });
  const budget = opts.requestBudget ?? COPY.requestBudget;
  const want = opts.samplePairs ?? COPY.samplePairs;
  const hashes = new Set<string>();
  const keep = <T>(s: Sourced<T>): Sourced<T> => { hashes.add(s.receipt.bodySha256); return s; };

  // Eligible pairs: trades read in full by the daily scan, with at least one buy.
  const eligible: { wallet: string; token: string; firstTradeAt: string }[] = [];
  for (const w of r.wallets) for (const b of w.behaviour) if (b.complete && b.firstBuyAt && b.firstTradeAt) eligible.push({ wallet: w.address, token: b.token, firstTradeAt: b.firstTradeAt });
  eligible.sort((a, b) => (a.wallet + a.token < b.wallet + b.token ? -1 : 1));
  const order = seededShuffle(eligible, `${COPY.seed}:${listDate(r.generatedAt)}`);
  log(`copy check: ${eligible.length} eligible wallet-token pairs; sampling up to ${want}`);
  // A list built before the daily scan kept trade times has no pairs to copy: stop rather than
  // write an empty result over the last real one. The next daily update will have them.
  if (eligible.length === 0) throw new Error("this list has no wallet-token pairs with trade times; waiting for the next daily update");

  // SOL: CoinGecko's hourly SOL price (market chart over 89-day ranges), shared by every pair.
  const solSeries = new CandleSeries(HOUR, "point");
  const solPrice = async (T: number): Promise<number | null> => {
    if (!solSeries.covers(T, COPY.hourWindowS)) {
      const to = Math.min(nowS, floorTo(T + COPY.hourWindowS, HOUR) + HOUR);
      const from = to - 89 * DAY;
      const res = keep(await cg.coinMarketChartRange("solana", from, to));
      solSeries.addPoints((res.data as any)?.prices ?? [], from, to);
    }
    return solSeries.priceAt(T, COPY.hourWindowS);
  };
  const solNow = keep(await cg.coinMarketChartRange("solana", nowS - 2 * DAY, nowS));
  const solLatestS = new CandleSeries(HOUR, "point");
  solLatestS.addPoints((solNow.data as any)?.prices ?? [], nowS - 2 * DAY, nowS);
  const latestSol: number | Miss = solLatestS.latest()?.close ?? "no_latest_price";

  const skipped: Record<string, number> = {};
  const skip = (why: string) => (skipped[why] = (skipped[why] ?? 0) + 1);
  const perPair: { wallet: string; token: string; byDelay: Record<string, PairDelayResult> }[] = [];
  let tried = 0;
  for (const pair of order) {
    if (perPair.length >= want) break;
    if (counter.calls >= budget) { skip("request budget reached"); continue; }
    tried++;
    try {
      // 1. Trades, from the wallet's first trade on the token, for up to COPY.readDays.
      const startIso = new Date(Date.parse(pair.firstTradeAt) - 1000).toISOString();
      const untilS = Math.min(nowS, Math.floor(Date.parse(pair.firstTradeAt) / 1000) + COPY.readDays * DAY);
      const scan = await scanTrades(cg, keep, pair.wallet, pair.token, startIso, null, { maxWindows: Math.ceil(COPY.readDays / 30) + 1, untilIso: new Date(untilS * 1000).toISOString() });
      if (!scan.complete) { skip("too many trades to read in full"); continue; }
      const trades: Trade[] = scan.trades.filter((t) => Date.parse(t.at) / 1000 <= untilS);
      if (!trades.some((t) => t.kind === "buy")) { skip("no buys in the trades read"); continue; }

      // 2. Which prices are needed, and a cap on what they may cost.
      const rel = relevantTrades(trades);
      const relS = rel.map((t) => Math.floor(Date.parse(t.at) / 1000));
      const minuteTargets: number[] = [], hourTargets: number[] = [], solTargets: number[] = [];
      for (const d of COPY.delays) for (const s of relS) {
        const T = s + d.seconds;
        if (T > nowS) continue;
        (d.seconds <= HOUR ? minuteTargets : hourTargets).push(T);
        solTargets.push(T);
      }
      const est = requestsNeeded(minuteTargets, 1000 * MIN, COPY.minuteWindowS) + requestsNeeded(hourTargets, 1000 * HOUR, COPY.hourWindowS) + 1;
      if (est > COPY.maxPriceRequestsPerPair) { skip(`needing more than ${COPY.maxPriceRequestsPerPair} price requests`); continue; }

      // 3. Token prices: the token's own OHLCV (CoinGecko's main pool), else its first pool.
      const firstPool = r.launches[pair.token]?.pool ?? null;
      const books = (tf: number, timeframe: "minute" | "hour") => ({
        token: new Book(tf, (before) => cg.tokenOhlcv(pair.token, timeframe, { limit: 1000, beforeTimestamp: before }), keep),
        pool: firstPool ? new Book(tf, (before) => cg.poolOhlcv(firstPool, timeframe, { limit: 1000, beforeTimestamp: before, token: pair.token }), keep) : null,
      });
      const minute = books(MIN, "minute"), hour = books(HOUR, "hour");
      const tokenPrices = new Map<string, number | null>();
      const lookup = async (b: ReturnType<typeof books>, T: number, w: number) => (await b.token.price(T, w)) ?? (b.pool ? await b.pool.price(T, w) : null);
      for (const T of [...new Set(minuteTargets)].sort((a, b) => b - a)) tokenPrices.set(`m:${T}`, await lookup(minute, T, COPY.minuteWindowS));
      for (const T of [...new Set(hourTargets)].sort((a, b) => b - a)) tokenPrices.set(`h:${T}`, await lookup(hour, T, COPY.hourWindowS));
      const solPrices = new Map<number, number | null>();
      for (const T of [...new Set(solTargets)].sort((a, b) => b - a)) solPrices.set(T, await solPrice(T));
      // Latest price: the newest hourly close of the token (or of its first pool when the token has none).
      const lt = keep(await cg.tokenOhlcv(pair.token, "hour", { limit: 10 }));
      const latestS = new CandleSeries(HOUR);
      latestS.addPage((lt.data as any)?.data?.attributes?.ohlcv_list ?? [], nowS + HOUR);
      let latestToken: number | Miss = latestS.latest()?.close ?? "no_latest_price";
      if (latestToken === "no_latest_price" && firstPool) {
        const lp = keep(await cg.poolOhlcv(firstPool, "hour", { limit: 10, token: pair.token }));
        const s = new CandleSeries(HOUR);
        s.addPage((lp.data as any)?.data?.attributes?.ohlcv_list ?? [], nowS + HOUR);
        latestToken = s.latest()?.close ?? "no_latest_price";
      }

      // 4. Every delay, on the same buys.
      const byDelay: Record<string, PairDelayResult> = {};
      for (const d of COPY.delays) {
        byDelay[d.key] = pairAtDelay(trades, {
          token: (T, delayS) => tokenPrices.get(`${delayS <= HOUR ? "m" : "h"}:${T}`) ?? "no_price",
          sol: (T) => solPrices.get(T) ?? "no_price",
          latestToken, latestSol, nowS,
        }, d.seconds);
      }
      perPair.push({ wallet: pair.wallet, token: pair.token, byDelay });
      log(`  pair ${perPair.length}/${want}: ${rel.length} trades priced; requests so far ${counter.calls}`);
    } catch (e) {
      skip(`request failed (${errText(e)})`);
    }
  }
  const rows = aggregate(perPair);
  const used = perPair.filter((p) => Object.values(p.byDelay).some((x) => x.copy.length));
  const finishedAt = new Date().toISOString();
  const result: CopyCheckResult = {
    version: COPY_VERSION,
    asOf: finishedAt,
    listGeneratedAt: r.generatedAt,
    listDate: listDate(r.generatedAt),
    question: "If someone had copied the repeat winners' trades, buying a set time after each of their buys and selling the same share a set time after each of their sells, what would they have made, compared with the wallets themselves and with holding SOL?",
    sentence: resultSentence(rows),
    method: [
      `Sample: a seeded random sample of up to ${want} wallet-token pairs from today's repeat winners (seed "${COPY.seed}:<list date>"), among pairs whose trades the daily scan read in full and that include at least one buy.`,
      `Trades: the wallet's trades in the token from its first trade there, for up to ${COPY.readDays} days (CoinGecko wallet trades). Its first ${COPY.maxBuysPerPair} buys on the token are copied.`,
      `Copy rule: $${COPY.stakeUsd} per copied buy, bought the set delay after the wallet's buy. Each time the wallet sells, the copy sells the same share of what it holds, the same delay later. When the wallet sells more than the trades read show it bought (tokens that arrived by transfer), the copy sells everything. Whatever is still held at the end is valued at the token's latest hourly price.`,
      `Prices: CoinGecko on-chain OHLCV for the token (its main pool, or its first pool when the main pool has no candle then). Delays up to an hour use minute candles, the 1-day delay uses hourly candles. The price is the close of the candle containing the delayed time, or of the first candle after it, if that starts within ${COPY.minuteWindowS / 60} minutes (minute candles) or ${COPY.hourWindowS / 3600} hours (hourly candles). With no such candle the buy is marked "no price" and left out, and so is a copied buy when one of its later sales has no price.`,
      `The wallets' own result: the same $${COPY.stakeUsd}-per-buy rule at the prices they actually traded at (the trade's USD value over its tokens). Holding SOL: the same rule with CoinGecko's hourly SOL price (the first hourly price at or after each of the copy's times). All are counted on the same buys, so every column compares like with like.`,
      `Returns: per copied buy, (sales + value still held) ÷ $${COPY.stakeUsd} − 1. Median across copied buys; total = all money back ÷ all money in − 1. Fees and slippage are ignored; the "with 2% cost" figures take 1% on each buy and 1% on each sale and on the final valuation.`,
      `"At once (candle price)" copies with no delay but at candle prices, to show how much of any gap comes from candles rather than from being late.`,
    ],
    limits: [
      "Today's list: the wallets are on it because they took profit. Copying them looked back from today favours them (survivorship); someone copying in real time would not have known which wallets would make the list.",
      `Sample: ${used.length} wallet-token pairs, not all of them; at most ${COPY.maxBuysPerPair} buys per pair. Pairs whose prices would need many requests (very active trading spread over months) are skipped, which leans the sample toward quieter pairs.`,
      `Trades after ${COPY.readDays} days are not read; positions still open then, or today, are valued at the latest price.`,
      "The 1-day delay uses hourly candles, so moves within the hour are hidden; minute candles hide moves within the minute.",
      "Fees, slippage and price impact are ignored (see the 2% variant). Real copying of thin meme pools would usually do worse.",
      "Describes the past. It is not a forecast and not advice to copy, buy or sell anything.",
    ],
    params: {
      stakeUsd: COPY.stakeUsd, roundTripCost: COPY.roundTripCost, maxBuysPerPair: COPY.maxBuysPerPair, readDays: COPY.readDays,
      minuteWindowMin: COPY.minuteWindowS / 60, hourWindowHours: COPY.hourWindowS / 3600, samplePairs: want,
      maxPriceRequestsPerPair: COPY.maxPriceRequestsPerPair, requestBudget: budget, seed: COPY.seed,
    },
    sample: {
      eligiblePairs: eligible.length, tried, pairsUsed: used.length,
      wallets: new Set(used.map((p) => p.wallet)).size, tokens: new Set(used.map((p) => p.token)).size, skipped,
    },
    rows,
    calls: counter.calls,
    callsByEndpoint: { ...counter.byEndpoint },
    responses: { count: hashes.size, digest: sha256([...hashes].sort().join("\n")) },
    durationSec: Math.round((Date.now() - t0) / 1000),
  };
  mkdirSync(opts.dataDir, { recursive: true });
  const file = copyCheckFile(opts.dataDir);
  writeFileSync(file + ".tmp", JSON.stringify(result, null, 1));
  renameSync(file + ".tmp", file);
  if (process.env.RW_KEEP_RUN_CACHE !== "1") rmSync(runDir, { recursive: true, force: true });
  log(`copy check done: ${used.length} pairs, ${counter.calls} requests, ${result.durationSec}s. ${result.sentence}`);
  return result;
}
