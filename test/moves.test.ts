import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MovesState, dueWindow, movesConfig, movesMessage, movesStep, summarizeMoves } from "../src/moves.js";
import type { RawTrade } from "../src/sincePublished.js";

const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const T1 = "TokenAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA1";
const T2 = "TokenBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB2";
const H = 3600_000;
const t0 = Date.parse("2026-12-14T12:00:00Z");
const trade = (at: number, from: string, to: string, anomalous = false): RawTrade => ({ at: new Date(at).toISOString(), from, to, fromUsd: 1, toUsd: 1, anomalous });

describe("summarizeMoves", () => {
  it("counts each wallet once per token as buyer or seller, inside the window only", () => {
    const by = new Map<string, RawTrade[]>([
      ["w1", [trade(t0 + 10, SOL, T1), trade(t0 + 20, SOL, T1), trade(t0 + 30, T2, USDC)]],
      ["w2", [trade(t0 + 40, USDC, T1), trade(t0 - 10, SOL, T2) /* before the window */]],
      ["w3", [trade(t0 + 50, T1, SOL), trade(t0 + 60, SOL, T2, true) /* anomalous */]],
    ]);
    const m = summarizeMoves(by, t0, t0 + 2 * H);
    expect(m).toEqual([
      { token: T1, buyers: ["w1", "w2"], sellers: ["w3"] },
      { token: T2, buyers: [], sellers: ["w1"] },
    ]);
  });
  it("ignores token-to-token and base-to-base swaps", () => {
    const by = new Map([["w1", [trade(t0, T1, T2), trade(t0, SOL, USDC)]]]);
    expect(summarizeMoves(by, t0, t0 + H)).toEqual([]);
  });
});

describe("movesMessage", () => {
  const base = { fromMs: t0, toMs: t0 + 2 * H, listDate: "2026-12-14", walletsRead: 54, siteUrl: "https://x.test" };
  it("is null when nothing happened, so quiet windows post nothing", () => {
    expect(movesMessage({ ...base, moves: [], symbols: new Map() })).toBeNull();
  });
  it("names tokens by symbol or short address, links the token check and carries the disclaimers", () => {
    const text = movesMessage({ ...base, moves: [{ token: T1, buyers: ["a", "b"], sellers: ["c"] }, { token: T2, buyers: [], sellers: ["a"] }], symbols: new Map([[T1, "BONK"]]) })!;
    expect(text).toContain("12:00 to 14:00 UTC");
    expect(text).toContain("3 of the 54 wallets on the 2026-12-14 list traded");
    expect(text).toContain("• BONK: 2 bought, 1 sold");
    expect(text).toContain("• Toke…BBB2: 1 sold");
    expect(text).toContain(`https://x.test/#/?mint=${T1}`);
    expect(text).toContain("not what to do");
    expect(text).toContain("Data provided by CoinGecko · Not financial advice.");
  });
  it("shows at most five tokens", () => {
    const moves = Array.from({ length: 8 }, (_, i) => ({ token: `Tok${i}xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`, buyers: ["a"], sellers: [] }));
    const text = movesMessage({ ...base, moves, symbols: new Map() })!;
    expect(text.match(/^• /gm)).toHaveLength(5);
    expect(text).toContain("…and 3 more tokens.");
  });
});

describe("dueWindow and config", () => {
  it("first run covers the last interval; then waits a full interval; long gaps are capped", () => {
    expect(dueWindow(null, t0, 2 * H)).toEqual({ fromMs: t0 - 2 * H, toMs: t0 });
    expect(dueWindow(t0, t0 + H, 2 * H)).toBeNull();
    expect(dueWindow(t0, t0 + 2 * H, 2 * H)).toEqual({ fromMs: t0, toMs: t0 + 2 * H });
    expect(dueWindow(t0, t0 + 10 * H, 2 * H)).toEqual({ fromMs: t0 + 8 * H, toMs: t0 + 10 * H });
  });
  it("defaults to 2 hours and can be switched off", () => {
    expect(movesConfig({})).toEqual({ everyMs: 2 * H });
    expect(movesConfig({ MOVES_EVERY_HOURS: "3" })).toEqual({ everyMs: 3 * H });
    expect(movesConfig({ MOVES_EVERY_HOURS: "0" })).toEqual({ everyMs: 2 * H });
    expect(movesConfig({ REPEAT_WINNERS_DISABLE_MOVES: "1" })).toBeNull();
  });
});

describe("movesStep", () => {
  const cfg = { token: "TEST", chatId: "@test", siteUrl: "https://x.test" };
  const body = (trades: [string, string, number][]) => ({ data: { data: trades.map(([from, to, at]) => ({ attributes: { block_timestamp: new Date(at).toISOString(), from_token_address: from, to_token_address: to } })), meta: {} } });
  const fakeCg = (byWallet: Record<string, [string, string, number][]>) => ({
    walletTrades: vi.fn(async (w: string) => body(byWallet[w] ?? [])),
    tokenInfo: vi.fn(async () => ({ data: { data: { attributes: { symbol: "BONK" } } } })),
  }) as any;
  const state = () => new MovesState(join(mkdtempSync(join(tmpdir(), "moves-")), "s.json"));

  it("posts once per window, then waits for the next interval", async () => {
    const st = state();
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 })) as any;
    const cg = fakeCg({ w1: [[SOL, T1, t0 - 30 * 60_000]] });
    const run = (now: number) => movesStep({ cg, cfg, state: st, everyMs: 2 * H, wallets: ["w1", "w2"], listDate: "2026-12-14", now, fetchImpl });
    expect(await run(t0)).toBe("posted");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).text).toContain("• BONK: 1 bought");
    expect(await run(t0 + H)).toBe("not_due");
    expect(st.lastEnd()).toBe(t0);
  });
  it("stays quiet when no listed wallet traded, but still moves the window on", async () => {
    const st = state();
    const fetchImpl = vi.fn() as any;
    expect(await movesStep({ cg: fakeCg({}), cfg, state: st, everyMs: 2 * H, wallets: ["w1"], listDate: "2026-12-14", now: t0, fetchImpl })).toBe("quiet");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(st.lastEnd()).toBe(t0);
  });
});
