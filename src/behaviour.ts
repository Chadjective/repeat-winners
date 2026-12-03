/**
 * Infrastructure filter and behaviour labels. Pure functions: the pipeline
 * feeds them CoinGecko responses, tests feed them hand-made ones.
 */
import { num, type TraderRow } from "./rules.js";

export const INFRA = {
  /** Rule A: CoinGecko's wallet record shows more different tokens traded than this. */
  maxTokensTraded: 1_000,
  /** Rule C: at least this many buys AND this many sells on a token… */
  twoWayMinEach: 100,
  /** …on more than this share of the tokens where it is a top trader. */
  twoWayShare: 0.5,
  /** Rule C (also): more buys and sells than this on its winning tokens combined. */
  maxWinTrades: 10_000,
} as const;

export const BEHAVIOUR = {
  /** Early entrant: first buy within this many hours of the token's first pool. */
  earlyEntryHours: 24,
  /** Early exiter: the fall that counts, from the highest daily price since the wallet's first trade. */
  fallShare: 0.5,
  /** Early exiter: share of what it bought before the fall that it sold before the fall. */
  exitShare: 0.5,
  /** A label is given only with at least this many tokens of complete data. */
  minTokens: 3,
  /** Tokens scanned per wallet (largest realized results first). */
  maxTokensPerWallet: 8,
  /** Trade history is read in 30-day windows from the first pool, at most this many. */
  maxWindows: 8,
  /** Pages of 300 trades read per window before the token is skipped as too busy. */
  maxPagesPerWindow: 4,
} as const;

export type InfraRule = "tokens_traded" | "coingecko_label" | "two_way_trading";

export interface InfraVerdict {
  rule: InfraRule;
  reason: string;
}

const n = (v: number) => v.toLocaleString("en-US");

/** Rule C from top-trader lines alone (costs nothing). */
export function twoWayVerdict(rows: TraderRow[], winTrades: number): InfraVerdict | null {
  if (winTrades > INFRA.maxWinTrades) {
    return { rule: "two_way_trading", reason: `${n(winTrades)} buys and sells on its winning tokens (more than ${n(INFRA.maxWinTrades)}), a pace typical of bots` };
  }
  const both = rows.filter((r) => r.buyCount >= INFRA.twoWayMinEach && r.sellCount >= INFRA.twoWayMinEach).length;
  if (rows.length > 0 && both / rows.length > INFRA.twoWayShare) {
    return { rule: "two_way_trading", reason: `at least ${INFRA.twoWayMinEach} buys and ${INFRA.twoWayMinEach} sells on ${both} of the ${rows.length} tokens where it is a top trader, continuous two-way trading typical of bots` };
  }
  return null;
}

/** Rule A from the wallet record's token count. */
export function tokensTradedVerdict(totalTokens: number | null): InfraVerdict | null {
  if (totalTokens !== null && totalTokens > INFRA.maxTokensTraded) {
    return { rule: "tokens_traded", reason: `traded ${n(totalTokens)} different tokens (more than ${n(INFRA.maxTokensTraded)}), typical of a router, market maker or bot` };
  }
  return null;
}

// ---------------- trades ----------------

export interface Trade {
  at: string;
  kind: "buy" | "sell";
  /** Tokens of the scanned token bought or sold. */
  amount: number;
  usd: number | null;
  tx: string;
}

/** The wallet's trades of `mint` from a wallet-trades response. */
export function parseWalletTrades(body: any, mint: string): Trade[] {
  const out: Trade[] = [];
  for (const t of body?.data ?? []) {
    const a = t?.attributes ?? {};
    let kind: "buy" | "sell" | null = null;
    let amount: number | null = null;
    if (a.to_token_address === mint) { kind = "buy"; amount = num(a.to_token_amount); }
    else if (a.from_token_address === mint) { kind = "sell"; amount = num(a.from_token_amount); }
    if (!kind || amount === null || !a.block_timestamp) continue;
    out.push({ at: a.block_timestamp, kind, amount, usd: num(a.volume_in_usd), tx: a.tx_hash ?? "" });
  }
  return out;
}

export type DailyPrices = [number, number][];

/**
 * The first day the daily price closed at or below (1 - fallShare) of the
 * highest daily price since `sinceIso`. Null if it has not happened.
 */
export function firstFallAfter(prices: DailyPrices, sinceIso: string, fallShare: number = BEHAVIOUR.fallShare): { at: string; peak: number; peakAt: string; price: number } | null {
  const since = Date.parse(sinceIso) - 86_400_000; // include the day it started
  let peak = -Infinity, peakAt = 0;
  for (const [ms, p] of prices) {
    if (ms < since || !(p > 0)) continue;
    if (p > peak) { peak = p; peakAt = ms; }
    else if (p <= peak * (1 - fallShare)) return { at: new Date(ms).toISOString(), peak, peakAt: new Date(peakAt).toISOString(), price: p };
  }
  return null;
}

export type SkipReason = "too_busy" | "history_too_long" | "no_trades_found" | "no_buys" | "no_fall" | "no_price_history" | "no_pool_date" | "no_record";

export interface TokenBehaviour {
  token: string;
  launchAt: string | null;
  firstTradeAt: string | null;
  firstBuyAt: string | null;
  /** First and last sell among the trades read (for the price chart's exit marker). */
  firstSellAt?: string | null;
  lastSellAt?: string | null;
  /** Buys and sells among the trades read. */
  buys?: number;
  sells?: number;
  /** Whether every trade from the first pool up to `readUntil` was read. */
  complete?: boolean;
  readUntil?: string | null;
  hoursAfterLaunch: number | null;
  /** True / false when measured, null when skipped (see skip). */
  earlyEntry: boolean | null;
  earlyEntrySkip: SkipReason | null;
  fall: { at: string; peakAt: string } | null;
  boughtBeforeFall: number | null;
  soldBeforeFall: number | null;
  earlyExit: boolean | null;
  earlyExitSkip: SkipReason | null;
  receiptIds: string[];
}

/**
 * Behaviour on one token from its trades. `complete` says whether every trade
 * from the first pool up to `coveredUntil` was read.
 */
export function tokenBehaviour(args: {
  token: string;
  launchAt: string | null;
  trades: Trade[];
  complete: boolean;
  coveredUntil: string | null;
  prices: DailyPrices | null;
  receiptIds: string[];
}): TokenBehaviour {
  const { token, launchAt, complete, prices } = args;
  const trades = [...args.trades].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const firstTrade = trades[0] ?? null;
  const firstBuy = trades.find((t) => t.kind === "buy") ?? null;
  const sellsList = trades.filter((t) => t.kind === "sell");
  const base: TokenBehaviour = {
    token, launchAt, firstTradeAt: firstTrade?.at ?? null, firstBuyAt: firstBuy?.at ?? null,
    firstSellAt: sellsList[0]?.at ?? null, lastSellAt: sellsList.at(-1)?.at ?? null,
    buys: trades.length - sellsList.length, sells: sellsList.length, complete, readUntil: args.coveredUntil,
    hoursAfterLaunch: null,
    earlyEntry: null, earlyEntrySkip: null, fall: null, boughtBeforeFall: null, soldBeforeFall: null, earlyExit: null, earlyExitSkip: null,
    receiptIds: args.receiptIds,
  };
  if (!launchAt) return { ...base, earlyEntrySkip: "no_pool_date", earlyExitSkip: "no_pool_date" };
  if (!complete) return { ...base, earlyEntrySkip: "too_busy", earlyExitSkip: "too_busy" };
  if (!firstTrade) return { ...base, earlyEntrySkip: "no_trades_found", earlyExitSkip: "no_trades_found" };

  // Early entry: trades are read from the first pool forward, so the first buy found is the first buy.
  if (firstBuy) {
    base.hoursAfterLaunch = (Date.parse(firstBuy.at) - Date.parse(launchAt)) / 3_600_000;
    base.earlyEntry = base.hoursAfterLaunch <= BEHAVIOUR.earlyEntryHours;
  } else base.earlyEntrySkip = "no_buys";

  // Early exit.
  if (!prices || prices.length < 2) return { ...base, earlyExitSkip: "no_price_history" };
  const fall = firstFallAfter(prices, firstTrade.at);
  if (!fall) return { ...base, earlyExitSkip: "no_fall" };
  base.fall = { at: fall.at, peakAt: fall.peakAt };
  if (!args.coveredUntil || Date.parse(args.coveredUntil) < Date.parse(fall.at)) return { ...base, earlyExitSkip: "history_too_long" };
  const before = trades.filter((t) => Date.parse(t.at) < Date.parse(fall.at));
  const bought = before.filter((t) => t.kind === "buy").reduce((s, t) => s + t.amount, 0);
  const sold = before.filter((t) => t.kind === "sell").reduce((s, t) => s + t.amount, 0);
  base.boughtBeforeFall = bought;
  base.soldBeforeFall = sold;
  if (bought <= 0) return { ...base, earlyExitSkip: "no_buys" };
  base.earlyExit = sold >= bought * BEHAVIOUR.exitShare;
  return base;
}

export interface LabelCount {
  label: "early_entrant" | "early_exiter" | "consistent_winner";
  hits: number;
  of: number;
  skipped: number;
  skipReasons: Partial<Record<SkipReason | "flat", number>>;
  /** Given when hits are more than half of `of` and `of` is at least BEHAVIOUR.minTokens. */
  given: boolean;
  text: string;
}

const NAMES = { early_entrant: "early entrant", early_exiter: "early exiter", consistent_winner: "consistent winner" } as const;
const UNIT = { early_entrant: "tokens", early_exiter: "tokens that fell 50%", consistent_winner: "tokens closed" } as const;

export function labelCount(label: LabelCount["label"], values: (boolean | null)[], skips: (SkipReason | "flat" | null)[]): LabelCount {
  const measured = values.filter((v): v is boolean => v !== null);
  const hits = measured.filter(Boolean).length;
  const skipReasons: LabelCount["skipReasons"] = {};
  for (const s of skips) if (s) skipReasons[s] = (skipReasons[s] ?? 0) + 1;
  const skipped = Object.values(skipReasons).reduce((a, b) => a + (b ?? 0), 0);
  const given = measured.length >= BEHAVIOUR.minTokens && hits > measured.length / 2;
  return { label, hits, of: measured.length, skipped, skipReasons, given, text: `${NAMES[label]}: ${n(hits)} of ${n(measured.length)} ${UNIT[label]}` };
}

export function behaviourLabels(tokens: TokenBehaviour[], record: { inProfit: number; inLoss: number; flat: number } | null): LabelCount[] {
  const consistent = record
    ? (() => {
        const values = [...Array(record.inProfit).fill(true), ...Array(record.inLoss).fill(false)] as boolean[];
        const skips = Array(record.flat).fill("flat") as "flat"[];
        return labelCount("consistent_winner", values, skips);
      })()
    : labelCount("consistent_winner", [], ["no_record"]);
  return [
    labelCount("early_entrant", tokens.map((t) => t.earlyEntry), tokens.map((t) => t.earlyEntrySkip)),
    labelCount("early_exiter", tokens.map((t) => t.earlyExit), tokens.map((t) => t.earlyExitSkip)),
    consistent,
  ];
}

// ---------------- track-record test ----------------

/** Wilson 95% interval for k of n. */
export function wilson(k: number, total: number): [number, number] | null {
  if (total <= 0) return null;
  const z = 1.96, p = k / total;
  const d = 1 + (z * z) / total;
  const c = p + (z * z) / (2 * total);
  const m = z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total));
  return [(c - m) / d, (c + m) / d];
}

/**
 * For each day in a daily price series: does the price close at or below
 * half of that day's close within the next `days` days?
 */
export function fallAhead(prices: DailyPrices, days = 7, share = 0.5): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (let i = 0; i < prices.length; i++) {
    const [ms, p] = prices[i]!;
    if (!(p > 0)) continue;
    // Only days with a full window ahead count.
    const lastMs = prices[prices.length - 1]![0];
    if (lastMs - ms < days * 86_400_000) continue;
    let fell = false;
    for (let j = i + 1; j < prices.length && prices[j]![0] - ms <= days * 86_400_000; j++) {
      if (prices[j]![1] <= p * (1 - share)) { fell = true; break; }
    }
    out.set(new Date(ms).toISOString().slice(0, 10), fell);
  }
  return out;
}
