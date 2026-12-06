/**
 * "Since we published it": a forward-only test of the published lists.
 *
 * Each daily list is hashed and the hash recorded on Solana. A wallet counts from
 * the moment the first list naming it was confirmed on chain; only buys it made
 * after that moment are measured, so nothing known when the list was made can leak
 * in. Per wallet and token, the first such buy is one "pick":
 *  - entry: the token's USD price in that trade (CoinGecko's price_to_in_usd);
 *  - now: the token's current on-chain price;
 *  - SOL over the same span: SOL's USD price in the nearest SOL trade within an
 *    hour of the buy (from the same trade data), against SOL's price now.
 * Only aggregates and per-pick percentage changes are kept, never prices or trades.
 * Entry is at the wallet's own price; a copier sees the trade later and usually pays
 * more (the copy check measures how much).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CoinGecko } from "../engine/src/coingecko.js";
import { CallCounter, makeClient } from "./settings.js";
import type { FingerprintRecord } from "./fingerprint.js";

export const SINCE_VERSION = 1;
export const SOL = "So11111111111111111111111111111111111111112";
export const BASE = new Set([
  SOL,
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY8NN3dxgf9uC6c", // USDT
]);
export const SINCE = {
  /** Pages of 300 trades read per wallet per run. */
  maxPagesPerWallet: 4,
  /** The run stops reading wallets at this many requests. */
  requestBudget: 500,
  /** A SOL price must be within this long of the buy. */
  solWindowS: 3_600,
  /** Picks younger than this are listed but kept out of the headline figures. */
  minAgeHours: 24,
} as const;

export interface RawTrade { at: string; from: string; to: string; fromUsd: number | null; toUsd: number | null; anomalous: boolean }
export interface Listed { wallet: string; date: string; publishedAt: string }
export interface Pick {
  wallet: string; token: string; listDate: string; boughtAt: string; ageHours: number;
  change: number | null; solChange: number | null; beatSol: boolean | null; walletSoldSince: boolean;
}
export interface Summary { picks: number; wallets: number; tokens: number; medianChange: number | null; meanChange: number | null; up: number; doubled: number; halved: number; medianSol: number | null; beatSol: number; withSol: number }
export interface SincePublishedResult {
  version: number; asOf: string; question: string; method: string[]; limits: string[];
  lists: { date: string; publishedAt: string; signature: string | null; wallets: number }[];
  walletsTracked: number; walletsRead: number; walletsActive: number; walletsIncomplete: number;
  headline: Summary; tooNew: number; noPriceNow: number;
  byList: ({ date: string } & Summary)[];
  /** Busy wallets can make most of the picks; this shows how concentrated they are. */
  byWallet: ({ wallet: string } & Summary)[];
  picks: Pick[];
  calls: number; params: typeof SINCE;
}

const num = (v: unknown) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

export function parseTrades(body: any): RawTrade[] {
  return (body?.data ?? []).map((t: any) => t?.attributes ?? {}).filter((a: any) => a.block_timestamp && a.from_token_address && a.to_token_address).map((a: any) => ({
    at: a.block_timestamp, from: a.from_token_address, to: a.to_token_address, fromUsd: num(a.price_from_in_usd), toUsd: num(a.price_to_in_usd), anomalous: a.is_anomalous === true,
  }));
}

/** Each wallet's first confirmed list. Lists without a confirmed Solana record do not count. */
export function firstListed(records: FingerprintRecord[], walletsOf: (date: string) => string[] | null): Listed[] {
  const out = new Map<string, Listed>();
  for (const r of [...records].filter((x) => x.recordedAt).sort((a, b) => a.recordedAt!.localeCompare(b.recordedAt!))) {
    for (const w of walletsOf(r.date) ?? []) if (!out.has(w)) out.set(w, { wallet: w, date: r.date, publishedAt: r.recordedAt! });
  }
  return [...out.values()];
}

/** SOL's USD price over time, from every trade that has SOL on one side. */
export function solTimeline(trades: RawTrade[]): [number, number][] {
  const pts: [number, number][] = [];
  for (const t of trades) {
    const p = t.from === SOL ? t.fromUsd : t.to === SOL ? t.toUsd : null;
    if (p && p > 0 && !t.anomalous) pts.push([Date.parse(t.at), p]);
  }
  return pts.sort((a, b) => a[0] - b[0]);
}

export function nearest(pts: [number, number][], ms: number, windowMs: number): number | null {
  let lo = 0, hi = pts.length - 1, best: [number, number] | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (!best || Math.abs(pts[mid]![0] - ms) < Math.abs(best[0] - ms)) best = pts[mid]!;
    if (pts[mid]![0] < ms) lo = mid + 1; else hi = mid - 1;
  }
  return best && Math.abs(best[0] - ms) <= windowMs ? best[1] : null;
}

/** First buy per token after publication. A buy pays SOL, USDC or USDT for any other token. */
export function picksFor(l: Listed, trades: RawTrade[]): { token: string; boughtAt: string; entry: number; soldSince: boolean }[] {
  const after = trades.filter((t) => !t.anomalous && Date.parse(t.at) > Date.parse(l.publishedAt)).sort((a, b) => a.at.localeCompare(b.at));
  const first = new Map<string, { token: string; boughtAt: string; entry: number; soldSince: boolean }>();
  for (const t of after) {
    if (BASE.has(t.from) && !BASE.has(t.to) && t.toUsd && t.toUsd > 0 && !first.has(t.to)) first.set(t.to, { token: t.to, boughtAt: t.at, entry: t.toUsd, soldSince: false });
    else if (!BASE.has(t.from) && BASE.has(t.to)) { const p = first.get(t.from); if (p && t.at > p.boughtAt) p.soldSince = true; }
  }
  return [...first.values()];
}

const median = (v: number[]) => { if (!v.length) return null; const s = [...v].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };

export function summarise(picks: Pick[]): Summary {
  const c = picks.map((p) => p.change).filter((x): x is number => x !== null);
  const sol = picks.map((p) => p.solChange).filter((x): x is number => x !== null);
  return {
    picks: c.length, wallets: new Set(picks.filter((p) => p.change !== null).map((p) => p.wallet)).size, tokens: new Set(picks.filter((p) => p.change !== null).map((p) => p.token)).size,
    medianChange: median(c), meanChange: c.length ? c.reduce((a, b) => a + b, 0) / c.length : null,
    up: c.filter((x) => x > 0).length, doubled: c.filter((x) => x >= 1).length, halved: c.filter((x) => x <= -0.5).length,
    medianSol: median(sol), beatSol: picks.filter((p) => p.beatSol === true).length, withSol: picks.filter((p) => p.beatSol !== null).length,
  };
}

export function buildPicks(listed: Listed[], tradesBy: Map<string, RawTrade[]>, priceNow: Map<string, number>, sol: [number, number][], solNow: number | null, nowMs: number): Pick[] {
  const out: Pick[] = [];
  for (const l of listed) {
    for (const p of picksFor(l, tradesBy.get(l.wallet) ?? [])) {
      const now = priceNow.get(p.token) ?? null;
      const change = now !== null ? now / p.entry - 1 : null;
      const solThen = nearest(sol, Date.parse(p.boughtAt), SINCE.solWindowS * 1000);
      const solChange = solThen && solNow ? solNow / solThen - 1 : null;
      out.push({ wallet: l.wallet, token: p.token, listDate: l.date, boughtAt: p.boughtAt, ageHours: Math.round((nowMs - Date.parse(p.boughtAt)) / 3_600_000), change, solChange, beatSol: change !== null && solChange !== null ? change > solChange : null, walletSoldSince: p.soldSince });
    }
  }
  return out.sort((a, b) => b.boughtAt.localeCompare(a.boughtAt));
}

export function sinceFile(dataDir: string) { return join(dataDir, "since-published.json"); }
export function readSincePublished(file: string): SincePublishedResult | null {
  try { const v = JSON.parse(readFileSync(file, "utf8")); return v?.version === SINCE_VERSION ? v : null; } catch { return null; }
}

export async function runSincePublished(opts: {
  dataDir: string; apiKey: string; baseUrl: string; records: FingerprintRecord[]; walletsOf: (date: string) => string[] | null;
  now?: () => number; log?: (m: string) => void; client?: { cg: CoinGecko; counter: CallCounter };
}): Promise<SincePublishedResult> {
  const log = opts.log ?? (() => undefined);
  const nowMs = (opts.now ?? Date.now)();
  const runDir = join(opts.dataDir, "since-run");
  rmSync(runDir, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  const counter = opts.client?.counter ?? new CallCounter();
  const cg = opts.client?.cg ?? makeClient({ apiKey: opts.apiKey, baseUrl: opts.baseUrl, cacheDir: join(runDir, "cache"), counter, perMinute: 200 });
  try {
    const listed = firstListed(opts.records, opts.walletsOf);
    const tradesBy = new Map<string, RawTrade[]>();
    let read = 0, incomplete = 0;
    for (const l of listed) {
      if (counter.calls >= SINCE.requestBudget) break;
      const trades: RawTrade[] = [];
      let cursor: string | undefined, pages = 0;
      do {
        const r = await cg.walletTrades(l.wallet, { from: String(Math.floor(Date.parse(l.publishedAt) / 1000)), to: String(Math.floor(nowMs / 1000)), perPage: 300, cursor });
        trades.push(...parseTrades(r.data));
        cursor = (r.data as any)?.meta?.next_cursor ?? undefined;
        pages++;
      } while (cursor && pages < SINCE.maxPagesPerWallet);
      // CoinGecko returns newest first: when pages run out, the earliest trades are the ones missing.
      if (cursor) incomplete++;
      tradesBy.set(l.wallet, trades);
      read++;
    }
    log(`${read} of ${listed.length} wallets read, ${counter.calls} requests`);
    const allTrades = [...tradesBy.values()].flat();
    const tokens = [...new Set(listed.flatMap((l) => picksFor(l, tradesBy.get(l.wallet) ?? []).map((p) => p.token)))];
    const priceNow = new Map<string, number>();
    for (let i = 0; i < tokens.length + 1; i += 30) {
      const batch = [...tokens.slice(i, i + 30), ...(i === 0 ? [SOL] : [])];
      if (!batch.length) break;
      const r: any = (await cg.tokenPrice(batch).catch(() => null))?.data;
      for (const [k, v] of Object.entries(r?.data?.attributes?.token_prices ?? {})) { const n = num(v); if (n && n > 0) priceNow.set(k, n); }
    }
    const picks = buildPicks(listed.filter((l) => tradesBy.has(l.wallet)), tradesBy, priceNow, solTimeline(allTrades), priceNow.get(SOL) ?? null, nowMs);
    const settled = picks.filter((p) => p.ageHours >= SINCE.minAgeHours);
    const dates = [...new Set(listed.map((l) => l.date))].sort();
    const result: SincePublishedResult = {
      version: SINCE_VERSION, asOf: new Date(nowMs).toISOString(),
      question: "Since each list was recorded on Solana, how have the tokens its wallets went on to buy done?",
      method: [
        "A wallet counts from the moment the first list naming it was confirmed on Solana; only its buys after that moment are measured.",
        "One pick per wallet and token: its first buy after publication (paying SOL, USDC or USDT for any other token).",
        "Change: the token's price now against its price in that buy. SOL: SOL's price now against SOL's price within an hour of the buy.",
        `Headline figures use picks at least ${SINCE.minAgeHours} hours old; newer ones are listed below them.`,
      ],
      limits: [
        "Entry is at the wallet's own price. Anyone copying sees the trade later and usually pays more; the copy check measures how much.",
        "Marked at today's price, whether or not the wallet has sold. A pick it sold at a profit can show a loss now, and the reverse.",
        `At most ${SINCE.maxPagesPerWallet * 300} trades per wallet are read per run, newest first; for very busy wallets the earliest picks can be missed.`,
        "Days, not months: this grows by one list a day. Small samples swing.",
        "A few busy wallets can make most of the picks; the table by wallet shows how many each made.",
        "Every token bought counts, including ones that track SOL or the dollar; no token is left out after the fact.",
      ],
      lists: dates.map((d) => { const r = opts.records.find((x) => x.date === d)!; return { date: d, publishedAt: r.recordedAt!, signature: r.signature, wallets: listed.filter((l) => l.date === d).length }; }),
      walletsTracked: listed.length, walletsRead: read, walletsActive: [...tradesBy.values()].filter((t) => t.length).length, walletsIncomplete: incomplete,
      headline: summarise(settled), tooNew: picks.length - settled.length, noPriceNow: settled.filter((p) => p.change === null).length,
      byList: dates.map((d) => ({ date: d, ...summarise(settled.filter((p) => p.listDate === d)) })),
      byWallet: [...new Set(settled.map((p) => p.wallet))].map((w) => ({ wallet: w, ...summarise(settled.filter((p) => p.wallet === w)) })).sort((a, b) => b.picks - a.picks),
      picks, calls: counter.calls, params: SINCE,
    };
    const tmp = sinceFile(opts.dataDir) + ".tmp";
    writeFileSync(tmp, JSON.stringify(result));
    renameSync(tmp, sinceFile(opts.dataDir));
    return result;
  } finally {
    if (process.env.RW_KEEP_RUN_CACHE !== "1") rmSync(runDir, { recursive: true, force: true });
  }
}

export function existsSince(dataDir: string) { return existsSync(sinceFile(dataDir)); }
