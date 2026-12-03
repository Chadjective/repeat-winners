/**
 * The Repeat Winners pipeline.
 *
 *  1. Universe: the leading Solana meme tokens by market cap and 24h volume, plus celebrity coins.
 *  2. Each token's top traders (CoinGecko lists up to 50, by realized profit).
 *  3. Candidates: wallets with more than the minimum profit on 3+ different tokens.
 *  4. Infrastructure filter, before anything is called a repeat winner: CoinGecko label,
 *     continuous two-way trading, and more than 1,000 different tokens traded.
 *  5. Repeat winners: full record, current holdings, and a scan of their trades on
 *     their tokens (behaviour labels and the launch-time rule).
 *  6. "Possible insider" rules, "Held now".
 *
 * Resumable: each run keeps its own response cache and a state file under
 * <dataDir>/run/, so a crash picks up where it stopped without repeating calls.
 * The finished result goes to <dataDir>/results.json and the run folder is
 * deleted, so no CoinGecko response outlives its run.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CoinGecko } from "../engine/src/coingecko.js";
import type { Receipt, Sourced } from "../engine/src/receipts.js";
import { HttpError } from "../engine/src/http.js";
import { CallCounter, makeClient } from "./settings.js";
import {
  PARAMS, QUOTE_TOKENS, aggregateHeldNow, earlyEntryFlag, findRepeatWinners, labelFlag, launchTime,
  needsNextBalancePage, num, parseTraders, summarizeBalances, summarizePnl, zeroCostFlag,
  type EarlyEntryCheck, type Flag, type HeldNow, type Holding, type RepeatWinner, type TraderRow, type WalletRecord,
} from "./rules.js";
import {
  BEHAVIOUR, INFRA, behaviourLabels, firstFallAfter, parseWalletTrades, tokenBehaviour, tokensTradedVerdict, twoWayVerdict,
  type DailyPrices, type InfraVerdict, type LabelCount, type TokenBehaviour, type Trade,
} from "./behaviour.js";

export const RESULTS_VERSION = 2;
/** Results are refreshed before they reach CoinGecko's 24-hour limit. */
export const REFRESH_AFTER_MS = 23 * 3600_000;
export const MAX_AGE_MS = 24 * 3600_000;
const UNIVERSE_BY_MCAP = 100;
const UNIVERSE_SIZE = 150;
const MARKET_PAGES = 3;
const CONCURRENCY = 8;
/** The trade scans stop taking new work once a run has made this many calls. */
export const RUN_CALL_BUDGET = 6_000;

export interface UniverseToken {
  mint: string;
  coinId: string;
  symbol: string;
  name: string;
  marketCapUsd: number | null;
  volume24hUsd: number | null;
  marketCapRank: number | null;
  picked: ("market_cap" | "volume" | "celebrity")[];
  receiptId: string;
}

export interface WinOut {
  token: string;
  realizedUsd: number;
  unrealizedUsd: number | null;
  avgBuyUsd: number | null;
  buyCount: number;
  sellCount: number;
  buyUsd: number | null;
  sellUsd: number | null;
  receiptId: string;
  path: (string | number)[];
}

export interface WalletOut {
  rank: number;
  address: string;
  label: string | null;
  type: string | null;
  name: string | null;
  winCount: number;
  winsRealizedUsd: number;
  winTrades: number;
  wins: WinOut[];
  otherAppearances: WinOut[];
  enriched: boolean;
  record: (WalletRecord & { receiptIds: string[] }) | null;
  holdings: { totalValueUsd: number | null; items: Holding[]; receiptIds: string[] } | null;
  behaviour: TokenBehaviour[];
  labels: LabelCount[];
  flags: Flag[];
}

export interface InfraOut {
  address: string;
  label: string | null;
  type: string | null;
  name: string | null;
  winCount: number;
  winsRealizedUsd: number;
  winTrades: number;
  verdicts: InfraVerdict[];
  receiptIds: string[];
}

export interface Results {
  version: number;
  generatedAt: string;
  /** Oldest response used; the result must not be served after this + 24 hours. */
  dataAsOf: string;
  expiresAt: string;
  run: { startedAt: string; finishedAt: string; durationSec: number; calls: number; callsByEndpoint: Record<string, number>; resumed: number; tokensScanned: number; tokensFailed: { mint: string; error: string }[]; budgetReached: boolean };
  params: typeof PARAMS & { universeByMarketCap: number; universeSize: number; infra: typeof INFRA; behaviour: typeof BEHAVIOUR };
  universe: UniverseToken[];
  launches: Record<string, { at: string; pool: string; receiptId: string }>;
  traderRows: number;
  distinctWallets: number;
  candidates: number;
  winCountHistogram: Record<number, number>;
  wallets: WalletOut[];
  infrastructure: InfraOut[];
  heldNow: HeldNow[];
  flagCounts: Record<Flag["rule"] | "any", number>;
  labelCounts: Record<LabelCount["label"], number>;
  infraCounts: Record<InfraVerdict["rule"], number>;
  receipts: Record<string, Receipt>;
}

export interface RunProgress {
  stage: string;
  done: number;
  total: number;
  startedAt: string;
  calls: number;
}

interface RunState {
  startedAt: string;
  calls: number;
  resumed: number;
}

export interface PipelineOptions {
  dataDir: string;
  apiKey: string;
  baseUrl: string;
  celebrityFile?: string;
  log?: (msg: string) => void;
  onProgress?: (p: RunProgress) => void;
  /** For tests and short runs. */
  limits?: { universe?: number; enrichTop?: number };
}

export function resultsFile(dataDir: string) {
  return join(dataDir, "results.json");
}

export function readResults(dataDir: string): Results | null {
  const f = resultsFile(dataDir);
  if (!existsSync(f)) return null;
  try {
    return JSON.parse(readFileSync(f, "utf8")) as Results;
  } catch {
    return null;
  }
}

/** True when there is no usable result, or it is due for refresh. */
export function needsRun(r: Results | null, now = Date.now()): boolean {
  if (!r || r.version !== RESULTS_VERSION) return true;
  return now - Date.parse(r.dataAsOf) >= REFRESH_AFTER_MS;
}

/** Results older than 24 hours must not be shown or kept. */
export function isExpired(r: Results, now = Date.now()): boolean {
  return now - Date.parse(r.dataAsOf) >= MAX_AGE_MS;
}

export async function pool<T, R>(items: T[], n: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        out[i] = await fn(items[i]!, i);
      }
    }),
  );
  return out;
}

const errText = (e: unknown) => (e instanceof HttpError ? `HTTP ${e.status}` : e instanceof Error ? e.message.slice(0, 120) : String(e));
const DAY_S = 86_400;

/**
 * Read one wallet's trades of one token in 30-day windows from the token's
 * first pool, until the trades needed are in hand. Shared with the study script.
 */
export async function scanTrades(
  cg: CoinGecko,
  keep: <T>(s: Sourced<T>) => Sourced<T>,
  wallet: string,
  mint: string,
  launchAt: string,
  prices: DailyPrices | null,
  opts: { maxWindows?: number; untilIso?: string } = {},
): Promise<{ trades: Trade[]; complete: boolean; coveredUntil: string | null; receiptIds: string[]; firstWindowComplete: boolean }> {
  const nowS = Math.floor(Date.now() / 1000);
  let start = Math.floor(Date.parse(launchAt) / 1000);
  const trades: Trade[] = [];
  const receiptIds: string[] = [];
  let coveredUntil: string | null = null;
  let firstWindowComplete = false;
  const maxWindows = opts.maxWindows ?? BEHAVIOUR.maxWindows;
  const untilS = opts.untilIso ? Math.floor(Date.parse(opts.untilIso) / 1000) : null;
  for (let w = 0; w < maxWindows && start <= nowS; w++) {
    const end = Math.min(start + 30 * DAY_S - 1, nowS);
    let cursor: string | undefined;
    let pages = 0;
    do {
      const r = keep(await cg.walletTrades(wallet, { token: mint, from: String(start), to: String(end), perPage: 300, cursor }));
      receiptIds.push(r.receipt.id);
      trades.push(...parseWalletTrades(r.data, mint));
      cursor = (r.data as any)?.meta?.next_cursor ?? undefined;
      pages++;
    } while (cursor && pages < BEHAVIOUR.maxPagesPerWindow);
    if (cursor) return { trades, complete: false, coveredUntil, receiptIds, firstWindowComplete };
    coveredUntil = new Date(end * 1000).toISOString();
    if (w === 0) firstWindowComplete = true;
    if (untilS !== null) {
      if (end >= untilS) break;
    } else if (trades.length) {
      const first = trades.reduce((a, b) => (Date.parse(a.at) <= Date.parse(b.at) ? a : b));
      const fall = prices ? firstFallAfter(prices, first.at) : null;
      if (!fall || Date.parse(fall.at) <= end * 1000) break;
    }
    start = end + 1;
  }
  return { trades, complete: true, coveredUntil, receiptIds, firstWindowComplete };
}

export async function runPipeline(opts: PipelineOptions): Promise<Results> {
  const log = opts.log ?? ((m: string) => console.log(m));
  const runDir = join(opts.dataDir, "run");
  const stateFile = join(runDir, "state.json");
  mkdirSync(opts.dataDir, { recursive: true });

  // Resume an unfinished run if it is recent enough; otherwise start clean.
  let state: RunState | null = null;
  if (existsSync(stateFile)) {
    try {
      const s = JSON.parse(readFileSync(stateFile, "utf8")) as RunState;
      if (Date.now() - Date.parse(s.startedAt) < 12 * 3600_000) state = { ...s, resumed: s.resumed + 1 };
    } catch { /* unreadable: start clean */ }
  }
  if (!state) {
    // RW_KEEP_RUN_CACHE=1 is for development only: it reuses the last run's responses (still capped at 24 hours).
    if (process.env.RW_KEEP_RUN_CACHE !== "1") rmSync(runDir, { recursive: true, force: true });
    state = { startedAt: new Date().toISOString(), calls: 0, resumed: 0 };
    log(`run started ${state.startedAt}`);
  } else {
    log(`resuming run started ${state.startedAt} (${state.calls} calls already made)`);
  }
  mkdirSync(runDir, { recursive: true });
  const counter = new CallCounter();
  const priorCalls = state.calls;
  const saveState = () => writeFileSync(stateFile, JSON.stringify({ ...state, calls: priorCalls + counter.calls }));
  saveState();
  // Saved on every request so a crash loses no count.
  counter.onCall = saveState;
  const cg: CoinGecko = makeClient({ apiKey: opts.apiKey, baseUrl: opts.baseUrl, cacheDir: join(runDir, "cache"), counter, perMinute: 400 });
  const t0 = Date.now();
  const totalCalls = () => priorCalls + counter.calls;

  const receipts: Record<string, Receipt> = {};
  const keep = <T>(s: Sourced<T>): Sourced<T> => {
    receipts[s.receipt.id] = { ...s.receipt, fromCache: false };
    return s;
  };
  const progress = (stage: string, done: number, total: number) => {
    opts.onProgress?.({ stage, done, total, startedAt: state!.startedAt, calls: totalCalls() });
  };

  // ---- 1. Universe ----
  progress("Choosing tokens", 0, 1);
  const list = keep(await cg.coinsList(true));
  const solanaMint = new Map<string, string>();
  for (const c of list.data as any[]) {
    const m = c?.platforms?.solana;
    if (typeof m === "string" && m.length >= 32) solanaMint.set(c.id, m);
  }
  const market: { row: any; receiptId: string }[] = [];
  for (let page = 1; page <= MARKET_PAGES; page++) {
    const r = keep(await cg.coinsMarkets({ category: "solana-meme-coins", page, perPage: 250 }));
    const rows = r.data as any[];
    for (const row of rows) market.push({ row, receiptId: r.receipt.id });
    if (rows.length < 250) break;
  }
  const byMint = new Map<string, UniverseToken>();
  const candidatesTok = market
    .map(({ row, receiptId }) => ({ row, receiptId, mint: solanaMint.get(row.id) }))
    .filter((x): x is { row: any; receiptId: string; mint: string } => !!x.mint && !QUOTE_TOKENS.has(x.mint));
  const add = (c: (typeof candidatesTok)[number], why: UniverseToken["picked"][number]) => {
    const e = byMint.get(c.mint);
    if (e) { if (!e.picked.includes(why)) e.picked.push(why); return; }
    byMint.set(c.mint, {
      mint: c.mint, coinId: c.row.id, symbol: String(c.row.symbol ?? "").toUpperCase(), name: c.row.name ?? c.row.id,
      marketCapUsd: num(c.row.market_cap), volume24hUsd: num(c.row.total_volume), marketCapRank: num(c.row.market_cap_rank),
      picked: [why], receiptId: c.receiptId,
    });
  };
  const size = opts.limits?.universe ?? UNIVERSE_SIZE;
  const byMcap = [...candidatesTok].sort((a, b) => (num(b.row.market_cap) ?? 0) - (num(a.row.market_cap) ?? 0));
  for (const c of byMcap.slice(0, Math.round((size * UNIVERSE_BY_MCAP) / UNIVERSE_SIZE))) add(c, "market_cap");
  const byVol = [...candidatesTok].sort((a, b) => (num(b.row.total_volume) ?? 0) - (num(a.row.total_volume) ?? 0));
  for (const c of byVol) {
    if (byMint.size >= size) break;
    add(c, "volume");
  }
  if (opts.celebrityFile && existsSync(opts.celebrityFile) && !opts.limits?.universe) {
    const celeb = JSON.parse(readFileSync(opts.celebrityFile, "utf8")).tokens as { coingecko_id: string; symbol: string; mint: string }[];
    for (const c of celeb) {
      const hit = candidatesTok.find((x) => x.mint === c.mint);
      if (hit) add(hit, "celebrity");
      else if (!byMint.has(c.mint)) byMint.set(c.mint, { mint: c.mint, coinId: c.coingecko_id, symbol: c.symbol.toUpperCase(), name: c.coingecko_id, marketCapUsd: null, volume24hUsd: null, marketCapRank: null, picked: ["celebrity"], receiptId: list.receipt.id });
      else if (!byMint.get(c.mint)!.picked.includes("celebrity")) byMint.get(c.mint)!.picked.push("celebrity");
    }
  }
  const universe = [...byMint.values()];
  const uByMint = new Map(universe.map((u) => [u.mint, u]));
  const symbols = new Map(universe.map((u) => [u.mint, u.symbol]));
  log(`universe: ${universe.length} tokens (${market.length} market rows, ${candidatesTok.length} with a Solana address)`);

  // ---- 2. Top traders per token ----
  const failed: { mint: string; error: string }[] = [];
  const rows: TraderRow[] = [];
  let done = 0;
  await pool(universe, CONCURRENCY, async (u) => {
    try {
      const r = keep(await cg.topTraders(u.mint, { traders: "max", sort: "realized_pnl_usd_desc", labels: true }));
      rows.push(...parseTraders(u.mint, r.data, r.receipt.id));
    } catch (e) {
      failed.push({ mint: u.mint, error: errText(e) });
    }
    progress("Reading top traders", ++done, universe.length);
  });
  log(`top traders: ${rows.length} rows from ${universe.length - failed.length} tokens (${failed.length} failed); calls so far ${totalCalls()}`);

  // ---- 3. Candidates ----
  const found = findRepeatWinners(rows);
  const rowsByWallet = new Map<string, TraderRow[]>();
  for (const r of rows) rowsByWallet.set(r.address, [...(rowsByWallet.get(r.address) ?? []), r]);
  const distinctWallets = rowsByWallet.size;
  log(`candidates: ${found.winners.length + found.excluded.length} wallets with ${PARAMS.minWinningTokens}+ winning tokens (of ${distinctWallets})`);

  // ---- 4. Infrastructure filter ----
  const infrastructure: InfraOut[] = found.excluded.map((x) => {
    const w = rowsByWallet.get(x.address) ?? [];
    const wins = w.filter((r) => r.realizedUsd > PARAMS.minProfitUsd);
    return {
      address: x.address, label: x.label, type: x.type, name: null, winCount: x.winCount,
      winsRealizedUsd: wins.reduce((s, r) => s + r.realizedUsd, 0), winTrades: wins.reduce((s, r) => s + r.buyCount + r.sellCount, 0),
      verdicts: [{ rule: "coingecko_label" as const, reason: x.reason }], receiptIds: wins.slice(0, 3).map((r) => r.receiptId),
    };
  });
  const toInfra = (w: RepeatWinner, verdicts: InfraVerdict[], extra: string[] = []): InfraOut => ({
    address: w.address, label: w.label, type: w.type, name: w.name, winCount: w.winCount, winsRealizedUsd: w.winsRealizedUsd, winTrades: w.winTrades,
    verdicts, receiptIds: [...w.wins.slice(0, 3).map((r) => r.receiptId), ...extra],
  });
  const afterFree: RepeatWinner[] = [];
  for (const w of found.winners) {
    const v = twoWayVerdict(rowsByWallet.get(w.address) ?? [], w.winTrades);
    if (v) infrastructure.push(toInfra(w, [v]));
    else afterFree.push(w);
  }
  // Rule A needs the wallet record; its first page is also the first page of the full record.
  const pnlFirst = new Map<string, Sourced<any>>();
  done = 0;
  await pool(afterFree, CONCURRENCY, async (w) => {
    try { pnlFirst.set(w.address, keep(await cg.walletPnl(w.address, { page: 1, perPage: 300 }))); }
    catch (e) { log(`  record failed for ${w.address}: ${errText(e)}`); }
    progress("Checking for infrastructure", ++done, afterFree.length);
  });
  const winners: RepeatWinner[] = [];
  for (const w of afterFree) {
    const first = pnlFirst.get(w.address);
    const v = tokensTradedVerdict(num((first?.data as any)?.data?.attributes?.total_tokens));
    if (v) infrastructure.push(toInfra(w, [v], [first!.receipt.id]));
    else winners.push(w);
  }
  infrastructure.sort((a, b) => b.winCount - a.winCount || b.winsRealizedUsd - a.winsRealizedUsd);
  const infraCounts = { tokens_traded: 0, coingecko_label: 0, two_way_trading: 0 };
  for (const i of infrastructure) for (const v of i.verdicts) infraCounts[v.rule]++;
  log(`infrastructure set aside: ${infrastructure.length} ${JSON.stringify(infraCounts)}; repeat winners: ${winners.length}; calls so far ${totalCalls()}`);

  // ---- 5. Records, holdings and trade scans for the repeat winners ----
  const top = winners.slice(0, opts.limits?.enrichTop ?? PARAMS.enrichTop);
  const records = new Map<string, WalletOut["record"]>();
  const holdings = new Map<string, WalletOut["holdings"]>();
  done = 0;
  await pool(top, CONCURRENCY, async (w) => {
    try {
      const first = pnlFirst.get(w.address);
      if (first) {
        const pages: any[] = [first.data];
        const ids: string[] = [first.receipt.id];
        for (let page = 2; page <= PARAMS.pnlMaxPages && ((pages.at(-1) as any)?.data?.attributes?.token_stats?.length ?? 0) >= 300; page++) {
          const r = keep(await cg.walletPnl(w.address, { page, perPage: 300 }));
          pages.push(r.data);
          ids.push(r.receipt.id);
        }
        records.set(w.address, { ...summarizePnl(pages), receiptIds: ids });
      }
    } catch (e) { log(`  record failed for ${w.address}: ${errText(e)}`); }
    try {
      const pages: any[] = [];
      const ids: string[] = [];
      for (let page = 1; page <= PARAMS.balanceMaxPages; page++) {
        const r = keep(await cg.walletBalances(w.address, { page, perPage: 100 }));
        pages.push(r.data);
        ids.push(r.receipt.id);
        if (!needsNextBalancePage(r.data, 100)) break;
      }
      const s = summarizeBalances(pages);
      holdings.set(w.address, { totalValueUsd: s.totalValueUsd, items: s.holdings, receiptIds: ids });
    } catch (e) { log(`  holdings failed for ${w.address}: ${errText(e)}`); }
    progress("Reading records and holdings", ++done, top.length);
  });
  log(`records and holdings for ${top.length} repeat winners; calls so far ${totalCalls()}`);

  // Launch times and daily prices, read once per token.
  const launches = new Map<string, Promise<{ at: string; pool: string; receiptId: string } | null>>();
  const launchOf = (mint: string) => {
    if (!launches.has(mint)) launches.set(mint, (async () => {
      try {
        const r = keep(await cg.tokenPools(mint));
        const l = launchTime((r.data as any)?.data ?? []);
        return l ? { ...l, receiptId: r.receipt.id } : null;
      } catch { return null; }
    })());
    return launches.get(mint)!;
  };
  const charts = new Map<string, Promise<{ prices: DailyPrices; receiptId: string } | null>>();
  const chartOf = (mint: string) => {
    const coinId = uByMint.get(mint)?.coinId;
    if (!coinId) return Promise.resolve(null);
    if (!charts.has(mint)) charts.set(mint, (async () => {
      try {
        const r = keep(await cg.coinMarketChart(coinId, "max"));
        const prices = ((r.data as any)?.prices ?? []).filter((p: any) => Array.isArray(p) && p[1] > 0) as DailyPrices;
        return { prices, receiptId: r.receipt.id };
      } catch { return null; }
    })());
    return charts.get(mint)!;
  };

  const behaviour = new Map<string, TokenBehaviour[]>();
  let budgetReached = false;
  done = 0;
  await pool(top, CONCURRENCY, async (w) => {
    const list: TokenBehaviour[] = [];
    // Its tokens in the scan, largest realized results (either way) first.
    const tokens = [...(rowsByWallet.get(w.address) ?? [])].sort((a, b) => Math.abs(b.realizedUsd) - Math.abs(a.realizedUsd)).slice(0, BEHAVIOUR.maxTokensPerWallet);
    for (const row of tokens) {
      if (totalCalls() >= RUN_CALL_BUDGET) { budgetReached = true; break; }
      const launch = await launchOf(row.token);
      const chart = await chartOf(row.token);
      if (!launch) { list.push(tokenBehaviour({ token: row.token, launchAt: null, trades: [], complete: false, coveredUntil: null, prices: null, receiptIds: [] })); continue; }
      try {
        const scan = await scanTrades(cg, keep, w.address, row.token, launch.at, chart?.prices ?? null);
        const b = tokenBehaviour({
          token: row.token, launchAt: launch.at, trades: scan.trades, complete: scan.complete, coveredUntil: scan.coveredUntil,
          prices: chart?.prices ?? null, receiptIds: [launch.receiptId, ...(chart ? [chart.receiptId] : []), ...scan.receiptIds],
        });
        // A complete first 30-day window with no buy in the first 24 hours settles early entry as "no",
        // even when later windows were too busy or too long to read.
        const earlyBuy = scan.trades.some((t) => t.kind === "buy" && Date.parse(t.at) - Date.parse(launch.at) <= BEHAVIOUR.earlyEntryHours * 3_600_000);
        if (b.earlyEntry === null && scan.firstWindowComplete && !earlyBuy && row.buyCount > 0) { b.earlyEntry = false; b.earlyEntrySkip = null; }
        list.push(b);
      } catch {
        list.push(tokenBehaviour({ token: row.token, launchAt: launch.at, trades: [], complete: false, coveredUntil: null, prices: null, receiptIds: [launch.receiptId] }));
      }
    }
    behaviour.set(w.address, list);
    progress("Reading trades", ++done, top.length);
  });
  log(`trade scans done${budgetReached ? " (call budget reached; some tokens not scanned)" : ""}; calls so far ${totalCalls()}`);

  // ---- 6. Labels, flags and output ----
  const toOut = (r: TraderRow): WinOut => ({
    token: r.token, realizedUsd: r.realizedUsd, unrealizedUsd: r.unrealizedUsd, avgBuyUsd: r.avgBuyUsd, buyCount: r.buyCount, sellCount: r.sellCount,
    buyUsd: r.buyUsd, sellUsd: r.sellUsd, receiptId: r.receiptId, path: ["data", "attributes", "traders", r.index],
  });
  const enrichedSet = new Set(top.map((w) => w.address));
  const wallets: WalletOut[] = winners.map((w, i) => {
    const b = behaviour.get(w.address) ?? [];
    const record = records.get(w.address) ?? null;
    const winSet = new Set(w.wins.map((r) => r.token));
    const checks: EarlyEntryCheck[] = b
      .filter((x) => x.hoursAfterLaunch !== null && winSet.has(x.token))
      .map((x) => ({ token: x.token, launchAt: x.launchAt, firstBuyAt: x.firstBuyAt, minutesAfterLaunch: x.hoursAfterLaunch! * 60, truncated: false, receiptIds: x.receiptIds }));
    const flags = [zeroCostFlag(w, symbols), earlyEntryFlag(checks, symbols), labelFlag(w)].filter((f): f is Flag => !!f);
    return {
      rank: i + 1, address: w.address, label: w.label, type: w.type, name: w.name, winCount: w.winCount, winsRealizedUsd: w.winsRealizedUsd, winTrades: w.winTrades,
      wins: w.wins.map(toOut), otherAppearances: w.otherAppearances.map(toOut), enriched: enrichedSet.has(w.address),
      record, holdings: holdings.get(w.address) ?? null, behaviour: b,
      labels: enrichedSet.has(w.address) ? behaviourLabels(b, record) : [], flags,
    };
  });
  const flagCounts = { zero_cost: 0, early_entry: 0, coingecko_label: 0, any: 0 };
  const labelCounts = { early_entrant: 0, early_exiter: 0, consistent_winner: 0 };
  for (const w of wallets) {
    for (const f of w.flags) flagCounts[f.rule]++;
    if (w.flags.length) flagCounts.any++;
    for (const l of w.labels) if (l.given) labelCounts[l.label]++;
  }
  const heldNow = aggregateHeldNow(wallets.filter((w) => w.holdings).map((w) => ({ address: w.address, holdings: w.holdings!.items })));
  const launchesOut: Results["launches"] = {};
  for (const [mint, p] of launches) { const l = await p; if (l) launchesOut[mint] = l; }

  const finishedAt = new Date().toISOString();
  const fetchedTimes = Object.values(receipts).map((r) => Date.parse(r.fetchedAt)).filter(Number.isFinite);
  const dataAsOf = new Date(Math.min(...fetchedTimes)).toISOString();
  const calls = totalCalls();
  const results: Results = {
    version: RESULTS_VERSION,
    generatedAt: finishedAt,
    dataAsOf,
    expiresAt: new Date(Date.parse(dataAsOf) + MAX_AGE_MS).toISOString(),
    run: {
      startedAt: state.startedAt, finishedAt, durationSec: Math.round((Date.now() - Date.parse(state.startedAt)) / 1000), calls,
      callsByEndpoint: counter.byEndpoint, resumed: state.resumed, tokensScanned: universe.length - failed.length, tokensFailed: failed, budgetReached,
    },
    params: { ...PARAMS, universeByMarketCap: UNIVERSE_BY_MCAP, universeSize: UNIVERSE_SIZE, infra: INFRA, behaviour: BEHAVIOUR },
    universe,
    launches: launchesOut,
    traderRows: rows.length,
    distinctWallets,
    candidates: found.winners.length + found.excluded.length,
    winCountHistogram: found.winCountHistogram,
    wallets,
    infrastructure,
    heldNow,
    flagCounts,
    labelCounts,
    infraCounts,
    receipts,
  };
  const tmp = resultsFile(opts.dataDir) + ".tmp";
  writeFileSync(tmp, JSON.stringify(results));
  renameSync(tmp, resultsFile(opts.dataDir));
  if (process.env.RW_KEEP_RUN_CACHE !== "1") rmSync(runDir, { recursive: true, force: true });
  else rmSync(stateFile, { force: true });
  log(`run done in ${Math.round((Date.now() - t0) / 1000)}s this session (${results.run.durationSec}s since start): ${calls} CoinGecko calls ${JSON.stringify(counter.byEndpoint)}; ${wallets.length} repeat winners, ${infrastructure.length} set aside as infrastructure; labels ${JSON.stringify(labelCounts)}; flags ${JSON.stringify(flagCounts)}`);
  return results;
}
