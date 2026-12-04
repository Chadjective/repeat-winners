import { describe, expect, it } from "vitest";
import type { Trade } from "../src/behaviour.js";
import {
  COPY, CandleSeries, aggregate, median, ownPrice, pairAtDelay, pointAtOrAfter, priceAtOrAfter, relevantTrades, requestsNeeded,
  resultSentence, simulate, summarize, type PriceOf,
} from "../src/copyCheck.js";
import { seededShuffle } from "../src/copyRun.js";

const T0 = Date.parse("2026-08-01T00:00:00Z") / 1000;
const iso = (s: number) => new Date(s * 1000).toISOString();
const buy = (s: number, amount: number, usd: number | null = null): Trade => ({ at: iso(s), kind: "buy", amount, usd, tx: "" });
const sell = (s: number, amount: number, usd: number | null = null): Trade => ({ at: iso(s), kind: "sell", amount, usd, tx: "" });
/** A price per trade time (unix s). */
const byTime = (m: Record<number, number>): PriceOf => (t) => m[Date.parse(t.at) / 1000] ?? "no_price";

describe("delay lookup", () => {
  const minute = new Map<number, number>([[T0, 1], [T0 + 60, 2], [T0 + 600, 3]]);

  it("uses the close of the candle that contains the time", () => {
    expect(priceAtOrAfter(minute, 60, T0 + 30, 900)).toBe(1);
    expect(priceAtOrAfter(minute, 60, T0 + 60, 900)).toBe(2);
  });

  it("else the first candle after it, within the window", () => {
    expect(priceAtOrAfter(minute, 60, T0 + 125, 900)).toBe(3); // next candle starts 7.9 minutes later
    expect(priceAtOrAfter(minute, 60, T0 + 125, 300)).toBeNull(); // too far: "no price"
    expect(priceAtOrAfter(minute, 60, T0 + 700, 900)).toBeNull(); // nothing later
  });

  it("never uses a candle that ended before the time", () => {
    const m = new Map<number, number>([[T0, 5]]);
    expect(priceAtOrAfter(m, 60, T0 + 61, 3600)).toBeNull();
  });

  it("works the same on hourly candles", () => {
    const hour = new Map<number, number>([[T0 + 3600, 7]]);
    expect(priceAtOrAfter(hour, 3600, T0 + 3600 + 1800, 3 * 3600)).toBe(7);
    expect(priceAtOrAfter(hour, 3600, T0 + 10, 3 * 3600)).toBe(7);
  });

  it("price points: the first at or after the time", () => {
    const pts = new Map<number, number>([[T0, 10], [T0 + 3600, 11], [T0 + 7200, 12]]);
    expect(pointAtOrAfter(pts, T0, 3600)).toBe(10);
    expect(pointAtOrAfter(pts, T0 + 1, 3600)).toBe(11);
    expect(pointAtOrAfter(pts, T0 + 1, 1000)).toBeNull();
  });

  it("knows which times a page answers, and an empty page means nothing older exists", () => {
    const s = new CandleSeries(60);
    s.addPage([[T0 + 600, 1, 1, 1, 3, 1], [T0, 1, 1, 1, 1, 1]], T0 + 1200);
    expect(s.covers(T0 + 100, 900)).toBe(true);
    expect(s.covers(T0 + 600, 900)).toBe(false); // the window runs past the page
    expect(s.covers(T0 - 120, 60)).toBe(false);
    expect(s.priceAt(T0 + 300, 900)).toBe(3);
    const e = new CandleSeries(60);
    e.addPage([], T0);
    expect(e.covers(T0 - 86_400 * 365, 900)).toBe(true);
    expect(e.priceAt(T0 - 1000, 900)).toBeNull();
  });

  it("bounds the requests a set of lookups needs", () => {
    // Three trades within an hour share one page of 1000 minutes; one a week later needs another.
    const ts = [T0, T0 + 300, T0 + 3600, T0 + 7 * 86_400];
    expect(requestsNeeded(ts, 1000 * 60, 900)).toBe(2);
    expect(requestsNeeded([], 60_000, 900)).toBe(0);
  });
});

describe("return arithmetic", () => {
  it("equal stake, the same share sold, the rest at the latest price", () => {
    // Wallet buys 1,000 at 1, sells 500 (half) at 2. The copy buys $100 at 1 (100 tokens), sells 50 at 2 ($100),
    // and the other 50 are valued at the latest price of 4 ($200): $300 for $100, +200%.
    const trades = [buy(T0, 1000), sell(T0 + 3600, 500)];
    const r = simulate(trades, byTime({ [T0]: 1, [T0 + 3600]: 2 }), 4);
    expect(r.missed).toEqual([]);
    expect(r.lots).toHaveLength(1);
    expect(r.lots[0]!.valueUsd).toBeCloseTo(300);
    expect(r.lots[0]!.openShare).toBeCloseTo(0.5);
  });

  it("each copied buy is its own $100 lot, and a sale cuts every open lot by the same share", () => {
    const trades = [buy(T0, 100), buy(T0 + 60, 100), sell(T0 + 120, 200)];
    const r = simulate(trades, byTime({ [T0]: 1, [T0 + 60]: 2, [T0 + 120]: 4 }), 1);
    expect(r.lots.map((l) => l.valueUsd)).toEqual([400, 200]);
    expect(r.lots.every((l) => l.openShare === 0)).toBe(true);
  });

  it("selling more than the trades read show it bought sells everything", () => {
    const trades = [buy(T0, 10), sell(T0 + 60, 50)];
    const r = simulate(trades, byTime({ [T0]: 1, [T0 + 60]: 3 }), 100);
    expect(r.lots[0]!.valueUsd).toBeCloseTo(300);
    expect(r.lots[0]!.openShare).toBe(0);
  });

  it("copies only the first buys, but every buy counts toward the wallet's holding", () => {
    const trades = [buy(T0, 100), buy(T0 + 60, 100), sell(T0 + 120, 100)];
    const r = simulate(trades, byTime({ [T0]: 1, [T0 + 60]: 1, [T0 + 120]: 2 }), 1, { maxBuys: 1 });
    // One lot of 100 tokens; the wallet sold half its 200, so the copy sells 50 at 2 and keeps 50 at 1.
    expect(r.lots).toHaveLength(1);
    expect(r.lots[0]!.valueUsd).toBeCloseTo(150);
  });

  it("the wallet's own price is the trade's USD value over its tokens", () => {
    expect(ownPrice(buy(T0, 200, 50))).toBe(0.25);
    expect(ownPrice(buy(T0, 200, null))).toBe("no_trade_price");
  });

  it("summaries: median and total return, share that made money", () => {
    const lots = [100, 300, 50].map((v, i) => ({ buy: i, stakeUsd: 100, valueUsd: v, openShare: 0 }));
    const s = summarize(lots);
    expect(s.medianReturn).toBe(0);
    expect(s.totalReturn).toBeCloseTo(0.5);
    expect(s.shareMadeMoney).toBeCloseTo(1 / 3);
    expect(median([])).toBeNull();
    expect(median([1, 3])).toBe(2);
  });
});

describe("the cost variant", () => {
  it("takes 1% on the buy and 1% on each sale and on the final valuation", () => {
    const trades = [buy(T0, 1000), sell(T0 + 60, 500)];
    const r = simulate(trades, byTime({ [T0]: 1, [T0 + 60]: 2 }), 4, { cost: COPY.roundTripCost });
    // 99 tokens; 49.5 sold at 2 → 98.01; 49.5 held at 4 → 196.02.
    expect(r.lots[0]!.valueUsd).toBeCloseTo(99 * 0.5 * 2 * 0.99 + 99 * 0.5 * 4 * 0.99);
  });

  it("a flat price loses about 2% round trip", () => {
    const r = simulate([buy(T0, 10), sell(T0 + 60, 10)], () => 1, 1, { cost: 0.02 });
    expect(r.lots[0]!.valueUsd / 100 - 1).toBeCloseTo(-0.0199, 4);
  });
});

describe("exclusions", () => {
  const prices = (m: Record<number, number>, extra: Partial<Parameters<typeof pairAtDelay>[1]> = {}) => ({
    token: (t: number) => m[t] ?? ("no_price" as const),
    sol: () => 50,
    latestToken: 1,
    latestSol: 50,
    nowS: T0 + 10 * 86_400,
    ...extra,
  });

  it("a buy with no price at the delayed time is left out and counted", () => {
    const trades = [buy(T0, 10, 10), buy(T0 + 600, 10, 10), sell(T0 + 1200, 20, 40)];
    const r = pairAtDelay(trades, prices({ [T0 + 300]: 1, [T0 + 1500]: 2 }), 300);
    expect(r.copied).toBe(2);
    expect(r.copy.map((l) => l.buy)).toEqual([0]);
    expect(r.excluded).toEqual({ no_price: 1 });
    // The comparison is on the same buys.
    expect(r.own.map((l) => l.buy)).toEqual([0]);
    expect(r.sol.map((l) => l.buy)).toEqual([0]);
  });

  it("a later sale with no price drops the buys it would have sold", () => {
    const trades = [buy(T0, 10, 10), sell(T0 + 600, 5, 10)];
    const r = pairAtDelay(trades, prices({ [T0 + 3600]: 1 }), 3600);
    expect(r.copy).toEqual([]);
    expect(r.excluded).toEqual({ no_price: 1 });
  });

  it("a delayed time after now is 'not yet'", () => {
    const now = T0 + 3600;
    const trades = [buy(T0, 10, 10)];
    const r = pairAtDelay(trades, prices({ [T0 + 86_400]: 1 }, { nowS: now }), 86_400);
    expect(r.excluded).toEqual({ not_yet: 1 });
  });

  it("an open position with no latest price is left out", () => {
    const r = pairAtDelay([buy(T0, 10, 10)], prices({ [T0]: 1 }, { latestToken: "no_latest_price" }), 0);
    expect(r.excluded).toEqual({ no_latest_price: 1 });
  });

  it("a buy the wallet's own trade cannot price is left out of every column", () => {
    const r = pairAtDelay([buy(T0, 10, null), sell(T0 + 60, 10, 20)], prices({ [T0]: 1, [T0 + 60]: 2 }), 0);
    expect(r.copy).toEqual([]);
    expect(r.excluded).toEqual({ no_trade_price: 1 });
  });

  it("aggregates rows per delay with the exclusions added up", () => {
    const trades = [buy(T0, 10, 10), sell(T0 + 86_400 * 2, 10, 30)];
    const m = { [T0]: 1, [T0 + 300]: 1, [T0 + 3600]: 1.5, [T0 + 86_400 * 2]: 3, [T0 + 86_400 * 2 + 300]: 3, [T0 + 86_400 * 2 + 3600]: 2.5 };
    const byDelay = Object.fromEntries(COPY.delays.map((d) => [d.key, pairAtDelay(trades, prices(m), d.seconds)]));
    const rows = aggregate([{ wallet: "w1", token: "t1", byDelay }]);
    const h = rows.find((r) => r.key === "1h")!;
    expect(h.counted).toBe(1);
    expect(h.own.medianReturn).toBeCloseTo(2); // bought at 1, sold at 3
    expect(h.copy.medianReturn).toBeCloseTo(2.5 / 1.5 - 1);
    const d = rows.find((r) => r.key === "1d")!;
    expect(d.counted).toBe(0);
    expect(d.excluded).toEqual({ no_price: 1 });
    expect(resultSentence(rows)).toBe("On 1 copied buy, copying an hour late turned the wallets' median +200% per buy into +67% (5 minutes late +200%), against 0% for holding SOL over the same periods.");
  });
});

describe("sample and relevant trades", () => {
  it("prices only the copied buys and the sales while the copy still holds something", () => {
    const trades = [sell(T0 - 60, 5), buy(T0, 10), sell(T0 + 60, 10), sell(T0 + 120, 3), buy(T0 + 180, 10)];
    const rel = relevantTrades(trades, 1);
    expect(rel.map((t) => Date.parse(t.at) / 1000)).toEqual([T0, T0 + 60]);
  });

  it("the seeded shuffle is repeatable and a permutation", () => {
    const xs = Array.from({ length: 20 }, (_, i) => i);
    const a = seededShuffle(xs, "s1"), b = seededShuffle(xs, "s1"), c = seededShuffle(xs, "s2");
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
    expect([...a].sort((x, y) => x - y)).toEqual(xs);
  });
});

describe("an empty run never replaces a real result", () => {
  it("reads past a saved result with no pairs priced to the committed snapshot", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { readCopyCheck } = await import("../src/copyRun.js");
    const dir = mkdtempSync(join(tmpdir(), "copy-"));
    const empty = join(dir, "empty.json"), real = join(dir, "real.json");
    writeFileSync(empty, JSON.stringify({ version: 1, sample: { pairsUsed: 0 } }));
    writeFileSync(real, JSON.stringify({ version: 1, sample: { pairsUsed: 12 } }));
    expect(readCopyCheck(empty, real)?.sample.pairsUsed).toBe(12);
    expect(readCopyCheck(empty)).toBeNull();
  });

  it("stops before writing when the list has no pairs with trade times", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { runCopyCheck } = await import("../src/copyRun.js");
    const results = { generatedAt: "2026-12-03T22:25:23.891Z", wallets: [{ address: "W", behaviour: [{ token: "T", complete: true }] }] } as any;
    await expect(runCopyCheck({ results, dataDir: mkdtempSync(join(tmpdir(), "copy-")), apiKey: "x", baseUrl: "http://127.0.0.1:9" } as any))
      .rejects.toThrow(/no wallet-token pairs/);
  });
});
