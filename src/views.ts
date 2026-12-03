/** Shapes the stored result into the small answers the web pages ask for. */
import type { Receipt } from "../engine/src/receipts.js";
import { DISCLAIMER, RULE_TEXT, shortStatement } from "./rules.js";
import type { Results, WalletOut } from "./pipeline.js";

export const LINKS = {
  sentinel: (mint: string) => `https://avoid-sentinel-production.up.railway.app/#/?mint=${mint}`,
  hindsight: (wallet: string) => `https://wallet-hindsight-production.up.railway.app/#/?wallet=${wallet}`,
  self: (wallet: string) => `https://repeat-winners-production.up.railway.app/#/wallet/${wallet}`,
  ledger: "https://long-tail-ledger-production.up.railway.app/",
};

function tokenIndex(r: Results) {
  const m = new Map<string, { symbol: string; name: string }>();
  for (const u of r.universe) m.set(u.mint, { symbol: u.symbol, name: u.name });
  return m;
}

function pick(r: Results, ids: Iterable<string>): Record<string, Receipt> {
  const out: Record<string, Receipt> = {};
  for (const id of ids) if (r.receipts[id]) out[id] = r.receipts[id]!;
  return out;
}

function meta(r: Results) {
  return {
    dataAsOf: r.dataAsOf,
    expiresAt: r.expiresAt,
    generatedAt: r.generatedAt,
    run: { calls: r.run.calls, durationSec: r.run.durationSec, tokensScanned: r.run.tokensScanned, tokensFailed: r.run.tokensFailed.length },
  };
}

function row(w: WalletOut, tokens: Map<string, { symbol: string }>) {
  return {
    rank: w.rank,
    address: w.address,
    label: w.label,
    type: w.type,
    name: w.name,
    winCount: w.winCount,
    winsRealizedUsd: w.winsRealizedUsd,
    winTrades: w.winTrades,
    topWins: w.wins.slice(0, 6).map((x) => ({ mint: x.token, symbol: tokens.get(x.token)?.symbol ?? null, realizedUsd: x.realizedUsd })),
    record: w.record ? { totalTokens: w.record.totalTokens, inProfit: w.record.inProfit, inLoss: w.record.inLoss, shareInProfit: w.record.shareInProfit, realizedUsd: w.record.realizedUsd, partial: w.record.partial } : null,
    holdingsValueUsd: w.holdings ? w.holdings.items.reduce((s, h) => s + h.valueUsd, 0) : null,
    flags: w.flags.map((f) => f.rule),
    flagStatements: w.flags.map((f) => shortStatement(f)),
    highActivity: w.highActivity,
    enriched: w.enriched,
  };
}

export function leaderboardView(r: Results) {
  const tokens = tokenIndex(r);
  const histogram = Object.entries(r.winCountHistogram).map(([k, v]) => ({ wins: Number(k), wallets: v })).sort((a, b) => a.wins - b.wins);
  return {
    ...meta(r),
    counts: { tokens: r.universe.length, traderRows: r.traderRows, distinctWallets: r.distinctWallets, people: r.peopleCount, highActivity: r.highActivityCount, excluded: r.excluded.length },
    params: { minProfitUsd: r.params.minProfitUsd, minWinningTokens: r.params.minWinningTokens, enrichTop: r.params.enrichTop },
    flagCounts: r.flagCounts,
    histogram,
    people: r.wallets.filter((w) => !w.highActivity).map((w) => row(w, tokens)),
    highActivity: r.wallets.filter((w) => w.highActivity).map((w) => row(w, tokens)),
  };
}

export function walletView(r: Results, address: string) {
  const w = r.wallets.find((x) => x.address === address);
  if (!w) return null;
  const tokens = tokenIndex(r);
  for (const h of w.holdings?.items ?? []) if (!tokens.has(h.mint)) tokens.set(h.mint, { symbol: h.symbol ?? "", name: h.name ?? "" });
  for (const l of w.record?.biggestLosses ?? []) if (!tokens.has(l.mint)) tokens.set(l.mint, { symbol: l.symbol ?? "", name: "" });
  const ids = new Set<string>();
  for (const x of [...w.wins, ...w.otherAppearances]) ids.add(x.receiptId);
  for (const id of w.record?.receiptIds ?? []) ids.add(id);
  for (const id of w.holdings?.receiptIds ?? []) ids.add(id);
  for (const c of w.earlyChecks) c.receiptIds.forEach((id) => ids.add(id));
  for (const f of w.flags) f.facts.forEach((x) => x.receiptIds.forEach((id) => ids.add(id)));
  return {
    ...meta(r),
    wallet: w,
    tokens: Object.fromEntries(tokens),
    links: { hindsight: LINKS.hindsight(w.address), solscan: `https://solscan.io/account/${w.address}`, self: LINKS.self(w.address) },
    disclaimer: DISCLAIMER,
    params: r.params,
    receipts: pick(r, ids),
  };
}

export function heldNowView(r: Results) {
  const byAddr = new Map(r.wallets.map((w) => [w.address, w]));
  const enriched = r.wallets.filter((w) => w.holdings && !w.highActivity).length;
  const rows = r.heldNow.slice(0, 60).map((h) => ({
    mint: h.mint,
    symbol: h.symbol,
    name: h.name,
    holders: h.holders.map((a) => {
      const w = byAddr.get(a)!;
      const item = w.holdings?.items.find((x) => x.mint === h.mint);
      return { address: a, rank: w.rank, valueUsd: item?.valueUsd ?? null, receiptIds: w.holdings?.receiptIds ?? [] };
    }),
    totalValueUsd: h.totalValueUsd,
    sentinel: LINKS.sentinel(h.mint),
  }));
  const ids = new Set<string>();
  rows.forEach((x) => x.holders.forEach((h) => h.receiptIds.forEach((id) => ids.add(id))));
  return { ...meta(r), walletsRead: enriched, minHoldingUsd: r.params.minHoldingUsd, minHoldingLiquidityUsd: r.params.minHoldingLiquidityUsd, rows, receipts: pick(r, ids) };
}

export function methodView(r: Results) {
  const ids = new Set(r.universe.map((u) => u.receiptId));
  for (const u of r.universe) ids.add(u.receiptId);
  return {
    ...meta(r),
    params: r.params,
    rules: RULE_TEXT,
    disclaimer: DISCLAIMER,
    flagCounts: r.flagCounts,
    counts: { tokens: r.universe.length, traderRows: r.traderRows, distinctWallets: r.distinctWallets, people: r.peopleCount, highActivity: r.highActivityCount },
    callsByEndpoint: r.run.callsByEndpoint,
    tokensFailed: r.run.tokensFailed,
    universe: r.universe,
    excluded: r.excluded,
    receipts: pick(r, ids),
  };
}
