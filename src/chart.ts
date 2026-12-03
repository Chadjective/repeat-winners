/**
 * Daily price chart for one wallet's call on one token: CoinGecko's on-chain
 * daily OHLCV for the token, with the wallet's entry (first buy) and exit
 * (last sell) from the trades the daily scan read, and the day the price
 * first closed 50% below its peak.
 *
 * Request volume: one request returns about 180 daily candles, so a chart
 * pages back from the end of its window, at most MAX_PAGES requests. Page
 * boundaries are whole UTC days, so every wallet that traded a token shares
 * the same cached responses.
 */
import type { CoinGecko } from "../engine/src/coingecko.js";
import type { Receipt } from "../engine/src/receipts.js";
import type { TokenBehaviour } from "./behaviour.js";

const DAY_S = 86_400;
/** Days shown before the first trade and after the last one. */
export const CHART = { padBeforeDays: 14, padAfterDays: 180, maxPages: 3, perWallet: 4 } as const;

export interface ChartWindow {
  /** Unix seconds, whole UTC days. */
  fromS: number;
  toS: number;
}

export interface ChartMarker {
  kind: "entry" | "exit" | "fall";
  at: string;
  text: string;
}

export interface WalletChart {
  mint: string;
  /** [unix seconds, close] ascending, one per day. */
  closes: [number, number][];
  markers: ChartMarker[];
  window: ChartWindow;
  /** Whether the candles reach back to the window start (false when the page cap stopped it). */
  reachesStart: boolean;
  /** Where the prices came from: the token's main pool (CoinGecko's choice) or its first pool. */
  source: { kind: "token" | "first_pool"; pool: string | null };
  tradeNote: string;
  receipts: Receipt[];
}

const floorDay = (s: number) => Math.floor(s / DAY_S) * DAY_S;

/** Tokens in a wallet's scan that have a trade date to mark, in the scan's order (largest results first). */
export function chartableTokens(behaviour: TokenBehaviour[], n: number = CHART.perWallet): TokenBehaviour[] {
  return behaviour.filter((b) => b.firstTradeAt).slice(0, n);
}

/** The days to show: from a little before the first trade to a while after the last sell, never past now. */
export function chartWindow(b: TokenBehaviour, nowS: number): ChartWindow | null {
  const first = b.firstBuyAt ?? b.firstTradeAt;
  if (!first) return null;
  const firstS = Date.parse(first) / 1000;
  const lastS = Date.parse(b.lastSellAt ?? b.readUntil ?? first) / 1000;
  const launchS = b.launchAt ? Date.parse(b.launchAt) / 1000 : -Infinity;
  const fromS = floorDay(Math.max(firstS - CHART.padBeforeDays * DAY_S, launchS));
  const toS = floorDay(Math.min(Math.max(lastS, firstS) + CHART.padAfterDays * DAY_S, nowS)) + DAY_S;
  return { fromS, toS };
}

/** Daily closes from OHLCV pages ([ts, o, h, l, c, v], newest first), de-duplicated, ascending, inside the window. */
export function closesFromOhlcv(pages: any[], w: ChartWindow): [number, number][] {
  const byDay = new Map<number, number>();
  for (const body of pages) {
    for (const row of body?.data?.attributes?.ohlcv_list ?? []) {
      if (!Array.isArray(row)) continue;
      const t = Number(row[0]), c = Number(row[4]);
      if (!Number.isFinite(t) || !(c > 0) || t < w.fromS || t >= w.toS) continue;
      byDay.set(floorDay(t), c);
    }
  }
  return [...byDay.entries()].sort((a, b) => a[0] - b[0]);
}

const isoDay = (iso: string) => iso.slice(0, 10);

/** Entry, exit and fall markers with plain labels; nothing is marked that the trades read do not show. */
export function chartMarkers(b: TokenBehaviour): { markers: ChartMarker[]; tradeNote: string } {
  const markers: ChartMarker[] = [];
  if (b.firstBuyAt) markers.push({ kind: "entry", at: b.firstBuyAt, text: `First buy ${isoDay(b.firstBuyAt)}` });
  if (b.lastSellAt) markers.push({ kind: "exit", at: b.lastSellAt, text: `Last sell ${isoDay(b.lastSellAt)}` });
  if (b.fall) markers.push({ kind: "fall", at: b.fall.at, text: `Closed 50% below its peak ${isoDay(b.fall.at)}` });
  const notes: string[] = [];
  if (b.buys !== undefined && b.sells !== undefined) notes.push(`${b.buys} buy${b.buys === 1 ? "" : "s"} and ${b.sells} sell${b.sells === 1 ? "" : "s"} read`);
  if (!b.firstBuyAt && b.firstTradeAt) notes.push("no buy found in its trades, so the tokens most likely arrived by transfer and there is no entry to mark");
  if (b.complete === false) notes.push(`trades read in full only up to ${b.readUntil ? isoDay(b.readUntil) : "the first window"}; later sells may be missing`);
  if (b.lastSellAt && b.complete !== false) notes.push("the last sell is the last one in the trades read");
  return { markers, tradeNote: notes.join("; ") };
}

type PageFetcher = (beforeS: number) => Promise<{ data: any; receipt: Receipt }>;

/** Fetch the closes for a window from one source, paging back from its end; at most CHART.maxPages requests. */
export async function fetchCloses(page: PageFetcher, w: ChartWindow): Promise<{ closes: [number, number][]; reachesStart: boolean; receipts: Receipt[] }> {
  const pages: any[] = [];
  const receipts: Receipt[] = [];
  let before = w.toS;
  for (let i = 0; i < CHART.maxPages; i++) {
    const r = await page(before);
    pages.push(r.data);
    receipts.push(r.receipt);
    const list: any[] = r.data?.data?.attributes?.ohlcv_list ?? [];
    const times = list.map((x) => Number(x?.[0])).filter(Number.isFinite);
    if (!times.length) break; // nothing older from this source
    const oldest = Math.min(...times);
    if (oldest <= w.fromS || oldest >= before) break;
    before = oldest;
  }
  const closes = closesFromOhlcv(pages, w);
  return { closes, reachesStart: closes.length > 0 && closes[0]![0] <= w.fromS + 2 * DAY_S, receipts };
}

/** Whether a series has a price on or before the day of the wallet's first trade (so the entry can be placed on it). */
export function coversFirstTrade(closes: [number, number][], b: TokenBehaviour): boolean {
  const first = b.firstBuyAt ?? b.firstTradeAt;
  if (!first || closes.length < 2) return false;
  return closes[0]![0] <= floorDay(Date.parse(first) / 1000);
}

/**
 * The token's own daily OHLCV first (CoinGecko picks its main pool). When that
 * does not reach back to the wallet's first trade (the main pool is newer), the
 * token's first pool is read instead. Whichever is used is named on the chart.
 */
export async function walletChart(cg: CoinGecko, b: TokenBehaviour, opts: { firstPool?: string | null; nowS?: number } = {}): Promise<WalletChart | null> {
  const window = chartWindow(b, opts.nowS ?? Math.floor(Date.now() / 1000));
  if (!window) return null;
  let got = await fetchCloses((before) => cg.tokenOhlcv(b.token, "day", { limit: 1000, beforeTimestamp: before }), window);
  let source: WalletChart["source"] = { kind: "token", pool: null };
  const receipts = [...got.receipts];
  if (!coversFirstTrade(got.closes, b) && opts.firstPool) {
    const pool = opts.firstPool;
    const alt = await fetchCloses((before) => cg.poolOhlcv(pool, "day", { limit: 1000, beforeTimestamp: before, token: b.token }), window);
    receipts.push(...alt.receipts);
    if (coversFirstTrade(alt.closes, b) || alt.closes.length > got.closes.length) {
      got = alt;
      source = { kind: "first_pool", pool };
    }
  }
  const { markers, tradeNote } = chartMarkers(b);
  return { mint: b.token, closes: got.closes, markers, window, reachesStart: got.reachesStart, source, tradeNote, receipts };
}
