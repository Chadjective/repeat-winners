/** Shapes the stored result into the small answers the web pages ask for. */
import type { Receipt } from "../engine/src/receipts.js";
import { DISCLAIMER, RULE_TEXT, shortStatement } from "./rules.js";
import type { Results, WalletOut } from "./pipeline.js";
import { CHART, chartableTokens } from "./chart.js";

export const LINKS = {
  sentinel: (mint: string) => `https://avoid-sentinel-production.up.railway.app/#/?mint=${mint}`,
  hindsight: (wallet: string) => `https://wallet-hindsight-production.up.railway.app/#/?wallet=${wallet}`,
  self: (wallet: string) => `https://repeat-winners-production.up.railway.app/#/wallet/${wallet}`,
  jupiter: (mint: string) => `https://jup.ag/swap/SOL-${mint}`,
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

export function meta(r: Results) {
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
    topWins: w.wins.slice(0, 6).map((x) => ({ mint: x.token, symbol: tokens.get(x.token)?.symbol ?? null, realizedUsd: x.realizedUsd })),
    record: w.record ? { totalTokens: w.record.totalTokens, inProfit: w.record.inProfit, inLoss: w.record.inLoss, shareInProfit: w.record.shareInProfit, realizedUsd: w.record.realizedUsd, partial: w.record.partial } : null,
    labels: w.labels.map((l) => ({ label: l.label, text: l.text, given: l.given, skipped: l.skipped })),
    holdingsValueUsd: w.holdings ? w.holdings.items.reduce((s, h) => s + h.valueUsd, 0) : null,
    flags: w.flags.map((f) => f.rule),
    flagStatements: w.flags.map((f) => ({ ruleText: f.ruleText, statement: shortStatement(f) })),
    enriched: w.enriched,
  };
}

export function leaderboardView(r: Results) {
  const tokens = tokenIndex(r);
  const histogram = Object.entries(r.winCountHistogram).map(([k, v]) => ({ wins: Number(k), wallets: v })).sort((a, b) => a.wins - b.wins);
  return {
    ...meta(r),
    counts: { tokens: r.universe.length, traderRows: r.traderRows, distinctWallets: r.distinctWallets, candidates: r.candidates, repeatWinners: r.wallets.length, infrastructure: r.infrastructure.length },
    params: { minProfitUsd: r.params.minProfitUsd, minWinningTokens: r.params.minWinningTokens, enrichTop: r.params.enrichTop },
    flagCounts: r.flagCounts,
    labelCounts: r.labelCounts,
    infraCounts: r.infraCounts,
    histogram,
    winners: r.wallets.map((w) => row(w, tokens)),
    infrastructure: r.infrastructure.map((i) => ({ address: i.address, label: i.label, type: i.type, winCount: i.winCount, winsRealizedUsd: i.winsRealizedUsd, reasons: i.verdicts.map((v) => v.reason) })),
  };
}

export function walletView(r: Results, address: string) {
  const w = r.wallets.find((x) => x.address === address);
  if (!w) {
    const i = r.infrastructure.find((x) => x.address === address);
    if (!i) return null;
    return { ...meta(r), infrastructure: i, receipts: pick(r, i.receiptIds), links: { hindsight: LINKS.hindsight(address), solscan: `https://solscan.io/account/${address}` } };
  }
  const tokens = tokenIndex(r);
  for (const h of w.holdings?.items ?? []) if (!tokens.has(h.mint)) tokens.set(h.mint, { symbol: h.symbol ?? "", name: h.name ?? "" });
  for (const l of w.record?.biggestLosses ?? []) if (!tokens.has(l.mint)) tokens.set(l.mint, { symbol: l.symbol ?? "", name: "" });
  const ids = new Set<string>();
  for (const x of [...w.wins, ...w.otherAppearances]) ids.add(x.receiptId);
  for (const id of w.record?.receiptIds ?? []) ids.add(id);
  for (const id of w.holdings?.receiptIds ?? []) ids.add(id);
  for (const b of w.behaviour) b.receiptIds.forEach((id) => ids.add(id));
  for (const f of w.flags) f.facts.forEach((x) => x.receiptIds.forEach((id) => ids.add(id)));
  return {
    ...meta(r),
    wallet: w,
    tokens: Object.fromEntries(tokens),
    links: { hindsight: LINKS.hindsight(w.address), solscan: `https://solscan.io/account/${w.address}`, self: LINKS.self(w.address) },
    disclaimer: DISCLAIMER,
    params: r.params,
    /** Tokens with a price chart (largest results first, at most CHART.perWallet); fetched one by one from /api/chart. */
    charts: chartableTokens(w.behaviour).map((b) => b.token),
    chartLimit: CHART.perWallet,
    receipts: pick(r, ids),
  };
}

export function heldNowView(r: Results) {
  const byAddr = new Map(r.wallets.map((w) => [w.address, w]));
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
  return { ...meta(r), walletsRead: r.wallets.filter((w) => w.holdings).length, minHoldingUsd: r.params.minHoldingUsd, minHoldingLiquidityUsd: r.params.minHoldingLiquidityUsd, rows, receipts: pick(r, ids) };
}

export function methodView(r: Results, trackRecord: unknown) {
  const ids = new Set(r.universe.map((u) => u.receiptId));
  return {
    ...meta(r),
    params: r.params,
    rules: RULE_TEXT,
    disclaimer: DISCLAIMER,
    flagCounts: r.flagCounts,
    labelCounts: r.labelCounts,
    infraCounts: r.infraCounts,
    counts: { tokens: r.universe.length, traderRows: r.traderRows, distinctWallets: r.distinctWallets, candidates: r.candidates, repeatWinners: r.wallets.length, infrastructure: r.infrastructure.length },
    callsByEndpoint: r.run.callsByEndpoint,
    budgetReached: r.run.budgetReached,
    tokensFailed: r.run.tokensFailed,
    universe: r.universe,
    trackRecord,
    receipts: pick(r, ids),
  };
}

/** Suggested tokens for the home screen: the most held by repeat winners, then the largest scanned. */
export function examplesView(r: Results) {
  const held = r.heldNow.filter((h) => h.holders.length >= 2).slice(0, 4).map((h) => ({ mint: h.mint, symbol: h.symbol }));
  const big = r.universe.slice(0, 6).map((u) => ({ mint: u.mint, symbol: u.symbol }));
  const seen = new Set<string>();
  return [...held, ...big].filter((x) => (seen.has(x.mint) ? false : (seen.add(x.mint), true))).slice(0, 6);
}
