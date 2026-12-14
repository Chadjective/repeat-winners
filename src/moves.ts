/**
 * "Wallet moves": every few hours (default 2), read the trades of the wallets on
 * the current list over the window since the last check, and post a short
 * summary to the Telegram channel. Nothing is recorded on Solana and the daily
 * list is untouched. Quiet windows post nothing. Facts only: what listed wallets
 * did, never what anyone should do.
 *
 * Off with REPEAT_WINNERS_DISABLE_MOVES=1; the interval is MOVES_EVERY_HOURS.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CoinGecko } from "../engine/src/coingecko.js";
import { parseTrades, type RawTrade } from "./sincePublished.js";
import { sendTelegram, shortAddress, type TelegramConfig } from "./telegram.js";

/** What a trade is paid in. A buy pays one of these for any other token; a sale is the reverse. */
export const BASE = new Set([
  "So11111111111111111111111111111111111111112", // SOL
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
]);

export const MOVES = { maxTokensShown: 5, maxPagesPerWallet: 2 } as const;

export function movesConfig(env: Record<string, string | undefined>): { everyMs: number } | null {
  if (env.REPEAT_WINNERS_DISABLE_MOVES === "1") return null;
  const h = Number(env.MOVES_EVERY_HOURS ?? 2);
  return { everyMs: (Number.isFinite(h) && h >= 1 ? h : 2) * 3600_000 };
}

export interface TokenMoves { token: string; buyers: string[]; sellers: string[] }

/** Per token, which wallets bought and which sold inside [fromMs, toMs). Anomalous trades are skipped. */
export function summarizeMoves(tradesBy: Map<string, RawTrade[]>, fromMs: number, toMs: number): TokenMoves[] {
  const by = new Map<string, { buyers: Set<string>; sellers: Set<string> }>();
  const get = (t: string) => by.get(t) ?? by.set(t, { buyers: new Set(), sellers: new Set() }).get(t)!;
  for (const [wallet, trades] of tradesBy) {
    for (const t of trades) {
      const at = Date.parse(t.at);
      if (t.anomalous || !(at >= fromMs && at < toMs)) continue;
      const fromBase = BASE.has(t.from), toBase = BASE.has(t.to);
      if (fromBase && !toBase) get(t.to).buyers.add(wallet);
      else if (!fromBase && toBase) get(t.from).sellers.add(wallet);
    }
  }
  return [...by.entries()]
    .map(([token, v]) => ({ token, buyers: [...v.buyers], sellers: [...v.sellers] }))
    .sort((a, b) => b.buyers.length + b.sellers.length - (a.buyers.length + a.sellers.length) || b.buyers.length - a.buyers.length || a.token.localeCompare(b.token));
}

const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);

/** The post, or null when nothing happened (quiet windows post nothing). */
export function movesMessage(a: {
  moves: TokenMoves[]; fromMs: number; toMs: number; listDate: string; walletsRead: number;
  symbols: Map<string, string>; siteUrl: string;
}): string | null {
  if (!a.moves.length) return null;
  const active = new Set(a.moves.flatMap((m) => [...m.buyers, ...m.sellers])).size;
  const lines = [
    `Repeat Winners: wallet moves, ${hhmm(a.fromMs)} to ${hhmm(a.toMs)} UTC`,
    `${active} of the ${a.walletsRead} wallets on the ${a.listDate} list traded:`,
    "",
  ];
  for (const m of a.moves.slice(0, MOVES.maxTokensShown)) {
    const name = a.symbols.get(m.token) ?? shortAddress(m.token);
    const parts = [m.buyers.length ? `${m.buyers.length} bought` : "", m.sellers.length ? `${m.sellers.length} sold` : ""].filter(Boolean).join(", ");
    lines.push(`• ${name}: ${parts}`, `  ${a.siteUrl}/#/?mint=${m.token}`);
  }
  if (a.moves.length > MOVES.maxTokensShown) lines.push(`…and ${a.moves.length - MOVES.maxTokensShown} more tokens.`);
  lines.push("", "What listed wallets did, not what to do. These trades have already happened; anyone copying them would be late.", `Leaderboard: ${a.siteUrl}/`, "", "Data provided by CoinGecko · Not financial advice.");
  return lines.join("\n");
}

/** Remembers where the last window ended, so a restart neither repeats nor skips a window. */
export class MovesState {
  constructor(readonly file: string) {}
  static inDataDir(dataDir: string) { return new MovesState(join(dataDir, "telegram-moves.json")); }
  lastEnd(): number | null {
    if (!existsSync(this.file)) return null;
    try { const v = Number(JSON.parse(readFileSync(this.file, "utf8"))?.lastEnd); return Number.isFinite(v) && v > 0 ? v : null; } catch { return null; }
  }
  setLastEnd(ms: number) {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file + ".tmp", JSON.stringify({ lastEnd: ms }));
    renameSync(this.file + ".tmp", this.file);
  }
}

/** The window to check now, or null when it isn't time yet. A long gap is capped to one interval. */
export function dueWindow(lastEnd: number | null, nowMs: number, everyMs: number): { fromMs: number; toMs: number } | null {
  if (lastEnd !== null && nowMs - lastEnd < everyMs) return null;
  const fromMs = lastEnd === null ? nowMs - everyMs : Math.max(lastEnd, nowMs - everyMs);
  return { fromMs, toMs: nowMs };
}

/**
 * Run one check if one is due. The window is marked done once read, even when
 * it was quiet; a failed Telegram post is not retried (the next window carries on).
 */
export async function movesStep(o: {
  cg: CoinGecko; cfg: TelegramConfig; state: MovesState; everyMs: number;
  wallets: string[]; listDate: string; now?: number; log?: (m: string) => void; fetchImpl?: typeof fetch;
}): Promise<"not_due" | "quiet" | "posted" | "failed" | "no_wallets"> {
  const log = o.log ?? (() => undefined);
  const nowMs = o.now ?? Date.now();
  const w = dueWindow(o.state.lastEnd(), nowMs, o.everyMs);
  if (!w) return "not_due";
  if (!o.wallets.length) return "no_wallets";
  const tradesBy = new Map<string, RawTrade[]>();
  let read = 0;
  for (const wallet of o.wallets) {
    const trades: RawTrade[] = [];
    let cursor: string | undefined, pages = 0, ok = true;
    do {
      try {
        const r = await o.cg.walletTrades(wallet, { from: String(Math.floor(w.fromMs / 1000)), to: String(Math.floor(w.toMs / 1000)), perPage: 300, cursor });
        trades.push(...parseTrades(r.data));
        cursor = (r.data as any)?.meta?.next_cursor ?? undefined;
      } catch { ok = false; cursor = undefined; }
      pages++;
    } while (cursor && pages < MOVES.maxPagesPerWallet);
    if (ok) { read++; tradesBy.set(wallet, trades); }
  }
  o.state.setLastEnd(w.toMs);
  const moves = summarizeMoves(tradesBy, w.fromMs, w.toMs);
  log(`[moves] ${read} of ${o.wallets.length} wallets read, ${moves.length} tokens moved`);
  if (!read) return "failed";
  const symbols = new Map<string, string>();
  for (const m of moves.slice(0, MOVES.maxTokensShown)) {
    try { const s = (await o.cg.tokenInfo(m.token)).data?.data?.attributes?.symbol; if (typeof s === "string" && s.trim()) symbols.set(m.token, s.trim().slice(0, 20)); } catch { /* fall back to the short address */ }
  }
  const text = movesMessage({ moves, fromMs: w.fromMs, toMs: w.toMs, listDate: o.listDate, walletsRead: read, symbols, siteUrl: o.cfg.siteUrl });
  if (!text) return "quiet";
  return (await sendTelegram(text, o.cfg, o.fetchImpl)) ? "posted" : "failed";
}
