/**
 * Token check ("who's in"): for one token, which repeat winners hold it or
 * traded it, how early each one entered, and whether they bought or sold in
 * the last 24 hours and 7 days. Live CoinGecko calls: three for the token,
 * then at most two per matched wallet (first MAX_WALLETS wallets by rank).
 */
import type { CoinGecko } from "../engine/src/coingecko.js";
import type { Receipt, Sourced } from "../engine/src/receipts.js";
import { launchTime, num, PARAMS } from "./rules.js";
import { parseWalletTrades, type Trade } from "./behaviour.js";
import type { Results, WalletOut } from "./pipeline.js";

export const MAX_WALLETS = 6;
const HOUR = 3_600_000;

export interface Net {
  buys: number;
  sells: number;
  boughtUsd: number;
  soldUsd: number;
  netUsd: number;
}

/** Net buying (positive) or selling (negative) in USD over trades since `sinceMs`. */
export function netFlow(trades: Trade[], sinceMs: number): Net {
  const t = trades.filter((x) => Date.parse(x.at) >= sinceMs);
  const bought = t.filter((x) => x.kind === "buy").reduce((s, x) => s + (x.usd ?? 0), 0);
  const sold = t.filter((x) => x.kind === "sell").reduce((s, x) => s + (x.usd ?? 0), 0);
  return { buys: t.filter((x) => x.kind === "buy").length, sells: t.filter((x) => x.kind === "sell").length, boughtUsd: bought, soldUsd: sold, netUsd: bought - sold };
}

export interface Entry {
  /** "measured": exact first buy; "within30d": bought in the first 30 days, exact time not read; "after30d": no buy in the first 30 days; "unknown". */
  kind: "measured" | "within30d" | "after30d" | "unknown";
  firstBuyAt: string | null;
  hoursAfterLaunch: number | null;
  source: "daily_scan" | "live";
  receiptIds: string[];
}

export interface MatchedWallet {
  address: string;
  rank: number;
  why: ("top_trader" | "traded_last_24h" | "holds_now")[];
  labels: string[];
  insiderStatements: string[];
  topTrader: { realizedUsd: number; unrealizedUsd: number | null; buyCount: number; sellCount: number; receiptId: string } | null;
  holdingUsd: number | null;
  holdingReceiptIds: string[];
  entry: Entry | null;
  net24h: Net | null;
  net7d: Net | null;
  /** More trades in the last 7 days than one page holds: the net figures cover the newest 300 only. */
  net7dPartial: boolean;
  netReceiptIds: string[];
  checked: boolean;
}

export interface TokenCheck {
  mint: string;
  symbol: string | null;
  name: string | null;
  launchAt: string | null;
  checkedAt: string;
  listAsOf: string;
  repeatWinnersInList: number;
  matched: MatchedWallet[];
  summary: { matched: number; checked: number; netBuyers24h: number; netSellers24h: number; netBuyers7d: number; netSellers7d: number; netUsd24h: number; netUsd7d: number };
  calls: number;
  durationMs: number;
  links: { sentinel: string; jupiter: string };
  receipts: Record<string, Receipt>;
}

export async function tokenCheck(cg: CoinGecko, results: Results, mint: string): Promise<TokenCheck> {
  const t0 = Date.now();
  let live = 0;
  const receipts: Record<string, Receipt> = {};
  const keep = <T>(s: Sourced<T>): Sourced<T> => { receipts[s.receipt.id] = s.receipt; if (!s.receipt.fromCache) live++; return s; };
  const soft = async <T>(p: Promise<Sourced<T>>): Promise<Sourced<T> | null> => { try { return keep(await p); } catch { return null; } };

  const [tt, trades24, pools] = await Promise.all([
    soft(cg.topTraders(mint, { traders: "max", sort: "realized_pnl_usd_desc", labels: true })),
    soft(cg.tokenTrades(mint)),
    soft(cg.tokenPools(mint)),
  ]);
  const poolList: any[] = (pools?.data as any)?.data ?? [];
  if (!tt && !trades24 && !poolList.length) throw Object.assign(new Error("CoinGecko has no on-chain data for that address."), { status: 404 });
  const launch = launchTime(poolList);
  const u = results.universe.find((x) => x.mint === mint);
  const mainPoolName: string | undefined = poolList[0]?.attributes?.name;
  const symbol = u?.symbol ?? (mainPoolName ? mainPoolName.split(" / ")[0]!.replace(/^\$/, "") : null);

  const byAddr = new Map(results.wallets.map((w) => [w.address, w]));
  const found = new Map<string, MatchedWallet>();
  const touch = (w: WalletOut): MatchedWallet => {
    let m = found.get(w.address);
    if (!m) {
      m = {
        address: w.address, rank: w.rank, why: [],
        labels: w.labels.filter((l) => l.given).map((l) => l.text),
        insiderStatements: w.flags.map((f) => f.statement),
        topTrader: null, holdingUsd: null, holdingReceiptIds: [], entry: null, net24h: null, net7d: null, net7dPartial: false, netReceiptIds: [], checked: false,
      };
      found.set(w.address, m);
    }
    return m;
  };
  (((tt?.data as any)?.data?.attributes?.traders ?? []) as any[]).forEach((t) => {
    const w = byAddr.get(t.address);
    if (!w) return;
    const m = touch(w);
    m.why.push("top_trader");
    m.topTrader = { realizedUsd: num(t.realized_pnl_usd) ?? 0, unrealizedUsd: num(t.unrealized_pnl_usd), buyCount: num(t.total_buy_count) ?? 0, sellCount: num(t.total_sell_count) ?? 0, receiptId: tt!.receipt.id };
  });
  for (const t of ((trades24?.data as any)?.data ?? []) as any[]) {
    const w = byAddr.get(t?.attributes?.tx_from_address);
    if (!w) continue;
    const m = touch(w);
    if (!m.why.includes("traded_last_24h")) m.why.push("traded_last_24h");
  }
  for (const w of results.wallets) {
    const h = w.holdings?.items.find((x) => x.mint === mint);
    if (!h) continue;
    const m = touch(w);
    m.why.push("holds_now");
    m.holdingUsd = h.valueUsd;
    m.holdingReceiptIds = w.holdings!.receiptIds;
    for (const id of m.holdingReceiptIds) if (results.receipts[id]) receipts[id] = results.receipts[id]!;
  }

  const matched = [...found.values()].sort((a, b) => a.rank - b.rank);
  const nowMs = Date.now();
  await Promise.all(matched.slice(0, MAX_WALLETS).map(async (m) => {
    m.checked = true;
    // Last 7 days of this wallet's trades in this token (no range = the last 7 days).
    const recent = await soft(cg.walletTrades(m.address, { token: mint, perPage: 300 }));
    if (recent) {
      const tr = parseWalletTrades(recent.data, mint);
      m.net24h = netFlow(tr, nowMs - 24 * HOUR);
      m.net7d = netFlow(tr, nowMs - 7 * 24 * HOUR);
      m.net7dPartial = !!(recent.data as any)?.meta?.next_cursor;
      m.netReceiptIds = [recent.receipt.id];
    }
    // Entry: from the daily scan when it covered this token, else one live read of the first 30 days.
    const scanned = byAddr.get(m.address)?.behaviour.find((b) => b.token === mint && b.firstBuyAt);
    if (scanned) {
      m.entry = { kind: "measured", firstBuyAt: scanned.firstBuyAt, hoursAfterLaunch: scanned.hoursAfterLaunch, source: "daily_scan", receiptIds: scanned.receiptIds.slice(0, 1).concat(scanned.receiptIds.slice(-1)) };
      for (const id of m.entry.receiptIds) if (results.receipts[id]) receipts[id] = results.receipts[id]!;
    } else if (launch) {
      const from = Math.floor(Date.parse(launch.at) / 1000);
      const first = await soft(cg.walletTrades(m.address, { token: mint, from: String(from), to: String(Math.min(from + 30 * 86_400 - 1, Math.floor(nowMs / 1000))), perPage: 300 }));
      if (first) {
        const tr = parseWalletTrades(first.data, mint).filter((t) => t.kind === "buy").sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
        const more = !!(first.data as any)?.meta?.next_cursor;
        const ids = [pools!.receipt.id, first.receipt.id];
        if (tr.length && !more) m.entry = { kind: "measured", firstBuyAt: tr[0]!.at, hoursAfterLaunch: (Date.parse(tr[0]!.at) - Date.parse(launch.at)) / HOUR, source: "live", receiptIds: ids };
        else if (more) m.entry = { kind: "within30d", firstBuyAt: null, hoursAfterLaunch: null, source: "live", receiptIds: ids };
        else m.entry = { kind: "after30d", firstBuyAt: null, hoursAfterLaunch: null, source: "live", receiptIds: ids };
      }
    }
  }));

  const checked = matched.filter((m) => m.net24h);
  const summary = {
    matched: matched.length,
    checked: checked.length,
    netBuyers24h: checked.filter((m) => m.net24h!.netUsd > 0).length,
    netSellers24h: checked.filter((m) => m.net24h!.netUsd < 0).length,
    netBuyers7d: checked.filter((m) => m.net7d!.netUsd > 0).length,
    netSellers7d: checked.filter((m) => m.net7d!.netUsd < 0).length,
    netUsd24h: checked.reduce((s, m) => s + m.net24h!.netUsd, 0),
    netUsd7d: checked.reduce((s, m) => s + m.net7d!.netUsd, 0),
  };
  return {
    mint, symbol, name: u?.name ?? null, launchAt: launch?.at ?? null, checkedAt: new Date().toISOString(), listAsOf: results.dataAsOf,
    repeatWinnersInList: results.wallets.length, matched, summary,
    calls: live, durationMs: Date.now() - t0,
    links: { sentinel: `https://avoid-sentinel-production.up.railway.app/#/?mint=${mint}`, jupiter: `https://jup.ag/swap/SOL-${mint}` },
    receipts,
  };
}

export { PARAMS };
