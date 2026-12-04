/**
 * "If you'd copied them": what someone would have made by copying the repeat
 * winners' trades a little late. Pure functions; the job in copyRun.ts feeds
 * them trades and candles from CoinGecko, the tests feed them hand-made ones.
 *
 * The rule, per wallet-token pair:
 *  - each of the wallet's first COPY.maxBuysPerPair buys is copied with the
 *    same stake (COPY.stakeUsd), N later, at the price at or just after that time;
 *  - each time the wallet sells, the copy sells the same share of what it holds
 *    (share = tokens sold / the wallet's holding from the trades read), N later;
 *  - whatever is still held at the end is valued at the token's latest price.
 * The wallet's own result uses the same rule at the prices it actually paid and
 * received (USD value of the trade / tokens). Holding SOL uses the same rule with
 * SOL's price at the copy's times. Fees and slippage are ignored; a variant takes
 * a flat 2% round trip (1% on the way in, 1% on the way out).
 */
import type { Trade } from "./behaviour.js";

export const COPY = {
  /** Delays, in seconds. "0" uses candle prices at the wallet's own times: it shows how far candles alone move the result. */
  delays: [
    { key: "0s", seconds: 0, label: "at once (candle price)" },
    { key: "5m", seconds: 300, label: "5 minutes late" },
    { key: "1h", seconds: 3_600, label: "1 hour late" },
    { key: "1d", seconds: 86_400, label: "1 day late" },
  ],
  stakeUsd: 100,
  /** Round-trip cost in the cost variant: half on the buy, half on each sale or on the final valuation. */
  roundTripCost: 0.02,
  /** Buys copied per wallet-token pair (its first ones). */
  maxBuysPerPair: 10,
  /** Trades are read for this many days from the wallet's first trade on the token. */
  readDays: 180,
  /** Minute candles serve delays up to an hour; a price must be within this long after the target time. */
  minuteWindowS: 15 * 60,
  /** Hour candles serve the 1-day delay, SOL and the latest price; same rule. */
  hourWindowS: 3 * 3_600,
  /** Seeded random sample of wallet-token pairs. */
  samplePairs: 40,
  /** A pair is skipped (before any price request) when its prices would need more than this many requests. */
  maxPriceRequestsPerPair: 30,
  /** The whole job stops taking new pairs at this many requests. */
  requestBudget: 1_200,
  seed: "repeat-winners:copy-check:v1",
} as const;

export type DelayKey = (typeof COPY.delays)[number]["key"];

// ---------------- candles and the delay lookup ----------------

/** One source's candles of one timeframe: start time (unix s) -> close, and the stretches of time it has been read for. */
export class CandleSeries {
  readonly closes = new Map<number, number>();
  /** [from, to] unix seconds: every candle starting in these ranges is in `closes`. */
  readonly covered: [number, number][] = [];
  /** "candle": keys are candle starts and a close is struck at the candle's end. "point": keys are the times of the prices themselves. */
  constructor(readonly tfS: number, readonly kind: "candle" | "point" = "candle") {}

  /** Add one OHLCV response ([ts, o, h, l, c, v], any order) read with before_timestamp = `beforeS`. */
  addPage(rows: unknown[], beforeS: number): void {
    let oldest = Infinity;
    for (const r of rows) {
      if (!Array.isArray(r)) continue;
      const t = Number(r[0]), c = Number(r[4]);
      if (!Number.isFinite(t)) continue;
      oldest = Math.min(oldest, t);
      if (c > 0) this.closes.set(t, c);
    }
    // An empty page means the source has nothing older: everything before `beforeS` is known (to be empty).
    this.covered.push([rows.length ? oldest : -Infinity, beforeS - 1]);
  }

  /** Add price points ([ms, price], CoinGecko market chart) read for the range [fromS, toS]. */
  addPoints(points: unknown[], fromS: number, toS: number): void {
    for (const p of points) {
      if (!Array.isArray(p)) continue;
      const t = Math.floor(Number(p[0]) / 1000), v = Number(p[1]);
      if (Number.isFinite(t) && v > 0) this.closes.set(t, v);
    }
    this.covered.push([fromS, toS]);
  }

  /** Whether a lookup for [t, t + windowS] can be answered from what has been read. */
  covers(t: number, windowS: number): boolean {
    const from = this.kind === "candle" ? Math.floor(t / this.tfS) * this.tfS : t;
    return this.covered.some(([a, b]) => a <= from && b >= t + windowS);
  }

  /** The price at or just after `t` (see priceAtOrAfter). */
  priceAt(t: number, windowS: number): number | null {
    if (this.kind === "candle") return priceAtOrAfter(this.closes, this.tfS, t, windowS);
    return pointAtOrAfter(this.closes, t, windowS);
  }

  /** The newest close read, if any. */
  latest(): { at: number; close: number } | null {
    let best: { at: number; close: number } | null = null;
    for (const [at, close] of this.closes) if (!best || at > best.at) best = { at, close };
    return best;
  }
}

/**
 * The price at or just after time `t`: the close of the candle that contains `t`
 * (its close is struck at or after `t`), or else of the first candle that starts
 * after `t`, provided it starts no more than `windowS` after `t`. Null when there
 * is none: that trade is then "no price" and is left out, never guessed.
 */
export function priceAtOrAfter(closes: Map<number, number>, tfS: number, t: number, windowS: number): number | null {
  const first = Math.floor(t / tfS) * tfS;
  for (let s = first; s <= t + windowS; s += tfS) {
    const c = closes.get(s);
    if (c !== undefined && c > 0) return c;
  }
  return null;
}

/** The first price point at or after `t`, no more than `windowS` later. */
export function pointAtOrAfter(points: Map<number, number>, t: number, windowS: number): number | null {
  let best: number | null = null, bestAt = Infinity;
  for (const [at, v] of points) if (at >= t && at <= t + windowS && at < bestAt && v > 0) { best = v; bestAt = at; }
  return best;
}

/**
 * How many requests a set of lookups would need at most: requests are anchored at
 * the newest target still not covered and reach `spanS` back (1000 candles; sparse
 * candles reach further, so this is an upper bound).
 */
export function requestsNeeded(targets: number[], spanS: number, windowS: number): number {
  const sorted = [...targets].sort((a, b) => b - a);
  let n = 0;
  let coveredFrom = Infinity;
  for (const t of sorted) {
    if (t >= coveredFrom) continue;
    n++;
    coveredFrom = t + windowS - spanS;
  }
  return n;
}

// ---------------- the arithmetic ----------------

export type Miss = "no_price" | "not_yet" | "no_trade_price" | "no_latest_price";
/** A price for a trade under one scenario, or why there is none. */
export type PriceOf = (t: Trade) => number | Miss;

export interface LotValue {
  /** Index of the buy among the wallet's buys on this token (0 = its first buy). */
  buy: number;
  stakeUsd: number;
  /** Sales plus what is still held at the latest price. */
  valueUsd: number;
  /** Share of the copied tokens still held at the end (valued at the latest price). */
  openShare: number;
}

export interface ScenarioResult {
  lots: LotValue[];
  /** Copied buys left out, with the reason. */
  missed: { buy: number; reason: Miss }[];
}

/**
 * Run one scenario over a pair's trades (any order). `cost` is the round-trip
 * cost (0 or COPY.roundTripCost): half is taken on the buy, half on every sale
 * and on the final valuation.
 */
export function simulate(trades: Trade[], price: PriceOf, latest: number | Miss, opts: { stakeUsd?: number; maxBuys?: number; cost?: number } = {}): ScenarioResult {
  const stake = opts.stakeUsd ?? COPY.stakeUsd;
  const maxBuys = opts.maxBuys ?? COPY.maxBuysPerPair;
  const half = (opts.cost ?? 0) / 2;
  const sorted = [...trades].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  type Lot = { buy: number; tokens: number; bought: number; proceeds: number; dead: Miss | null };
  const lots: Lot[] = [];
  const missed: ScenarioResult["missed"] = [];
  let held = 0; // the wallet's holding, from the trades read
  let buys = 0;
  for (const t of sorted) {
    if (t.kind === "buy") {
      held += t.amount;
      if (buys < maxBuys) {
        const p = price(t);
        if (typeof p === "number" && p > 0) {
          const tokens = (stake * (1 - half)) / p;
          lots.push({ buy: buys, tokens, bought: tokens, proceeds: 0, dead: null });
        } else missed.push({ buy: buys, reason: typeof p === "number" ? "no_price" : p });
      }
      buys++;
      continue;
    }
    // A sell: the same share of what the copy holds. Selling more than the trades read show it holds
    // (tokens that arrived by transfer) sells everything.
    const share = held > 0 ? Math.min(1, t.amount / held) : 1;
    held = Math.max(0, held - t.amount);
    const open = lots.filter((l) => !l.dead && l.tokens > 0);
    if (!open.length) continue;
    const p = price(t);
    if (typeof p !== "number" || !(p > 0)) {
      for (const l of open) l.dead = typeof p === "number" ? "no_price" : p;
      continue;
    }
    for (const l of open) {
      const sold = l.tokens * share;
      l.proceeds += sold * p * (1 - half);
      l.tokens -= sold;
      if (share >= 1) l.tokens = 0;
    }
  }
  const out: LotValue[] = [];
  for (const l of lots) {
    if (l.dead) { missed.push({ buy: l.buy, reason: l.dead }); continue; }
    let value = l.proceeds;
    if (l.tokens > 1e-12 * l.bought) {
      if (typeof latest !== "number" || !(latest > 0)) { missed.push({ buy: l.buy, reason: typeof latest === "number" ? "no_latest_price" : latest }); continue; }
      value += l.tokens * latest * (1 - half);
    }
    out.push({ buy: l.buy, stakeUsd: stake, valueUsd: value, openShare: l.bought > 0 ? Math.max(0, l.tokens) / l.bought : 0 });
  }
  missed.sort((a, b) => a.buy - b.buy);
  return { lots: out, missed };
}

export const lotReturn = (l: LotValue) => l.valueUsd / l.stakeUsd - 1;

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export interface Summary {
  /** Median return per copied buy (0.1 = +10%). */
  medianReturn: number | null;
  /** All money back over all money in, minus one. */
  totalReturn: number | null;
  /** Share of copied buys that ended above their stake. */
  shareMadeMoney: number | null;
  stakedUsd: number;
  pnlUsd: number;
}

export function summarize(lots: LotValue[]): Summary {
  const staked = lots.reduce((s, l) => s + l.stakeUsd, 0);
  const value = lots.reduce((s, l) => s + l.valueUsd, 0);
  return {
    medianReturn: median(lots.map(lotReturn)),
    totalReturn: staked > 0 ? value / staked - 1 : null,
    shareMadeMoney: lots.length ? lots.filter((l) => l.valueUsd > l.stakeUsd).length / lots.length : null,
    stakedUsd: staked,
    pnlUsd: value - staked,
  };
}

// ---------------- one pair, all scenarios ----------------

export interface PairPrices {
  /** Token price at or just after a time (unix s) for a delay, or why there is none. */
  token: (t: number, delayS: number) => number | Miss;
  sol: (t: number) => number | Miss;
  latestToken: number | Miss;
  latestSol: number | Miss;
  nowS: number;
}

/** The wallet's own price on a trade: USD value over tokens. */
export function ownPrice(t: Trade): number | Miss {
  return t.usd !== null && t.usd > 0 && t.amount > 0 ? t.usd / t.amount : "no_trade_price";
}

export interface PairDelayResult {
  /** Lots counted (present in every scenario), by buy index. */
  copy: LotValue[];
  copyCost: LotValue[];
  own: LotValue[];
  sol: LotValue[];
  excluded: Partial<Record<Miss, number>>;
  copied: number;
}

/**
 * For one pair and one delay: the copy (with and without cost), the wallet's own
 * result and SOL, counted only on the buys every scenario could price, so the
 * comparison is always on the same trades.
 */
export function pairAtDelay(trades: Trade[], prices: PairPrices, delayS: number, maxBuys: number = COPY.maxBuysPerPair): PairDelayResult {
  const at = (t: Trade) => Math.floor(Date.parse(t.at) / 1000) + delayS;
  const tokenPrice: PriceOf = (t) => (at(t) > prices.nowS ? "not_yet" : prices.token(at(t), delayS));
  const solPrice: PriceOf = (t) => (at(t) > prices.nowS ? "not_yet" : prices.sol(at(t)));
  const copy = simulate(trades, tokenPrice, prices.latestToken, { maxBuys });
  const copyCost = simulate(trades, tokenPrice, prices.latestToken, { maxBuys, cost: COPY.roundTripCost });
  const own = simulate(trades, ownPrice, prices.latestToken, { maxBuys });
  const sol = simulate(trades, solPrice, prices.latestSol, { maxBuys });
  const reason = new Map<number, Miss>();
  // The copy's reason first, then the wallet's own, then SOL's.
  for (const s of [copy, own, sol]) for (const m of s.missed) if (!reason.has(m.buy)) reason.set(m.buy, m.reason);
  const keep = <T extends { buy: number }>(xs: T[]) => xs.filter((x) => !reason.has(x.buy));
  const excluded: Partial<Record<Miss, number>> = {};
  for (const r of reason.values()) excluded[r] = (excluded[r] ?? 0) + 1;
  const copied = Math.min(maxBuys, trades.filter((t) => t.kind === "buy").length);
  return { copy: keep(copy.lots), copyCost: keep(copyCost.lots), own: keep(own.lots), sol: keep(sol.lots), excluded, copied };
}

/** The trades whose prices matter: the copied buys, and sells while the copy still holds something. */
export function relevantTrades(trades: Trade[], maxBuys: number = COPY.maxBuysPerPair): Trade[] {
  const sorted = [...trades].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const out: Trade[] = [];
  let held = 0, buys = 0, open = false;
  for (const t of sorted) {
    if (t.kind === "buy") {
      held += t.amount;
      if (buys < maxBuys) { out.push(t); open = true; }
      buys++;
    } else {
      if (open) out.push(t);
      const share = held > 0 ? Math.min(1, t.amount / held) : 1;
      held = Math.max(0, held - t.amount);
      if (share >= 1) open = false;
    }
  }
  return out;
}

// ---------------- aggregate ----------------

export interface DelayRow {
  key: DelayKey;
  label: string;
  delaySeconds: number;
  copiedBuys: number;
  counted: number;
  excluded: Partial<Record<Miss, number>>;
  pairs: number;
  wallets: number;
  tokens: number;
  /** Counted buys whose copy still held something at the end (valued at the latest price). */
  stillOpen: number;
  copy: Summary;
  copyWithCost: Summary;
  own: Summary;
  sol: Summary;
}

export function aggregate(perPair: { wallet: string; token: string; byDelay: Record<string, PairDelayResult> }[]): DelayRow[] {
  return COPY.delays.map((d) => {
    const copy: LotValue[] = [], copyCost: LotValue[] = [], own: LotValue[] = [], sol: LotValue[] = [];
    const excluded: Partial<Record<Miss, number>> = {};
    let copied = 0, pairs = 0;
    const wallets = new Set<string>(), tokens = new Set<string>();
    for (const p of perPair) {
      const r = p.byDelay[d.key];
      if (!r) continue;
      copied += r.copied;
      for (const [k, v] of Object.entries(r.excluded)) excluded[k as Miss] = (excluded[k as Miss] ?? 0) + v!;
      if (r.copy.length) { pairs++; wallets.add(p.wallet); tokens.add(p.token); }
      copy.push(...r.copy); copyCost.push(...r.copyCost); own.push(...r.own); sol.push(...r.sol);
    }
    return {
      key: d.key, label: d.label, delaySeconds: d.seconds, copiedBuys: copied, counted: copy.length, excluded,
      pairs, wallets: wallets.size, tokens: tokens.size, stillOpen: copy.filter((l) => l.openShare > 0).length,
      copy: summarize(copy), copyWithCost: summarize(copyCost), own: summarize(own), sol: summarize(sol),
    };
  });
}

const signedPct = (x: number | null) => {
  if (x === null) return "—";
  const v = Math.round(x * 100);
  return `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v)}%`;
};

/** One plain sentence with the result, whatever it is. */
export function resultSentence(rows: DelayRow[]): string {
  const h = rows.find((r) => r.key === "1h");
  const m = rows.find((r) => r.key === "5m");
  const d = rows.find((r) => r.key === "1d");
  if (!h || !h.counted || h.own.medianReturn === null || h.copy.medianReturn === null) return "Too few copied trades could be priced to give a result.";
  const others = [m && m.counted ? `5 minutes late ${signedPct(m.copy.medianReturn)}` : null, d && d.counted ? `a day late ${signedPct(d.copy.medianReturn)}` : null].filter(Boolean).join(", ");
  const tail = `${others ? ` (${others})` : ""}, against ${signedPct(h.sol.medianReturn)} for holding SOL over the same periods.`;
  const n = `${h.counted.toLocaleString("en-US")} copied buy${h.counted === 1 ? "" : "s"}`;
  if (signedPct(h.copy.medianReturn) === signedPct(h.own.medianReturn)) return `On ${n}, copying an hour late made the same median as the wallets themselves, ${signedPct(h.own.medianReturn)} per buy${tail}`;
  if (h.copy.medianReturn < h.own.medianReturn) return `On ${n}, copying an hour late turned the wallets' median ${signedPct(h.own.medianReturn)} per buy into ${signedPct(h.copy.medianReturn)}${tail}`;
  return `On ${n}, copying an hour late made a median ${signedPct(h.copy.medianReturn)} per buy, more than the wallets' own ${signedPct(h.own.medianReturn)}${tail}`;
}
