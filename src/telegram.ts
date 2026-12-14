/**
 * Optional Telegram alert: when TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are both
 * set, one short summary is posted each time a new daily list is recorded on
 * Solana. With either unset, or REPEAT_WINNERS_DISABLE_TELEGRAM=1, this does
 * nothing. The bot token is never logged: errors report the HTTP status only.
 * A failed post is logged and dropped, so it never breaks the daily run.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const DEFAULT_SITE_URL = "https://repeat-winners-production.up.railway.app";

export interface TelegramConfig { token: string; chatId: string; siteUrl: string }

export function telegramConfig(env: Record<string, string | undefined>): TelegramConfig | null {
  if (env.REPEAT_WINNERS_DISABLE_TELEGRAM === "1") return null;
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  const chatId = env.TELEGRAM_CHAT_ID?.trim();
  if (!token || !chatId) return null;
  return { token, chatId, siteUrl: (env.REPEAT_WINNERS_SITE_URL || DEFAULT_SITE_URL).replace(/\/$/, "") };
}

export const shortAddress = (a: string) => (a.length > 10 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a);

export interface ListAlert {
  date: string;
  wallets: string[];
  /** The previous recorded list's wallets, or null when there is none to compare with. */
  previous: string[] | null;
  explorerUrl: string | null;
}

/** The message text (plain text, no parse mode). */
export function alertMessage(a: ListAlert, siteUrl: string): string {
  const lines = [`Repeat Winners: new daily list, ${a.date}`, `${a.wallets.length} wallets on the list.`];
  if (a.previous) {
    const prev = new Set(a.previous);
    const now = new Set(a.wallets);
    const added = a.wallets.filter((w) => !prev.has(w));
    const dropped = a.previous.filter((w) => !now.has(w)).length;
    lines.push(`${added.length} added, ${dropped} dropped since the previous list.`);
    if (added.length) lines.push(`New: ${added.slice(0, 3).map(shortAddress).join(", ")}${added.length > 3 ? ` and ${added.length - 3} more` : ""}`);
  }
  lines.push("", `Leaderboard: ${siteUrl}/`);
  if (a.explorerUrl) lines.push(`Recorded on Solana: ${a.explorerUrl}`);
  lines.push("", "Data provided by CoinGecko · Not financial advice.");
  return lines.join("\n");
}

/** Remembers which list dates were already posted (a file in the data directory). */
export class PostedStore {
  constructor(readonly file: string) {}
  static inDataDir(dataDir: string) { return new PostedStore(join(dataDir, "telegram-posted.json")); }
  dates(): string[] {
    if (!existsSync(this.file)) return [];
    try { const v = JSON.parse(readFileSync(this.file, "utf8")); return Array.isArray(v?.dates) ? v.dates : []; } catch { return []; }
  }
  has(date: string) { return this.dates().includes(date); }
  add(date: string) {
    const all = [date, ...this.dates().filter((d) => d !== date)].slice(0, 60);
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file + ".tmp", JSON.stringify({ dates: all }));
    renameSync(this.file + ".tmp", this.file);
  }
}

export async function sendTelegram(text: string, cfg: TelegramConfig, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const r = await fetchImpl(`https://api.telegram.org/bot${cfg.token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: cfg.chatId, text, disable_web_page_preview: true }),
    });
    if (!r.ok) console.error(`telegram: post failed with HTTP ${r.status}`);
    return r.ok;
  } catch (err) {
    // The request URL holds the token, so never print the error object itself.
    console.error(`telegram: post failed (${(err as Error)?.name ?? "error"})`);
    return false;
  }
}

/**
 * Post the alert for a list once. Only call it when this process has just
 * recorded the list, so a restart never re-posts; the store guards the rest.
 */
export async function alertOnce(a: ListAlert, cfg: TelegramConfig | null, store: PostedStore, fetchImpl: typeof fetch = fetch): Promise<"posted" | "skipped" | "failed"> {
  if (!cfg || store.has(a.date)) return "skipped";
  const ok = await sendTelegram(alertMessage(a, cfg.siteUrl), cfg, fetchImpl);
  if (ok) store.add(a.date);
  return ok ? "posted" : "failed";
}
