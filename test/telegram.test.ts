import { describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostedStore, alertMessage, alertOnce, shortAddress, telegramConfig } from "../src/telegram.js";

const A = "AAAA1111111111111111111111111111111111zzzz";
const B = "BBBB2222222222222222222222222222222222yyyy";
const C = "CCCC3333333333333333333333333333333333xxxx";
const D = "DDDD4444444444444444444444444444444444wwww";
const E = "EEEE5555555555555555555555555555555555vvvv";
const SITE = "https://example.test";
const cfg = { token: "123:secret", chatId: "@channel", siteUrl: SITE };

describe("telegramConfig", () => {
  it("is off when either variable is missing", () => {
    expect(telegramConfig({})).toBeNull();
    expect(telegramConfig({ TELEGRAM_BOT_TOKEN: "x" })).toBeNull();
    expect(telegramConfig({ TELEGRAM_CHAT_ID: "@c" })).toBeNull();
    expect(telegramConfig({ TELEGRAM_BOT_TOKEN: " ", TELEGRAM_CHAT_ID: "@c" })).toBeNull();
  });
  it("is off when disabled, on when both are set", () => {
    expect(telegramConfig({ TELEGRAM_BOT_TOKEN: "x", TELEGRAM_CHAT_ID: "@c", REPEAT_WINNERS_DISABLE_TELEGRAM: "1" })).toBeNull();
    expect(telegramConfig({ TELEGRAM_BOT_TOKEN: "x", TELEGRAM_CHAT_ID: "@c" })?.siteUrl).toBe("https://repeat-winners-production.up.railway.app");
  });
});

describe("alertMessage", () => {
  it("counts wallets, added and dropped, and shortens new wallets", () => {
    const m = alertMessage({ date: "2026-12-14", wallets: [A, B, C, D, E], previous: [A, "ZZZZ9999999999999999999999999999999999uuuu"], explorerUrl: "https://explorer.solana.com/tx/sig" }, SITE);
    expect(m).toContain("2026-12-14");
    expect(m).toContain("5 wallets on the list.");
    expect(m).toContain("4 added, 1 dropped since the previous list.");
    expect(m).toContain("New: BBBB…yyyy, CCCC…xxxx, DDDD…wwww and 1 more");
    expect(m).not.toContain(B);
    expect(m).toContain(`Leaderboard: ${SITE}/`);
    expect(m).toContain("Recorded on Solana: https://explorer.solana.com/tx/sig");
    expect(m).toContain("Data provided by CoinGecko · Not financial advice.");
  });
  it("skips the comparison when there is no previous list", () => {
    const m = alertMessage({ date: "2026-12-14", wallets: [A], previous: null, explorerUrl: null }, SITE);
    expect(m).not.toContain("added");
    expect(m).not.toContain("Recorded on Solana");
  });
  it("shortens addresses to first4…last4", () => {
    expect(shortAddress(A)).toBe("AAAA…zzzz");
  });
});

describe("alertOnce", () => {
  const alert = { date: "2026-12-14", wallets: [A], previous: null, explorerUrl: null };
  const store = () => PostedStore.inDataDir(mkdtempSync(join(tmpdir(), "rw-tg-")));

  it("does nothing without config", async () => {
    const f = vi.fn();
    expect(await alertOnce(alert, null, store(), f as unknown as typeof fetch)).toBe("skipped");
    expect(f).not.toHaveBeenCalled();
  });
  it("posts once per list date, even across a new store instance", async () => {
    const st = store();
    const f = vi.fn(async () => new Response("{}", { status: 200 }));
    expect(await alertOnce(alert, cfg, st, f as unknown as typeof fetch)).toBe("posted");
    expect(await alertOnce(alert, cfg, new PostedStore(st.file), f as unknown as typeof fetch)).toBe("skipped");
    expect(f).toHaveBeenCalledTimes(1);
    const body = JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.chat_id).toBe("@channel");
  });
  it("swallows failures without logging the token, and retries later", async () => {
    const st = store();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const bad = vi.fn(async () => { throw new Error("https://api.telegram.org/bot123:secret/sendMessage"); });
    expect(await alertOnce(alert, cfg, st, bad as unknown as typeof fetch)).toBe("failed");
    expect(JSON.stringify(err.mock.calls)).not.toContain("secret");
    err.mockRestore();
    expect(st.has(alert.date)).toBe(false);
  });
});
