import { describe, expect, it } from "vitest";
import { buildPicks, firstListed, nearest, picksFor, solTimeline, summarise, SOL, type RawTrade } from "../src/sincePublished.js";
import type { FingerprintRecord } from "../src/fingerprint.js";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const rec = (date: string, recordedAt: string | null): FingerprintRecord => ({ date, sha256: "x", memo: "m", listGeneratedAt: date, computedAt: date, signature: recordedAt ? "sig" : null, cluster: "mainnet-beta", explorerUrl: null, recordedAt, pending: null, note: null });
const buy = (at: string, token: string, price: number, solPrice = 100): RawTrade => ({ at, from: SOL, to: token, fromUsd: solPrice, toUsd: price, anomalous: false });
const sell = (at: string, token: string, price: number): RawTrade => ({ at, from: token, to: USDC, fromUsd: price, toUsd: 1, anomalous: false });

describe("since we published it", () => {
  it("a wallet counts from its first confirmed list; unconfirmed lists are ignored", () => {
    const lists: Record<string, string[]> = { "2026-12-03": ["A"], "2026-12-04": ["A", "B"], "2026-12-05": ["C"] };
    const l = firstListed([rec("2026-12-05", null), rec("2026-12-04", "2026-12-04T22:00:00Z"), rec("2026-12-03", "2026-12-03T22:00:00Z")], (d) => lists[d] ?? null);
    expect(l).toEqual([
      { wallet: "A", date: "2026-12-03", publishedAt: "2026-12-03T22:00:00Z" },
      { wallet: "B", date: "2026-12-04", publishedAt: "2026-12-04T22:00:00Z" },
    ]);
  });

  it("ignores every buy made before publication, even one second before", () => {
    const l = { wallet: "A", date: "2026-12-03", publishedAt: "2026-12-03T22:00:00Z" };
    const p = picksFor(l, [buy("2026-12-03T21:59:59Z", "T1", 1), buy("2026-12-03T22:00:01Z", "T2", 2)]);
    expect(p.map((x) => x.token)).toEqual(["T2"]);
  });

  it("takes only the first buy per token, notes a later sale, and skips stablecoin and SOL legs", () => {
    const l = { wallet: "A", date: "d", publishedAt: "2026-12-03T00:00:00Z" };
    const p = picksFor(l, [buy("2026-12-04T00:00:00Z", "T", 2), buy("2026-12-04T05:00:00Z", "T", 9), sell("2026-12-05T00:00:00Z", "T", 3), { at: "2026-12-04T01:00:00Z", from: USDC, to: SOL, fromUsd: 1, toUsd: 100, anomalous: false }]);
    expect(p).toEqual([{ token: "T", boughtAt: "2026-12-04T00:00:00Z", entry: 2, soldSince: true }]);
  });

  it("skips trades CoinGecko marks as anomalous", () => {
    const l = { wallet: "A", date: "d", publishedAt: "2026-12-03T00:00:00Z" };
    expect(picksFor(l, [{ ...buy("2026-12-04T00:00:00Z", "T", 2), anomalous: true }])).toEqual([]);
  });

  it("compares with SOL over the same span, using a SOL price within an hour", () => {
    const trades = [buy("2026-12-04T00:00:00Z", "T", 1, 100)];
    const sol = solTimeline(trades);
    expect(nearest(sol, Date.parse("2026-12-04T00:30:00Z"), 3_600_000)).toBe(100);
    expect(nearest(sol, Date.parse("2026-12-04T02:00:00Z"), 3_600_000)).toBeNull();
    const picks = buildPicks([{ wallet: "A", date: "d", publishedAt: "2026-12-03T00:00:00Z" }], new Map([["A", trades]]), new Map([["T", 1.5]]), sol, 110, Date.parse("2026-12-06T00:00:00Z"));
    expect(picks[0]!.change).toBeCloseTo(0.5);
    expect(picks[0]!.solChange).toBeCloseTo(0.1);
    expect(picks[0]!.beatSol).toBe(true);
    expect(picks[0]!.ageHours).toBe(48);
  });

  it("a token with no price now is kept out of the figures but not dropped", () => {
    const trades = [buy("2026-12-04T00:00:00Z", "T", 1), buy("2026-12-04T00:00:00Z", "U", 1)];
    const picks = buildPicks([{ wallet: "A", date: "d", publishedAt: "2026-12-03T00:00:00Z" }], new Map([["A", trades]]), new Map([["T", 2]]), solTimeline(trades), 100, Date.parse("2026-12-06T00:00:00Z"));
    expect(picks).toHaveLength(2);
    const s = summarise(picks);
    expect(s.picks).toBe(1);
    expect(s.doubled).toBe(1);
  });
});
