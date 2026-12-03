import { describe, expect, it } from "vitest";
import {
  BEHAVIOUR, INFRA, behaviourLabels, fallAhead, firstFallAfter, labelCount, parseWalletTrades, tokenBehaviour, tokensTradedVerdict, twoWayVerdict, wilson,
  type DailyPrices, type Trade,
} from "../src/behaviour.js";
import { netFlow } from "../src/tokenCheck.js";
import type { TraderRow } from "../src/rules.js";

const row = (buyCount: number, sellCount: number): TraderRow => ({
  token: "T", address: "W", label: null, type: null, name: null, realizedUsd: 5000, unrealizedUsd: null, avgBuyUsd: 1, buyCount, sellCount,
  buyUsd: null, sellUsd: null, receiptId: "r", index: 0,
});
const DAY = 86_400_000;
const d0 = Date.parse("2025-01-01T00:00:00Z");
const day = (i: number) => new Date(d0 + i * DAY).toISOString();
const prices = (vals: number[]): DailyPrices => vals.map((v, i) => [d0 + i * DAY, v]);
const trade = (kind: "buy" | "sell", at: string, amount = 100, usd = 10): Trade => ({ kind, at, amount, usd, tx: "x" });

describe("infrastructure filter", () => {
  it("rule A: more than 1,000 different tokens traded", () => {
    expect(tokensTradedVerdict(INFRA.maxTokensTraded + 1)?.rule).toBe("tokens_traded");
    expect(tokensTradedVerdict(INFRA.maxTokensTraded)).toBeNull();
    expect(tokensTradedVerdict(null)).toBeNull();
  });
  it("rule C: continuous two-way trading on most tokens, or machine pace", () => {
    expect(twoWayVerdict([row(150, 150), row(200, 120), row(5, 3)], 900)?.rule).toBe("two_way_trading");
    expect(twoWayVerdict([row(150, 150), row(5, 3)], 900)).toBeNull(); // exactly half is not "most"
    expect(twoWayVerdict([row(1, 2)], INFRA.maxWinTrades + 1)?.reason).toMatch(/pace typical of bots/);
  });
});

describe("trades and falls", () => {
  it("reads buys and sells of the scanned token only", () => {
    const body = { data: [
      { attributes: { kind: "buy", to_token_address: "M", to_token_amount: "50", from_token_address: "SOL", block_timestamp: day(1), volume_in_usd: "5", tx_hash: "a" } },
      { attributes: { kind: "sell", from_token_address: "M", from_token_amount: "20", to_token_address: "SOL", block_timestamp: day(2), volume_in_usd: "3", tx_hash: "b" } },
      { attributes: { kind: "buy", to_token_address: "OTHER", to_token_amount: "1", block_timestamp: day(3) } },
    ] };
    expect(parseWalletTrades(body, "M").map((t) => [t.kind, t.amount])).toEqual([["buy", 50], ["sell", 20]]);
  });
  it("finds the first 50% fall from the highest price since the wallet started", () => {
    const p = prices([1, 2, 4, 3, 2, 1]);
    expect(firstFallAfter(p, day(0))?.at).toBe(day(4));
    expect(firstFallAfter(p, day(4))?.at).toBe(day(5)); // the day before is included: peak 3, then 1
  });
});

describe("token behaviour", () => {
  const launchAt = day(0);
  it("early entrant and early exiter", () => {
    const b = tokenBehaviour({
      token: "M", launchAt, complete: true, coveredUntil: day(30), prices: prices([1, 3, 4, 1.5, 1]), receiptIds: ["r"],
      trades: [trade("buy", new Date(d0 + 3 * 3_600_000).toISOString(), 100), trade("sell", day(2), 80), trade("sell", day(4), 20)],
    });
    expect(b.earlyEntry).toBe(true);
    expect(b.hoursAfterLaunch).toBe(3);
    expect(b.fall?.at).toBe(day(3));
    expect(b.soldBeforeFall).toBe(80);
    expect(b.earlyExit).toBe(true);
  });
  it("late entry, held through the fall", () => {
    const b = tokenBehaviour({ token: "M", launchAt, complete: true, coveredUntil: day(30), prices: prices([1, 3, 4, 1.5]), receiptIds: [], trades: [trade("buy", day(2)), trade("sell", day(3), 10)] });
    expect(b.earlyEntry).toBe(false);
    expect(b.earlyExit).toBe(false);
  });
  it("skips tokens without complete trade data, without buys, or that never fell", () => {
    expect(tokenBehaviour({ token: "M", launchAt, complete: false, coveredUntil: null, prices: null, receiptIds: [], trades: [] }).earlyEntrySkip).toBe("too_busy");
    expect(tokenBehaviour({ token: "M", launchAt, complete: true, coveredUntil: day(9), prices: prices([1, 2, 3]), receiptIds: [], trades: [trade("sell", day(1))] }).earlyEntrySkip).toBe("no_buys");
    expect(tokenBehaviour({ token: "M", launchAt, complete: true, coveredUntil: day(9), prices: prices([1, 2, 3]), receiptIds: [], trades: [trade("buy", day(1))] }).earlyExitSkip).toBe("no_fall");
    expect(tokenBehaviour({ token: "M", launchAt, complete: true, coveredUntil: day(1), prices: prices([1, 4, 1, 1]), receiptIds: [], trades: [trade("buy", day(0))] }).earlyExitSkip).toBe("history_too_long");
  });
});

describe("labels", () => {
  it("counts measured tokens, reports skipped ones, and needs a majority of at least the minimum", () => {
    const l = labelCount("early_entrant", [true, true, false, null], [null, null, null, "too_busy"]);
    expect(l).toMatchObject({ hits: 2, of: 3, skipped: 1, given: true, text: "early entrant: 2 of 3 tokens" });
    expect(labelCount("early_entrant", [true, true], [null, null]).given).toBe(BEHAVIOUR.minTokens <= 2);
    expect(labelCount("early_exiter", [true, false, false, true], []).given).toBe(false);
  });
  it("consistent winner comes from the wallet record", () => {
    const [, , c] = behaviourLabels([], { inProfit: 12, inLoss: 2, flat: 3 });
    expect(c).toMatchObject({ hits: 12, of: 14, skipped: 3, given: true, text: "consistent winner: 12 of 14 tokens closed" });
  });
});

describe("token check net flow", () => {
  it("nets buys against sells in USD since a time", () => {
    const n = netFlow([trade("buy", day(1), 1, 100), trade("sell", day(2), 1, 30), trade("sell", day(0), 1, 999)], d0 + DAY);
    expect(n).toEqual({ buys: 1, sells: 1, boughtUsd: 100, soldUsd: 30, netUsd: 70 });
  });
});

describe("track-record helpers", () => {
  it("marks days followed by a 50% fall within 7 days", () => {
    const m = fallAhead(prices([10, 10, 4, 4, 4, 4, 4, 4, 4, 4, 4]), 7);
    expect(m.get(day(0).slice(0, 10))).toBe(true);
    expect(m.get(day(2).slice(0, 10))).toBe(false);
    expect(m.has(day(9).slice(0, 10))).toBe(false); // not a full week ahead
  });
  it("Wilson interval", () => {
    const [lo, hi] = wilson(50, 100)!;
    expect(lo).toBeCloseTo(0.404, 2);
    expect(hi).toBeCloseTo(0.596, 2);
    expect(wilson(0, 0)).toBeNull();
  });
});
