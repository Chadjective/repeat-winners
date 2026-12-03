/**
 * The calculations behind Repeat Winners, kept free of network calls so they
 * can be tested on their own. Every threshold lives in PARAMS and is printed
 * on the "How it works" page.
 */

export const PARAMS = {
  /** A wallet "won" on a token when its realized profit there is above this. */
  minProfitUsd: 1000,
  /** A repeat winner won on at least this many different tokens. */
  minWinningTokens: 3,
  /** How many of the top-ranked repeat winners get a full record and holdings. */
  enrichTop: 100,
  /** Holdings below this value are left out of "Held now". */
  minHoldingUsd: 50,
  /** Holdings in tokens whose pools hold less than this are left out (airdropped spam often shows a price but has no market). */
  minHoldingLiquidityUsd: 10_000,
  /** Rule 1: tokens received at zero cost on at least this many winning tokens. */
  zeroCostMinTokens: 2,
  /** Rule 2: first buy within this many minutes of the token's first pool. */
  earlyMinutes: 60,
  /** Rule 2: on at least this many winning tokens. */
  earlyMinTokens: 2,
  /** Rule 2 is checked for at most this many winning tokens per wallet (largest wins first). */
  earlyMaxTokensChecked: 6,
  /** Activity rule: more buys and sells than this on the winning tokens combined. */
  highActivityTrades: 10_000,
  /** Activity rule: CoinGecko's record shows more different tokens traded than this. */
  highActivityTokens: 2_000,
  /** Wallet record pages read (300 tokens per page). */
  pnlMaxPages: 3,
  /** Wallet holdings pages read (100 holdings per page). */
  balanceMaxPages: 2,
} as const;

/** Labels or types that mean the address is not a person trading (pools, exchanges, programs). */
export const NON_TRADER = /\b(pool|amm|liquidity|exchange|cex|dex|program|router|aggregator|bridge|vault|contract|market ?maker|protocol|treasury|burn)\b/i;
/** Labels or types CoinGecko may give that describe insider-like roles. */
export const INSIDER_LABEL = /\b(insider|sniper|snipers|dev|developer|deployer|creator|team|bundler|bundle)\b/i;

/** Wrapped SOL and stablecoins: the currencies trades are made in, not meme tokens. */
export const QUOTE_TOKENS = new Set([
  "11111111111111111111111111111111",
  "So11111111111111111111111111111111111111112",
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
  "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYLCU6eVYH6Gy2T",
  "USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB",
]);

export const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export interface TokenRef {
  mint: string;
  symbol: string;
  name: string;
}

/** One wallet's line in one token's top-trader list. */
export interface TraderRow {
  token: string;
  address: string;
  label: string | null;
  type: string | null;
  name: string | null;
  realizedUsd: number;
  unrealizedUsd: number | null;
  avgBuyUsd: number | null;
  buyCount: number;
  sellCount: number;
  buyUsd: number | null;
  sellUsd: number | null;
  receiptId: string;
  /** Position in the response's traders array, for the receipt path. */
  index: number;
}

export function parseTraders(token: string, body: any, receiptId: string): TraderRow[] {
  const list: any[] = body?.data?.attributes?.traders ?? [];
  return list
    .map((t, index) => ({
      token,
      address: String(t.address ?? ""),
      label: t.label ?? null,
      type: t.type ?? null,
      name: t.name ?? null,
      realizedUsd: num(t.realized_pnl_usd) ?? 0,
      unrealizedUsd: num(t.unrealized_pnl_usd),
      avgBuyUsd: num(t.average_buy_price_usd),
      buyCount: num(t.total_buy_count) ?? 0,
      sellCount: num(t.total_sell_count) ?? 0,
      buyUsd: num(t.total_buy_usd),
      sellUsd: num(t.total_sell_usd),
      receiptId,
      index,
    }))
    .filter((t) => t.address.length > 0);
}

export interface RepeatWinner {
  address: string;
  label: string | null;
  type: string | null;
  name: string | null;
  /** Tokens with realized profit above the minimum, largest first. */
  wins: TraderRow[];
  /** Other top-trader appearances (profit at or below the minimum, or a loss). */
  otherAppearances: TraderRow[];
  winCount: number;
  winsRealizedUsd: number;
  /** Buys plus sells on the winning tokens combined. */
  winTrades: number;
}

export interface Excluded {
  address: string;
  label: string | null;
  type: string | null;
  winCount: number;
  reason: string;
}

const describe = (r: { label: string | null; type: string | null; name: string | null }) =>
  [r.name, r.label, r.type].filter((x): x is string => !!x && x.trim().length > 0);

/** Group top-trader rows by wallet and keep wallets that won on enough different tokens. */
export function findRepeatWinners(
  rows: TraderRow[],
  opts: { minProfitUsd?: number; minWinningTokens?: number } = {},
): { winners: RepeatWinner[]; excluded: Excluded[]; winCountHistogram: Record<number, number> } {
  const minProfit = opts.minProfitUsd ?? PARAMS.minProfitUsd;
  const minTokens = opts.minWinningTokens ?? PARAMS.minWinningTokens;
  const byWallet = new Map<string, TraderRow[]>();
  for (const r of rows) {
    const list = byWallet.get(r.address) ?? [];
    // One line per wallet per token; if a token was listed twice keep the larger profit.
    const dup = list.findIndex((x) => x.token === r.token);
    if (dup >= 0) {
      if (r.realizedUsd > list[dup]!.realizedUsd) list[dup] = r;
    } else list.push(r);
    byWallet.set(r.address, list);
  }

  const winners: RepeatWinner[] = [];
  const excluded: Excluded[] = [];
  const winCountHistogram: Record<number, number> = {};
  for (const [address, list] of byWallet) {
    const wins = list.filter((r) => r.realizedUsd > minProfit).sort((a, b) => b.realizedUsd - a.realizedUsd);
    if (wins.length > 0) winCountHistogram[wins.length] = (winCountHistogram[wins.length] ?? 0) + 1;
    if (wins.length < minTokens) continue;
    const labelled = list.find((r) => r.label || r.type || r.name) ?? list[0]!;
    const tags = describe(labelled);
    const nonTrader = tags.find((t) => NON_TRADER.test(t));
    if (nonTrader) {
      excluded.push({ address, label: labelled.label, type: labelled.type, winCount: wins.length, reason: `CoinGecko describes this address as "${nonTrader}"` });
      continue;
    }
    winners.push({
      address,
      label: labelled.label,
      type: labelled.type,
      name: labelled.name,
      wins,
      otherAppearances: list.filter((r) => r.realizedUsd <= minProfit).sort((a, b) => a.realizedUsd - b.realizedUsd),
      winCount: wins.length,
      winsRealizedUsd: wins.reduce((s, r) => s + r.realizedUsd, 0),
      winTrades: wins.reduce((s, r) => s + r.buyCount + r.sellCount, 0),
    });
  }
  winners.sort((a, b) => b.winCount - a.winCount || b.winsRealizedUsd - a.winsRealizedUsd || a.address.localeCompare(b.address));
  return { winners, excluded, winCountHistogram };
}

/**
 * Accounts that trade like machines (routers, market makers, bots) are listed
 * separately, so the main list is about wallets that look like individual
 * traders. Returns the reason, or null.
 */
export function highActivityReason(winTrades: number, totalTokens: number | null): string | null {
  if (winTrades > PARAMS.highActivityTrades) return `${winTrades.toLocaleString("en-US")} buys and sells on its winning tokens (more than ${PARAMS.highActivityTrades.toLocaleString("en-US")})`;
  if (totalTokens !== null && totalTokens > PARAMS.highActivityTokens) return `traded ${totalTokens.toLocaleString("en-US")} different tokens (more than ${PARAMS.highActivityTokens.toLocaleString("en-US")})`;
  return null;
}

// ---------------- wallet record (walletPnl) ----------------

export interface PnlToken {
  mint: string;
  symbol: string | null;
  realizedUsd: number | null;
  unrealizedUsd: number | null;
}

export interface WalletRecord {
  /** Totals as CoinGecko reports them for the whole wallet on Solana. */
  totalTokens: number | null;
  realizedUsd: number | null;
  unrealizedUsd: number | null;
  /** From the token lines read (up to PARAMS.pnlMaxPages pages), quote currencies left out. */
  tokensRead: number;
  inProfit: number;
  inLoss: number;
  flat: number;
  shareInProfit: number | null;
  realizedGainsUsd: number;
  realizedLossesUsd: number;
  biggestLosses: PnlToken[];
  /** True when the wallet has more token lines than were read (then shareInProfit is null). */
  partial: boolean;
}

export function summarizePnl(pages: any[]): WalletRecord {
  const first = pages[0]?.data?.attributes ?? {};
  const lines: PnlToken[] = [];
  for (const p of pages) {
    for (const s of p?.data?.attributes?.token_stats ?? []) {
      if (QUOTE_TOKENS.has(s.address)) continue;
      lines.push({ mint: String(s.address), symbol: s.symbol ?? null, realizedUsd: num(s.realized_pnl_usd), unrealizedUsd: num(s.unrealized_pnl_usd) });
    }
  }
  let inProfit = 0, inLoss = 0, flat = 0, gains = 0, losses = 0;
  for (const l of lines) {
    const r = l.realizedUsd ?? 0;
    if (r > 0) { inProfit++; gains += r; }
    else if (r < 0) { inLoss++; losses += r; }
    else flat++;
  }
  const decided = inProfit + inLoss;
  const totalLines = pages.reduce((n, p) => n + (p?.data?.attributes?.token_stats?.length ?? 0), 0);
  const totalTokens = num(first.total_tokens);
  // CoinGecko lists token lines largest profit first, so a partly read record
  // over-counts winners: no hit rate is given for it.
  const partial = totalTokens !== null && totalLines < totalTokens;
  return {
    totalTokens,
    realizedUsd: num(first.total_realized_pnl_usd),
    unrealizedUsd: num(first.total_unrealized_pnl_usd),
    tokensRead: lines.length,
    inProfit,
    inLoss,
    flat,
    shareInProfit: decided > 0 && !partial ? inProfit / decided : null,
    realizedGainsUsd: gains,
    realizedLossesUsd: losses,
    biggestLosses: lines.filter((l) => (l.realizedUsd ?? 0) < 0).sort((a, b) => (a.realizedUsd ?? 0) - (b.realizedUsd ?? 0)).slice(0, 5),
    partial,
  };
}

// ---------------- holdings (walletBalances) ----------------

export interface Holding {
  mint: string;
  symbol: string | null;
  name: string | null;
  valueUsd: number;
  coinId: string | null;
}

export function summarizeBalances(pages: any[], minUsd: number = PARAMS.minHoldingUsd, minLiquidityUsd: number = PARAMS.minHoldingLiquidityUsd): { totalValueUsd: number | null; holdings: Holding[] } {
  const first = pages[0]?.data?.attributes ?? {};
  const holdings: Holding[] = [];
  const seen = new Set<string>();
  for (const p of pages) {
    for (const b of p?.data?.attributes?.balances ?? []) {
      const mint = String(b.address ?? "");
      if (!mint || seen.has(mint) || QUOTE_TOKENS.has(mint)) continue;
      const v = num(b.value_usd);
      if (v === null || v < minUsd) continue;
      const liq = num(b.total_reserve_in_usd);
      if (liq === null || liq < minLiquidityUsd) continue;
      seen.add(mint);
      holdings.push({ mint, symbol: b.symbol ?? null, name: b.name ?? null, valueUsd: v, coinId: b.coingecko_coin_id ?? null });
    }
  }
  holdings.sort((a, b) => b.valueUsd - a.valueUsd);
  return { totalValueUsd: num(first.total_value_usd), holdings };
}

/** Whether another page of balances could still hold amounts above the minimum. */
export function needsNextBalancePage(page: any, perPage: number, minUsd: number = PARAMS.minHoldingUsd): boolean {
  const list: any[] = page?.data?.attributes?.balances ?? [];
  if (list.length < perPage) return false;
  const last = num(list.at(-1)?.value_usd);
  return last !== null && last >= minUsd;
}

export interface HeldNow {
  mint: string;
  symbol: string | null;
  name: string | null;
  holders: string[];
  totalValueUsd: number;
}

/** Tokens held by the most repeat winners. */
export function aggregateHeldNow(byWallet: { address: string; holdings: Holding[] }[]): HeldNow[] {
  const m = new Map<string, HeldNow>();
  for (const w of byWallet) {
    for (const h of w.holdings) {
      const e = m.get(h.mint) ?? { mint: h.mint, symbol: h.symbol, name: h.name, holders: [], totalValueUsd: 0 };
      if (!e.holders.includes(w.address)) e.holders.push(w.address);
      e.totalValueUsd += h.valueUsd;
      m.set(h.mint, e);
    }
  }
  return [...m.values()].sort((a, b) => b.holders.length - a.holders.length || b.totalValueUsd - a.totalValueUsd);
}

// ---------------- "Possible insider" rules ----------------

export const DISCLAIMER = "This is a rule applied to public on-chain data, not an accusation or a finding of wrongdoing.";

export interface FlagFact {
  text: string;
  receiptIds: string[];
}

export interface Flag {
  rule: "zero_cost" | "early_entry" | "coingecko_label";
  ruleText: string;
  facts: FlagFact[];
  /** The full sentence shown next to the label. */
  statement: string;
}

export const RULE_TEXT = {
  zero_cost: `received tokens at zero cost (CoinGecko's average buy price is $0) on ${PARAMS.zeroCostMinTokens} or more of its winning tokens`,
  early_entry: `first bought within ${PARAMS.earlyMinutes} minutes of the token's first trading pool being created, on ${PARAMS.earlyMinTokens} or more of its winning tokens`,
  coingecko_label: "CoinGecko's own label or type for this wallet mentions an insider, sniper, developer, creator, team or bundler role",
} as const;

function statement(ruleText: string, facts: FlagFact[], maxFacts = Infinity): string {
  const shown = facts.slice(0, maxFacts).map((f) => f.text);
  if (facts.length > shown.length) shown.push(`${facts.length - shown.length} more on the wallet page`);
  return `Flagged automatically by rule: ${ruleText}. Facts: ${shown.join("; ")}. ${DISCLAIMER}`;
}

/** The same sentence with at most `maxFacts` facts, for lists. */
export function shortStatement(f: Flag, maxFacts = 2): string {
  return statement(f.ruleText, f.facts, maxFacts);
}

/** "2026-09-11T20:02:18Z" as "2026-09-11 20:02:18 UTC". */
export function utc(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC") : iso;
}

const usd = (v: number) => "$" + Math.round(v).toLocaleString("en-US");

export function zeroCostFlag(w: RepeatWinner, symbols: Map<string, string>): Flag | null {
  const hits = w.wins.filter((r) => r.avgBuyUsd === 0);
  if (hits.length < PARAMS.zeroCostMinTokens) return null;
  const facts = hits.map((r) => ({
    text: `${symbols.get(r.token) ?? r.token}: average buy price $0, realized profit ${usd(r.realizedUsd)}, ${r.buyCount} buys and ${r.sellCount} sells`,
    receiptIds: [r.receiptId],
  }));
  return { rule: "zero_cost", ruleText: RULE_TEXT.zero_cost, facts, statement: statement(RULE_TEXT.zero_cost, facts) };
}

export interface EarlyEntryCheck {
  token: string;
  launchAt: string | null;
  firstBuyAt: string | null;
  minutesAfterLaunch: number | null;
  /** True when there were more trades in the window than were read, so an earlier buy may exist. */
  truncated: boolean;
  receiptIds: string[];
}

/** The earliest buy of `mint` by `wallet` among trades returned for a window. */
export function earliestBuy(trades: any[], wallet: string, mint: string): string | null {
  let best: string | null = null;
  for (const t of trades) {
    const a = t?.attributes ?? {};
    if (a.kind !== "buy" || a.to_token_address !== mint) continue;
    if (a.tx_from_address && a.tx_from_address !== wallet) continue;
    const ts = a.block_timestamp as string | undefined;
    if (ts && (best === null || Date.parse(ts) < Date.parse(best))) best = ts;
  }
  return best;
}

/** The earliest pool creation time among a token's pools. */
export function launchTime(pools: any[]): { at: string; pool: string } | null {
  let best: { at: string; pool: string } | null = null;
  for (const p of pools) {
    const at = p?.attributes?.pool_created_at;
    if (!at || !Number.isFinite(Date.parse(at))) continue;
    if (!best || Date.parse(at) < Date.parse(best.at)) best = { at, pool: p.attributes.address ?? "" };
  }
  return best;
}

export function minutesBetween(a: string, b: string): number {
  return (Date.parse(b) - Date.parse(a)) / 60_000;
}

export function earlyEntryFlag(checks: EarlyEntryCheck[], symbols: Map<string, string>): Flag | null {
  const hits = checks.filter((c) => c.minutesAfterLaunch !== null && c.minutesAfterLaunch >= 0 && c.minutesAfterLaunch <= PARAMS.earlyMinutes);
  if (hits.length < PARAMS.earlyMinTokens) return null;
  const facts = hits.map((c) => ({
    text: `${symbols.get(c.token) ?? c.token}: first pool created ${utc(c.launchAt)}, first buy seen ${utc(c.firstBuyAt)} (${fmtMinutes(c.minutesAfterLaunch!)} later)`,
    receiptIds: c.receiptIds,
  }));
  return { rule: "early_entry", ruleText: RULE_TEXT.early_entry, facts, statement: statement(RULE_TEXT.early_entry, facts) };
}

export function fmtMinutes(m: number): string {
  if (m < 1) return `${Math.round(m * 60)} seconds`;
  const r = Math.round(m);
  return `${r} minute${r === 1 ? "" : "s"}`;
}

export function labelFlag(w: Pick<RepeatWinner, "label" | "type" | "name" | "wins">): Flag | null {
  const tags = describe(w);
  const hit = tags.find((t) => INSIDER_LABEL.test(t));
  if (!hit) return null;
  const facts = [{ text: `CoinGecko's top-trader list gives this wallet the ${w.label === hit ? "label" : w.type === hit ? "type" : "name"} "${hit}"`, receiptIds: w.wins.slice(0, 1).map((r) => r.receiptId) }];
  return { rule: "coingecko_label", ruleText: RULE_TEXT.coingecko_label, facts, statement: statement(RULE_TEXT.coingecko_label, facts) };
}
