import { describe, expect, it } from "vitest";
import { CHART, chartMarkers, chartWindow, chartableTokens, closesFromOhlcv, coversFirstTrade, fetchCloses, walletChart } from "../src/chart.js";
import { tokenBehaviour, type Trade } from "../src/behaviour.js";

const DAY = 86_400;
const iso = (s: number) => new Date(s * 1000).toISOString();
const t0 = Date.parse("2026-01-01T00:00:00Z") / 1000;
const trade = (kind: Trade["kind"], s: number, amount = 10): Trade => ({ at: iso(s), kind, amount, usd: 1, tx: "x" });

describe("price chart", () => {
  const b = tokenBehaviour({
    token: "M", launchAt: iso(t0), complete: true, coveredUntil: iso(t0 + 60 * DAY), prices: null, receiptIds: [],
    trades: [trade("sell", t0 + 20 * DAY + 5), trade("buy", t0 + 3 * DAY + 100), trade("sell", t0 + 9 * DAY)],
  });

  it("keeps first buy and first and last sell from the trades read", () => {
    expect(b.firstBuyAt).toBe(iso(t0 + 3 * DAY + 100));
    expect(b.firstSellAt).toBe(iso(t0 + 9 * DAY));
    expect(b.lastSellAt).toBe(iso(t0 + 20 * DAY + 5));
    expect([b.buys, b.sells]).toEqual([1, 2]);
  });

  it("shows from a little before entry (not before the first pool) to a while after exit, never past today", () => {
    const now = t0 + 1000 * DAY;
    expect(chartWindow(b, now)).toEqual({ fromS: t0, toS: t0 + (20 + CHART.padAfterDays + 1) * DAY });
    const soon = t0 + 30 * DAY + 500;
    expect(chartWindow(b, soon)!.toS).toBe(t0 + 31 * DAY);
  });

  it("marks entry, exit and the fall with dates", () => {
    const m = chartMarkers({ ...b, fall: { at: iso(t0 + 25 * DAY), peakAt: iso(t0 + 4 * DAY) } });
    expect(m.markers.map((x) => x.text)).toEqual(["First buy 2026-01-04", "Last sell 2026-01-21", "Closed 50% below its peak 2026-01-26"]);
    expect(m.tradeNote).toContain("1 buy and 2 sells read");
  });

  it("says why there is no entry when the tokens arrived by transfer", () => {
    const nb = tokenBehaviour({ token: "M", launchAt: iso(t0), complete: true, coveredUntil: iso(t0 + 9 * DAY), prices: null, receiptIds: [], trades: [trade("sell", t0 + DAY)] });
    const m = chartMarkers(nb);
    expect(m.markers.map((x) => x.kind)).toEqual(["exit"]);
    expect(m.tradeNote).toContain("no buy found");
    expect(chartWindow(nb, t0 + 400 * DAY)!.fromS).toBe(t0);
  });

  it("charts only tokens with a trade date, at most the limit", () => {
    const none = tokenBehaviour({ token: "N", launchAt: null, complete: false, coveredUntil: null, prices: null, receiptIds: [], trades: [] });
    expect(chartableTokens([none, b, b, b, b, b]).length).toBe(CHART.perWallet);
    expect(chartableTokens([none])).toEqual([]);
  });

  it("turns OHLCV pages (newest first, overlapping) into one ascending close per day inside the window", () => {
    const w = { fromS: t0 + DAY, toS: t0 + 4 * DAY };
    const page = (rows: number[][]) => ({ data: { attributes: { ohlcv_list: rows } } });
    const closes = closesFromOhlcv([page([[t0 + 3 * DAY, 1, 1, 1, 3, 0], [t0 + 2 * DAY, 1, 1, 1, 2, 0]]), page([[t0 + 2 * DAY, 1, 1, 1, 2, 0], [t0 + DAY, 1, 1, 1, 1, 0], [t0, 1, 1, 1, 9, 0]]), page([[t0 + 5 * DAY, 0, 0, 0, 0, 0]])], w);
    expect(closes).toEqual([[t0 + DAY, 1], [t0 + 2 * DAY, 2], [t0 + 3 * DAY, 3]]);
  });

  it("pages back at most CHART.maxPages requests and stops once the window start is reached", async () => {
    const calls: number[] = [];
    const page = async (before: number) => {
      calls.push(before);
      const rows = Array.from({ length: 180 }, (_, i) => [before - (i + 1) * DAY, 1, 1, 1, 1, 1]);
      return { data: { data: { attributes: { ohlcv_list: rows } } }, receipt: { id: String(calls.length) } as any };
    };
    const short = await fetchCloses(page, { fromS: t0, toS: t0 + 100 * DAY });
    expect(calls.length).toBe(1);
    expect(short.reachesStart).toBe(true);
    calls.length = 0;
    const long = await fetchCloses(page, { fromS: t0, toS: t0 + 2000 * DAY });
    expect(calls.length).toBe(CHART.maxPages);
    expect(long.reachesStart).toBe(false);
    expect(long.receipts.length).toBe(CHART.maxPages);
    calls.length = 0;
    const empty = await fetchCloses(async (before) => (calls.push(before), { data: { data: { attributes: { ohlcv_list: [] } } }, receipt: {} as any }), { fromS: t0, toS: t0 + 100 * DAY });
    expect(calls.length).toBe(1);
    expect(empty.reachesStart).toBe(false);
  });

  it("falls back to the first pool when the token's main pool starts after the wallet's first trade", async () => {
    const rows = (from: number, to: number) => ({ data: { attributes: { ohlcv_list: Array.from({ length: (to - from) / DAY }, (_, i) => [to - (i + 1) * DAY, 1, 1, 1, 2, 1]) } } });
    const cg = {
      tokenOhlcv: async () => ({ data: rows(t0 + 15 * DAY, t0 + 40 * DAY), receipt: { id: "t" } }),
      poolOhlcv: async (_p: string, _tf: string, o: { token?: string }) => ({ data: o.token === "M" ? rows(t0, t0 + 40 * DAY) : rows(0, 0), receipt: { id: "p" } }),
    };
    const c = await walletChart(cg as any, b, { firstPool: "P", nowS: t0 + 40 * DAY });
    expect(c!.source).toEqual({ kind: "first_pool", pool: "P" });
    expect(coversFirstTrade(c!.closes, b)).toBe(true);
    expect(c!.receipts.map((r) => r.id).at(-1)).toBe("p");
    const noPool = await walletChart(cg as any, b, { nowS: t0 + 40 * DAY });
    expect(noPool!.source.kind).toBe("token");
  });
});
