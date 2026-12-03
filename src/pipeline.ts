/**
 * The Repeat Winners pipeline: pick the meme-token universe, read each token's
 * top traders, find wallets that took profit on many tokens, read the top
 * wallets' full records and holdings, and apply the "possible insider" rules.
 *
 * Resumable: each run keeps its own response cache and a state file under
 * <dataDir>/run/, so a crash picks up where it stopped without repeating calls.
 * The finished result is written to <dataDir>/results.json and the run folder
 * is deleted, so no CoinGecko response outlives its run.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CoinGecko } from "../engine/src/coingecko.js";
import type { Receipt, Sourced } from "../engine/src/receipts.js";
import { HttpError } from "../engine/src/http.js";
import { CallCounter, makeClient } from "./settings.js";
import {
  PARAMS, QUOTE_TOKENS, aggregateHeldNow, earliestBuy, earlyEntryFlag, findRepeatWinners, labelFlag, launchTime,
  highActivityReason, minutesBetween, needsNextBalancePage, num, parseTraders, summarizeBalances, summarizePnl, zeroCostFlag,
  type EarlyEntryCheck, type Flag, type HeldNow, type Holding, type RepeatWinner, type TraderRow, type WalletRecord,
} from "./rules.js";

export const RESULTS_VERSION = 1;
/** Results are refreshed before they reach CoinGecko's 24-hour limit. */
export const REFRESH_AFTER_MS = 23 * 3600_000;
export const MAX_AGE_MS = 24 * 3600_000;
const UNIVERSE_BY_MCAP = 100;
const UNIVERSE_SIZE = 150;
const MARKET_PAGES = 3;
const CONCURRENCY = 6;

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
  /** Why this account is listed separately as high-activity, or null. */
  highActivity: string | null;
  wins: WinOut[];
  otherAppearances: WinOut[];
  enriched: boolean;
  record: (WalletRecord & { receiptIds: string[] }) | null;
  holdings: { totalValueUsd: number | null; items: Holding[]; receiptIds: string[] } | null;
  earlyChecks: EarlyEntryCheck[];
  flags: Flag[];
}

export interface Results {
  version: number;
  generatedAt: string;
  /** Oldest response used; the result must not be served after this + 24 hours. */
  dataAsOf: string;
  expiresAt: string;
  run: { startedAt: string; finishedAt: string; durationSec: number; calls: number; callsByEndpoint: Record<string, number>; resumed: number; tokensScanned: number; tokensFailed: { mint: string; error: string }[] };
  params: typeof PARAMS & { universeByMarketCap: number; universeSize: number };
  universe: UniverseToken[];
  traderRows: number;
  distinctWallets: number;
  winCountHistogram: Record<number, number>;
  wallets: WalletOut[];
  excluded: { address: string; label: string | null; type: string | null; winCount: number; reason: string }[];
  heldNow: HeldNow[];
  /** Counted over the main list (high-activity accounts left out). */
  flagCounts: Record<Flag["rule"] | "any", number>;
  peopleCount: number;
  highActivityCount: number;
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

async function pool<T, R>(items: T[], n: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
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
  const cg: CoinGecko = makeClient({ apiKey: opts.apiKey, baseUrl: opts.baseUrl, cacheDir: join(runDir, "cache"), counter });
  const t0 = Date.now();

  const receipts: Record<string, Receipt> = {};
  const keep = <T>(s: Sourced<T>): Sourced<T> => {
    receipts[s.receipt.id] = { ...s.receipt, fromCache: false };
    return s;
  };
  let lastSave = 0;
  const progress = (stage: string, done: number, total: number) => {
    opts.onProgress?.({ stage, done, total, startedAt: state!.startedAt, calls: priorCalls + counter.calls });
    if (Date.now() - lastSave > 5000) { lastSave = Date.now(); saveState(); }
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
  const candidates = market
    .map(({ row, receiptId }) => ({ row, receiptId, mint: solanaMint.get(row.id) }))
    .filter((x): x is { row: any; receiptId: string; mint: string } => !!x.mint && !QUOTE_TOKENS.has(x.mint));
  const add = (c: (typeof candidates)[number], why: UniverseToken["picked"][number]) => {
    const e = byMint.get(c.mint);
    if (e) { if (!e.picked.includes(why)) e.picked.push(why); return; }
    byMint.set(c.mint, {
      mint: c.mint, coinId: c.row.id, symbol: String(c.row.symbol ?? "").toUpperCase(), name: c.row.name ?? c.row.id,
      marketCapUsd: num(c.row.market_cap), volume24hUsd: num(c.row.total_volume), marketCapRank: num(c.row.market_cap_rank),
      picked: [why], receiptId: c.receiptId,
    });
  };
  const size = opts.limits?.universe ?? UNIVERSE_SIZE;
  const byMcap = [...candidates].sort((a, b) => (num(b.row.market_cap) ?? 0) - (num(a.row.market_cap) ?? 0));
  for (const c of byMcap.slice(0, Math.round((size * UNIVERSE_BY_MCAP) / UNIVERSE_SIZE))) add(c, "market_cap");
  const byVol = [...candidates].sort((a, b) => (num(b.row.total_volume) ?? 0) - (num(a.row.total_volume) ?? 0));
  for (const c of byVol) {
    if (byMint.size >= size) break;
    add(c, "volume");
  }
  if (opts.celebrityFile && existsSync(opts.celebrityFile) && !opts.limits?.universe) {
    const celeb = JSON.parse(readFileSync(opts.celebrityFile, "utf8")).tokens as { coingecko_id: string; symbol: string; mint: string }[];
    for (const c of celeb) {
      const hit = candidates.find((x) => x.mint === c.mint);
      if (hit) add(hit, "celebrity");
      else if (!byMint.has(c.mint)) byMint.set(c.mint, { mint: c.mint, coinId: c.coingecko_id, symbol: c.symbol.toUpperCase(), name: c.coingecko_id, marketCapUsd: null, volume24hUsd: null, marketCapRank: null, picked: ["celebrity"], receiptId: list.receipt.id });
      else add({ row: {}, receiptId: "", mint: c.mint }, "celebrity");
    }
  }
  const universe = [...byMint.values()];
  const symbols = new Map(universe.map((u) => [u.mint, u.symbol]));
  log(`universe: ${universe.length} tokens (${market.length} market rows, ${candidates.length} with a Solana address)`);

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
  log(`top traders: ${rows.length} rows from ${universe.length - failed.length} tokens (${failed.length} failed); calls so far ${counter.calls}`);

  // ---- 3. Repeat winners ----
  const { winners, excluded, winCountHistogram } = findRepeatWinners(rows);
  const distinctWallets = new Set(rows.map((r) => r.address)).size;
  log(`repeat winners: ${winners.length} (of ${distinctWallets} wallets); excluded by CoinGecko label/type: ${excluded.length}`);

  // ---- 4. Enrich the top wallets ----
  // High-activity accounts (by trade count, which costs nothing to check) are not enriched.
  const enrichN = opts.limits?.enrichTop ?? PARAMS.enrichTop;
  const top = winners.filter((w) => !highActivityReason(w.winTrades, null)).slice(0, enrichN);
  const enrichedSet = new Set(top.map((w) => w.address));
  const records = new Map<string, WalletOut["record"]>();
  const holdings = new Map<string, WalletOut["holdings"]>();
  const earlyChecks = new Map<string, EarlyEntryCheck[]>();
  done = 0;
  await pool(top, CONCURRENCY, async (w) => {
    try {
      const pages: any[] = [];
      const ids: string[] = [];
      for (let page = 1; page <= PARAMS.pnlMaxPages; page++) {
        const r = keep(await cg.walletPnl(w.address, { page, perPage: 300 }));
        pages.push(r.data);
        ids.push(r.receipt.id);
        const n = (r.data as any)?.data?.attributes?.token_stats?.length ?? 0;
        if (n < 300) break;
      }
      records.set(w.address, { ...summarizePnl(pages), receiptIds: ids });
    } catch (e) {
      log(`  record failed for ${w.address}: ${errText(e)}`);
    }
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
    } catch (e) {
      log(`  holdings failed for ${w.address}: ${errText(e)}`);
    }
    progress("Reading wallet records and holdings", ++done, top.length);
  });
  log(`enriched ${top.length} wallets; calls so far ${counter.calls}`);

  // ---- 5. Early-entry rule (top wallets only: it costs one call per winning token checked) ----
  const launches = new Map<string, Promise<{ at: string; pool: string; receiptId: string } | null>>();
  const launchOf = (mint: string) => {
    if (!launches.has(mint)) {
      launches.set(mint, (async () => {
        try {
          const r = keep(await cg.tokenPools(mint));
          const l = launchTime((r.data as any)?.data ?? []);
          return l ? { ...l, receiptId: r.receipt.id } : null;
        } catch {
          return null;
        }
      })());
    }
    return launches.get(mint)!;
  };
  done = 0;
  await pool(top, CONCURRENCY, async (w) => {
    const checks: EarlyEntryCheck[] = [];
    for (const win of w.wins.slice(0, PARAMS.earlyMaxTokensChecked)) {
      const launch = await launchOf(win.token);
      if (!launch) { checks.push({ token: win.token, launchAt: null, firstBuyAt: null, minutesAfterLaunch: null, truncated: false, receiptIds: [] }); continue; }
      const from = Math.floor(Date.parse(launch.at) / 1000);
      try {
        const r = keep(await cg.walletTrades(w.address, { token: win.token, from: String(from), to: String(from + PARAMS.earlyMinutes * 60), perPage: 300 }));
        const trades: any[] = (r.data as any)?.data ?? [];
        const first = earliestBuy(trades, w.address, win.token);
        checks.push({
          token: win.token, launchAt: launch.at, firstBuyAt: first,
          minutesAfterLaunch: first ? minutesBetween(launch.at, first) : null,
          truncated: !!(r.data as any)?.meta?.next_cursor,
          receiptIds: [launch.receiptId, r.receipt.id],
        });
      } catch (e) {
        checks.push({ token: win.token, launchAt: launch.at, firstBuyAt: null, minutesAfterLaunch: null, truncated: false, receiptIds: [launch.receiptId] });
      }
    }
    earlyChecks.set(w.address, checks);
    progress("Checking launch-time buys", ++done, top.length);
  });
  log(`early-entry checks done; calls so far ${counter.calls}`);

  // ---- 6. Flags and output ----
  const toOut = (r: TraderRow) => ({
    token: r.token, realizedUsd: r.realizedUsd, unrealizedUsd: r.unrealizedUsd, avgBuyUsd: r.avgBuyUsd, buyCount: r.buyCount, sellCount: r.sellCount,
    buyUsd: r.buyUsd, sellUsd: r.sellUsd, receiptId: r.receiptId, path: ["data", "attributes", "traders", r.index],
  });
  const wallets: WalletOut[] = winners.map((w: RepeatWinner) => {
    const checks = earlyChecks.get(w.address) ?? [];
    const flags = [zeroCostFlag(w, symbols), earlyEntryFlag(checks, symbols), labelFlag(w)].filter((f): f is Flag => !!f);
    const record = records.get(w.address) ?? null;
    return {
      rank: 0, address: w.address, label: w.label, type: w.type, name: w.name, winCount: w.winCount, winsRealizedUsd: w.winsRealizedUsd,
      winTrades: w.winTrades, highActivity: highActivityReason(w.winTrades, record?.totalTokens ?? null),
      wins: w.wins.map(toOut), otherAppearances: w.otherAppearances.map(toOut), enriched: enrichedSet.has(w.address),
      record, holdings: holdings.get(w.address) ?? null, earlyChecks: checks, flags,
    };
  });
  // Ranks are counted separately for the main list and for high-activity accounts.
  let rankPeople = 0, rankBusy = 0;
  for (const w of wallets) w.rank = w.highActivity ? ++rankBusy : ++rankPeople;
  const flagCounts = { zero_cost: 0, early_entry: 0, coingecko_label: 0, any: 0 };
  for (const w of wallets.filter((x) => !x.highActivity)) {
    for (const f of w.flags) flagCounts[f.rule]++;
    if (w.flags.length) flagCounts.any++;
  }
  const heldNow = aggregateHeldNow(wallets.filter((w) => w.holdings && !w.highActivity).map((w) => ({ address: w.address, holdings: w.holdings!.items })));

  const finishedAt = new Date().toISOString();
  const fetchedTimes = Object.values(receipts).map((r) => Date.parse(r.fetchedAt)).filter(Number.isFinite);
  const dataAsOf = new Date(Math.min(...fetchedTimes)).toISOString();
  const calls = priorCalls + counter.calls;
  const results: Results = {
    version: RESULTS_VERSION,
    generatedAt: finishedAt,
    dataAsOf,
    expiresAt: new Date(Date.parse(dataAsOf) + MAX_AGE_MS).toISOString(),
    run: {
      startedAt: state.startedAt, finishedAt, durationSec: Math.round((Date.now() - Date.parse(state.startedAt)) / 1000), calls,
      callsByEndpoint: counter.byEndpoint, resumed: state.resumed, tokensScanned: universe.length - failed.length, tokensFailed: failed,
    },
    params: { ...PARAMS, universeByMarketCap: UNIVERSE_BY_MCAP, universeSize: UNIVERSE_SIZE },
    universe,
    traderRows: rows.length,
    distinctWallets,
    winCountHistogram,
    wallets,
    excluded,
    heldNow,
    flagCounts,
    peopleCount: rankPeople,
    highActivityCount: rankBusy,
    receipts,
  };
  const tmp = resultsFile(opts.dataDir) + ".tmp";
  writeFileSync(tmp, JSON.stringify(results));
  renameSync(tmp, resultsFile(opts.dataDir));
  if (process.env.RW_KEEP_RUN_CACHE !== "1") rmSync(runDir, { recursive: true, force: true });
  else rmSync(stateFile, { force: true });
  log(`run done in ${Math.round((Date.now() - t0) / 1000)}s this session (${results.run.durationSec}s since start): ${calls} CoinGecko calls ${JSON.stringify(counter.byEndpoint)}; ${wallets.length} repeat winners (${rankPeople} main list, ${rankBusy} high-activity); flags ${JSON.stringify(flagCounts)}`);
  return results;
}
