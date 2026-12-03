import { describe, expect, it } from "vitest";
import {
  DISCLAIMER, PARAMS, aggregateHeldNow, earliestBuy, earlyEntryFlag, findRepeatWinners, highActivityReason, labelFlag,
  launchTime, minutesBetween, shortStatement, utc, needsNextBalancePage, parseTraders, summarizeBalances, summarizePnl, zeroCostFlag,
  type TraderRow,
} from "../src/rules.js";
import { isExpired, needsRun, type Results } from "../src/pipeline.js";

const row = (token: string, address: string, realizedUsd: number, extra: Partial<TraderRow> = {}): TraderRow => ({
  token, address, label: null, type: null, name: null, realizedUsd, unrealizedUsd: null, avgBuyUsd: 1, buyCount: 5, sellCount: 5,
  buyUsd: null, sellUsd: null, receiptId: `r-${token}`, index: 0, ...extra,
});

describe("parseTraders", () => {
  it("reads CoinGecko's top-trader fields as numbers", () => {
    const body = { data: { attributes: { traders: [
      { address: "W1", label: null, type: null, realized_pnl_usd: "1500.5", unrealized_pnl_usd: null, average_buy_price_usd: "0", total_buy_count: 0, total_sell_count: 3 },
      { address: "", realized_pnl_usd: "9" },
    ] } } };
    const rows = parseTraders("T1", body, "rc1");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ token: "T1", address: "W1", realizedUsd: 1500.5, avgBuyUsd: 0, unrealizedUsd: null, sellCount: 3, receiptId: "rc1", index: 0 });
  });
});

describe("findRepeatWinners", () => {
  it("counts distinct tokens above the minimum and ranks by count, then profit", () => {
    const rows = [
      row("A", "W1", 5000), row("B", "W1", 2000), row("C", "W1", 1500),
      row("A", "W2", 90000), row("B", "W2", 80000), row("C", "W2", 1000), // exactly the minimum is not a win
      row("A", "W3", 2000), row("B", "W3", 2000), row("C", "W3", 2000), row("D", "W3", 2000),
      row("A", "W4", 100000), row("B", "W4", 100000), row("C", "W4", 100000),
    ];
    const { winners, winCountHistogram } = findRepeatWinners(rows);
    expect(winners.map((w) => w.address)).toEqual(["W3", "W4", "W1"]);
    expect(winners[0]!.winCount).toBe(4);
    expect(winners[2]!.winsRealizedUsd).toBe(8500);
    expect(winCountHistogram).toEqual({ 2: 1, 3: 2, 4: 1 });
  });
  it("keeps losses as other appearances", () => {
    const { winners } = findRepeatWinners([row("A", "W", 5000), row("B", "W", 5000), row("C", "W", 5000), row("D", "W", -700)]);
    expect(winners[0]!.otherAppearances.map((r) => r.realizedUsd)).toEqual([-700]);
  });
  it("leaves out addresses CoinGecko labels as pools, exchanges or programs", () => {
    const rows = ["A", "B", "C"].map((t) => row(t, "P", 5000, { label: "Raydium Pool" }));
    const { winners, excluded } = findRepeatWinners(rows);
    expect(winners).toHaveLength(0);
    expect(excluded[0]!.reason).toContain("Raydium Pool");
  });
  it("counts one line per wallet per token", () => {
    const { winners } = findRepeatWinners([row("A", "W", 5000), row("A", "W", 7000), row("B", "W", 5000)]);
    expect(winners).toHaveLength(0);
  });
});

describe("high-activity accounts", () => {
  it("uses trade count first, then tokens traded", () => {
    expect(highActivityReason(PARAMS.highActivityTrades + 1, null)).toMatch(/buys and sells/);
    expect(highActivityReason(100, PARAMS.highActivityTokens + 1)).toMatch(/different tokens/);
    expect(highActivityReason(100, 50)).toBeNull();
  });
});

describe("summarizePnl", () => {
  it("computes the share of tokens closed in profit, leaving out SOL and stablecoins", () => {
    const page = { data: { attributes: { total_tokens: 5, total_realized_pnl_usd: "900", total_unrealized_pnl_usd: "-5", token_stats: [
      { address: "So11111111111111111111111111111111111111112", symbol: "SOL", realized_pnl_usd: "100000" },
      { address: "M1", symbol: "A", realized_pnl_usd: "1000" },
      { address: "M2", symbol: "B", realized_pnl_usd: "500" },
      { address: "M3", symbol: "C", realized_pnl_usd: "-600" },
      { address: "M4", symbol: "D", realized_pnl_usd: "0" },
    ] } } };
    const s = summarizePnl([page]);
    expect(s).toMatchObject({ totalTokens: 5, realizedUsd: 900, tokensRead: 4, inProfit: 2, inLoss: 1, flat: 1, realizedGainsUsd: 1500, realizedLossesUsd: -600, partial: false });
    expect(s.shareInProfit).toBeCloseTo(2 / 3);
    expect(s.biggestLosses[0]!.mint).toBe("M3");
  });
  it("marks a record as partial when not every line was read", () => {
    const s = summarizePnl([{ data: { attributes: { total_tokens: 900, token_stats: [{ address: "M", realized_pnl_usd: "1" }] } } }]);
    expect(s.partial).toBe(true);
    expect(s.shareInProfit).toBeNull();
  });
});

describe("holdings", () => {
  const page = (vals: number[]) => ({ data: { attributes: { total_value_usd: "1", balances: vals.map((v, i) => ({ address: `M${i}`, symbol: `S${i}`, value_usd: String(v), total_reserve_in_usd: "50000" })) } } });
  it("keeps holdings above the minimum, largest first", () => {
    const s = summarizeBalances([page([10, 500, 60])]);
    expect(s.holdings.map((h) => h.valueUsd)).toEqual([500, 60]);
  });
  it("leaves out tokens with too little liquidity to trade (airdropped spam)", () => {
    const p = { data: { attributes: { balances: [
      { address: "A", value_usd: "900", total_reserve_in_usd: "12" },
      { address: "B", value_usd: "900", total_reserve_in_usd: null },
      { address: "C", value_usd: "900", total_reserve_in_usd: "20000" },
    ] } } };
    expect(summarizeBalances([p]).holdings.map((h) => h.mint)).toEqual(["C"]);
  });
  it("asks for another page only when the last row is still above the minimum", () => {
    expect(needsNextBalancePage(page([500, 400]), 2)).toBe(true);
    expect(needsNextBalancePage(page([500, 4]), 2)).toBe(false);
    expect(needsNextBalancePage(page([500]), 2)).toBe(false);
  });
  it("ranks tokens by how many wallets hold them", () => {
    const h = aggregateHeldNow([
      { address: "W1", holdings: [{ mint: "X", symbol: "X", name: null, valueUsd: 100, coinId: null }, { mint: "Y", symbol: "Y", name: null, valueUsd: 9000, coinId: null }] },
      { address: "W2", holdings: [{ mint: "X", symbol: "X", name: null, valueUsd: 50, coinId: null }] },
    ]);
    expect(h[0]).toMatchObject({ mint: "X", holders: ["W1", "W2"], totalValueUsd: 150 });
  });
});

describe("possible-insider rules", () => {
  const symbols = new Map([["A", "AAA"], ["B", "BBB"], ["C", "CCC"]]);
  it("zero-cost fires on two or more winning tokens with a $0 average buy price", () => {
    const one = findRepeatWinners([row("A", "W", 5000, { avgBuyUsd: 0 }), row("B", "W", 5000), row("C", "W", 5000)]).winners[0]!;
    expect(zeroCostFlag(one, symbols)).toBeNull();
    const two = findRepeatWinners([row("A", "W", 5000, { avgBuyUsd: 0 }), row("B", "W", 5000, { avgBuyUsd: 0 }), row("C", "W", 5000, { avgBuyUsd: null })]).winners[0]!;
    const f = zeroCostFlag(two, symbols)!;
    expect(f.rule).toBe("zero_cost");
    expect(f.facts).toHaveLength(2);
    expect(f.statement.startsWith("Flagged automatically by rule: received tokens at zero cost")).toBe(true);
    expect(f.statement.endsWith(DISCLAIMER)).toBe(true);
    expect(shortStatement(f, 1)).toContain("1 more on the wallet page");
  });
  it("early entry needs two tokens bought within the window after the first pool", () => {
    const c = (token: string, m: number | null) => ({ token, launchAt: "2025-01-01T00:00:00Z", firstBuyAt: null, minutesAfterLaunch: m, truncated: false, receiptIds: ["x"] });
    expect(earlyEntryFlag([c("A", 5), c("B", 61)], symbols)).toBeNull();
    expect(earlyEntryFlag([c("A", 5), c("B", 60), c("C", null)], symbols)?.facts).toHaveLength(2);
  });
  it("finds the earliest buy by this wallet of this token", () => {
    const t = (kind: string, ts: string, to = "M", from = "W") => ({ attributes: { kind, block_timestamp: ts, to_token_address: to, tx_from_address: from } });
    const trades = [t("buy", "2025-01-01T00:30:00Z"), t("sell", "2025-01-01T00:01:00Z"), t("buy", "2025-01-01T00:10:00Z"), t("buy", "2025-01-01T00:02:00Z", "OTHER"), t("buy", "2025-01-01T00:03:00Z", "M", "SOMEONE")];
    expect(earliestBuy(trades, "W", "M")).toBe("2025-01-01T00:10:00Z");
    expect(earliestBuy([], "W", "M")).toBeNull();
  });
  it("takes the earliest pool creation as the launch", () => {
    const l = launchTime([{ attributes: { address: "P2", pool_created_at: "2025-02-01T00:00:00Z" } }, { attributes: { address: "P1", pool_created_at: "2025-01-01T00:00:00Z" } }, { attributes: {} }]);
    expect(l).toEqual({ at: "2025-01-01T00:00:00Z", pool: "P1" });
    expect(minutesBetween("2025-01-01T00:00:00Z", "2025-01-01T00:07:30Z")).toBe(7.5);
    expect(utc("2026-09-11T20:02:18Z")).toBe("2026-09-11 20:02:18 UTC");
  });
  it("label rule fires only on insider-like CoinGecko labels", () => {
    expect(labelFlag({ label: "Sniper", type: null, name: null, wins: [row("A", "W", 5000)] })?.rule).toBe("coingecko_label");
    expect(labelFlag({ label: "Whale", type: null, name: null, wins: [] })).toBeNull();
    expect(labelFlag({ label: null, type: null, name: "Devon", wins: [] })).toBeNull();
  });
});

describe("freshness", () => {
  const r = (ageH: number) => ({ version: 1, dataAsOf: new Date(Date.parse("2026-12-03T00:00:00Z") - ageH * 3600_000).toISOString() }) as Results;
  const now = Date.parse("2026-12-03T00:00:00Z");
  it("runs when missing or 23 hours old, and expires at 24 hours", () => {
    expect(needsRun(null, now)).toBe(true);
    expect(needsRun(r(1), now)).toBe(false);
    expect(needsRun(r(23), now)).toBe(true);
    expect(isExpired(r(23.5), now)).toBe(false);
    expect(isExpired(r(24), now)).toBe(true);
  });
});
