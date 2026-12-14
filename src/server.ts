/**
 * Repeat Winners server: the website, a small JSON API, live token checks,
 * and the scheduled pipeline run. One process, so the product runs as a
 * single Railway service.
 *
 *   npm start
 *
 * Settings: PORT, COINGECKO_PRO_API_KEY, REPEAT_WINNERS_DATA_DIR (a persistent
 * volume in production). The pipeline runs on start when the stored result is
 * missing or due, is checked every hour, and re-runs once the data is 23 hours
 * old, so nothing shown is ever older than 24 hours.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { CoinGecko } from "../engine/src/coingecko.js";
import { DiskCache, MAX_CACHE_AGE_MS } from "../engine/src/cache.js";
import { HttpError } from "../engine/src/http.js";
import { settings, CallCounter } from "./settings.js";
import { isExpired, needsRun, readResults, resultsFile, runPipeline, type Results, type RunProgress } from "./pipeline.js";
import { examplesView, heldNowView, leaderboardView, methodView, walletView } from "./views.js";
import { tokenCheck, type TokenCheck } from "./tokenCheck.js";
import { chartableTokens, walletChart, type WalletChart } from "./chart.js";
import { FingerprintStore, LeaderboardArchive, MEMO_PREFIX, dailyFingerprint, keypairFromSecret, listDate, listFingerprint, solanaChain, type MemoChain } from "./fingerprint.js";
import { copyCheckFile, readCopyCheck, runCopyCheck, type CopyCheckResult } from "./copyRun.js";
import { readSincePublished, runSincePublished, sinceFile, type SincePublishedResult } from "./sincePublished.js";
import { resultSentence } from "./copyCheck.js";
import { PostedStore, alertOnce, telegramConfig } from "./telegram.js";
import { MovesState, movesConfig, movesStep } from "./moves.js";

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const PUBLIC_DIR = fileURLToPath(new URL("../web/", import.meta.url));
const CELEBRITY_FILE = fileURLToPath(new URL("../data/celebrity-coins.json", import.meta.url));
const TRACK_FILE = fileURLToPath(new URL("../data/track-record.json", import.meta.url));
/** The committed snapshot of the copy check, used until this server has run its own. */
const COPY_SNAPSHOT = fileURLToPath(new URL("../data/copy-check.json", import.meta.url));
const s = settings();
const trackRecord = existsSync(TRACK_FILE) ? JSON.parse(readFileSync(TRACK_FILE, "utf8")) : null;

let results: Results | null = readResults(s.dataDir);
let running = false;
let progress: RunProgress | null = null;
let lastError: string | null = null;

// Live client for token checks and holdings, with its own short-lived cache.
const LIVE_CACHE = join(s.dataDir, "live-cache");
const liveCounter = new CallCounter();
const live = s.apiKey ? new CoinGecko({ apiKey: s.apiKey, baseUrl: s.baseUrl, cache: new DiskCache(LIVE_CACHE), fetchImpl: liveCounter.wrap(), perMinute: 100 }) : null;

// Daily list fingerprint, recorded on Solana when a recording wallet is set.
const fpStore = FingerprintStore.inDataDir(s.dataDir);
const archive = LeaderboardArchive.inDataDir(s.dataDir, s.leaderboardArchiveDays);
let chain: MemoChain | null = null;
let recordingWallet: string | null = null;
if (s.recordingSecret) {
  try {
    const payer = keypairFromSecret(s.recordingSecret);
    recordingWallet = payer.publicKey.toBase58();
    chain = solanaChain({ rpcUrl: s.rpcUrl, cluster: s.cluster, payer });
  } catch {
    // The parse error could quote the secret, so it is not printed.
    console.error("RECORDING_WALLET_SECRET is set but is not a JSON array of 64 numbers; fingerprints will be computed but not recorded");
  }
}
// Optional Telegram alert for each newly recorded list (TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID).
const telegram = telegramConfig(process.env);
const postedStore = PostedStore.inDataDir(s.dataDir);
let fingerprinting = false;
async function fingerprintStep() {
  if (!results || fingerprinting) return;
  fingerprinting = true;
  try {
    const r = await dailyFingerprint({ store: fpStore, view: leaderboardView(results), generatedAt: results.generatedAt, chain, archive });
    if (r.action !== "already_recorded") console.log(`fingerprint ${r.record.date} ${r.record.sha256.slice(0, 16)}…: ${r.action}${r.record.signature ? ` ${r.record.explorerUrl}` : ""}${r.error ? ` (${r.error})` : ""}`);
    // Telegram: only when this process just recorded the list, so a restart never re-posts.
    if (r.action === "recorded" || r.action === "confirmed_pending") {
      const wallets = walletsOf(r.record.date);
      const prevDate = archive.dates().find((d) => d < r.record.date);
      if (wallets) {
        const out = await alertOnce({ date: r.record.date, wallets, previous: prevDate ? walletsOf(prevDate) : null, explorerUrl: r.record.explorerUrl }, telegram, postedStore);
        if (out !== "skipped") console.log(`telegram alert ${r.record.date}: ${out}`);
      }
    }
  } catch (e) {
    console.error("fingerprint step failed (will retry at the next check):", e instanceof Error ? e.message.slice(0, 200) : e);
  } finally {
    fingerprinting = false;
  }
}

// "If you'd copied them": run after each update, on that update's list (aggregates only are kept).
let copyCheck: CopyCheckResult | null = readCopyCheck(copyCheckFile(s.dataDir), COPY_SNAPSHOT);
let copyRunning = false;
const copyAttempts = new Map<string, number>();
async function copyStep() {
  if (!results || !s.apiKey || copyRunning || process.env.REPEAT_WINNERS_DISABLE_COPY_CHECK === "1") return;
  if (copyCheck && copyCheck.listGeneratedAt === results.generatedAt) return;
  // One attempt per list every six hours, so a failing source is not hammered.
  const last = copyAttempts.get(results.generatedAt);
  if (last && Date.now() - last < 6 * 3600_000) return;
  copyAttempts.set(results.generatedAt, Date.now());
  copyRunning = true;
  try {
    copyCheck = await runCopyCheck({ results, dataDir: s.dataDir, apiKey: s.apiKey, baseUrl: s.baseUrl, log: (m) => console.log(`[copy-check] ${m}`) });
  } catch (e) {
    console.error("copy check failed (will retry later):", e instanceof Error ? e.message.slice(0, 200) : e);
  } finally {
    copyRunning = false;
  }
}

// "Since we published it": forward-only test of the lists recorded on Solana, once a day.
let since: SincePublishedResult | null = readSincePublished(sinceFile(s.dataDir));
let sinceRunning = false;
let sinceTriedAt = 0;
function walletsOf(date: string): string[] | null {
  const text = archive.read(date);
  if (!text) return null;
  try { return ((JSON.parse(text).winners ?? []) as { address: string }[]).map((w) => w.address); } catch { return null; }
}
async function sinceStep() {
  if (!s.apiKey || sinceRunning || process.env.REPEAT_WINNERS_DISABLE_SINCE === "1") return;
  if (since && Date.now() - Date.parse(since.asOf) < 20 * 3600_000) return;
  if (Date.now() - sinceTriedAt < 6 * 3600_000) return;
  sinceTriedAt = Date.now();
  sinceRunning = true;
  try {
    since = await runSincePublished({ dataDir: s.dataDir, apiKey: s.apiKey, baseUrl: s.baseUrl, records: fpStore.list(), walletsOf, log: (m) => console.log(`[since-published] ${m}`) });
    console.log(`[since-published] ${since.headline.picks} picks, ${since.calls} requests`);
  } catch (e) {
    console.error("since-published check failed (will retry later):", e instanceof Error ? e.message.slice(0, 200) : e);
  } finally {
    sinceRunning = false;
  }
}

/** Delete cached live responses older than 24 hours (CoinGecko's storage limit). */
function sweepLiveCache() {
  if (!existsSync(LIVE_CACHE)) return;
  const now = Date.now();
  for (const d of readdirSync(LIVE_CACHE)) {
    const dir = join(LIVE_CACHE, d);
    for (const f of readdirSync(dir)) {
      const file = join(dir, f);
      if (now - statSync(file).mtimeMs > MAX_CACHE_AGE_MS) rmSync(file, { force: true });
    }
  }
}

/** Drop a result that has passed CoinGecko's 24-hour limit, from memory and disk. */
function discardExpired() {
  if (results && isExpired(results)) {
    console.log(`discarding result from ${results.dataAsOf}: older than 24 hours`);
    results = null;
    rmSync(resultsFile(s.dataDir), { force: true });
  }
}

async function scheduledRun() {
  discardExpired();
  try { sweepLiveCache(); } catch (e) { console.error("cache sweep failed:", e); }
  if (running) return;
  if (!needsRun(results)) { await fingerprintStep(); await copyStep(); await sinceStep(); return; }
  if (!s.apiKey) { lastError = "COINGECKO_PRO_API_KEY is not set"; console.error(lastError); return; }
  running = true;
  lastError = null;
  const started = Date.now();
  try {
    const r = await runPipeline({
      dataDir: s.dataDir, apiKey: s.apiKey, baseUrl: s.baseUrl, celebrityFile: CELEBRITY_FILE,
      onProgress: (p) => (progress = p),
      log: (m) => console.log(`[pipeline] ${m}`),
    });
    results = r;
    checks.clear();
    charts.clear();
    await fingerprintStep();
    void copyStep().then(() => sinceStep());
    console.log(`pipeline finished in ${Math.round((Date.now() - started) / 1000)}s this session: ${r.run.calls} CoinGecko calls, ${r.run.durationSec}s total; ${r.wallets.length} repeat winners`);
  } catch (err) {
    lastError = err instanceof Error ? err.message.slice(0, 200) : String(err);
    console.error("pipeline failed (will resume at the next check):", err);
  } finally {
    running = false;
    progress = null;
  }
}

// ---- Rate limits per visitor ----
const hits = new Map<string, number[]>();
function allowed(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (recent.length >= max) { hits.set(key, recent); return false; }
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 20_000) hits.clear();
  return true;
}
const clientIp = (req: IncomingMessage) => String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "?").split(",")[0]!.trim();

// Token checks are kept for five minutes so repeated views cost nothing.
const checks = new Map<string, { at: number; value: Promise<TokenCheck> }>();
function cachedCheck(mint: string): { fresh: boolean; value: Promise<TokenCheck> } {
  const hit = checks.get(mint);
  if (hit && Date.now() - hit.at < 5 * 60_000) return { fresh: false, value: hit.value };
  const value = tokenCheck(live!, results!, mint);
  checks.set(mint, { at: Date.now(), value });
  value.catch(() => checks.delete(mint));
  if (checks.size > 500) for (const [k, v] of checks) if (Date.now() - v.at > 5 * 60_000) checks.delete(k);
  return { fresh: true, value };
}

// Price charts for a wallet's calls, kept an hour (the OHLCV responses are cached on disk for an hour too).
const charts = new Map<string, { at: number; value: Promise<WalletChart | null> }>();

const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".json": "application/json", ".png": "image/png", ".ico": "image/x-icon" };

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "content-type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json", "x-content-type-options": "nosniff", ...headers });
  res.end(text);
}

function serveStatic(path: string, res: ServerResponse) {
  const clean = normalize(path).replace(/^(\.\.[/\\])+/, "");
  let file = join(PUBLIC_DIR, clean === "/" ? "index.html" : clean);
  if (!file.startsWith(PUBLIC_DIR) || !existsSync(file) || statSync(file).isDirectory()) file = join(PUBLIC_DIR, "index.html");
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": extname(file) === ".html" ? "no-cache" : "public, max-age=3600", "x-content-type-options": "nosniff" });
  res.end(readFileSync(file));
}

function status() {
  return {
    ready: !!results,
    running,
    progress,
    lastError: !s.apiKey ? "COINGECKO_PRO_API_KEY is not set: copy .env.example to .env, add your CoinGecko API key and restart." : lastError ? "The last update did not finish; it will resume at the next check." : null,
    dataAsOf: results?.dataAsOf ?? null,
    expiresAt: results?.expiresAt ?? null,
    generatedAt: results?.generatedAt ?? null,
    run: results ? { calls: results.run.calls, durationSec: results.run.durationSec, tokensScanned: results.run.tokensScanned } : null,
    liveCalls: liveCounter.calls,
    fingerprints: { cluster: s.cluster, recording: !!chain },
  };
}

function fingerprintsView() {
  const current = results ? { date: listDate(results.generatedAt), sha256: listFingerprint(leaderboardView(results)), listGeneratedAt: results.generatedAt } : null;
  return {
    memoPrefix: MEMO_PREFIX,
    cluster: s.cluster,
    recording: !!chain,
    recordingWallet,
    memoProgram: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
    current,
    archivedDates: archive.dates().slice(0, 400),
    records: fpStore.list().slice(0, 60).map((r) => ({
      listUrl: archive.has(r.date) ? `/api/leaderboard?date=${r.date}` : null,
      date: r.date, sha256: r.sha256, memo: r.memo, listGeneratedAt: r.listGeneratedAt, computedAt: r.computedAt,
      signature: r.signature, cluster: r.cluster, explorerUrl: r.explorerUrl, recordedAt: r.recordedAt,
      sending: !r.signature && !!r.pending, note: r.note,
    })),
  };
}

const CACHE = { "cache-control": "public, max-age=300" };
/** Read by the family's public Verify page in other origins. */
const CORS = { "access-control-allow-origin": "*" };
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function copyCheckView() {
  if (!copyCheck) return null;
  return { ...copyCheck, sentence: resultSentence(copyCheck.rows), current: !!results && copyCheck.listGeneratedAt === results.generatedAt, running: copyRunning };
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://local");
  const p = url.pathname;
  if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "GET only" });

  if (p.startsWith("/api/")) {
    const ip = clientIp(req);
    if (!allowed(ip, 120, 60_000)) return send(res, 429, { error: "Too many requests. Try again in a minute." });
    discardExpired();
    if (p === "/api/health") return send(res, 200, { ok: true, ...status() }, { "cache-control": "no-cache" });
    if (p === "/api/status") return send(res, 200, status(), { "cache-control": "no-cache" });
    if (p === "/api/fingerprints") return send(res, 200, fingerprintsView(), { "cache-control": "public, max-age=60", ...CORS });
    // The exact text hashed for a date's fingerprint: sha256(body) is that date's hash.
    if (p === "/api/leaderboard" && url.searchParams.has("date")) {
      const date = url.searchParams.get("date") ?? "";
      if (!DATE_RE.test(date)) return send(res, 400, { error: "Give a date as YYYY-MM-DD." }, CORS);
      const text = archive.read(date);
      if (text === null) return send(res, 404, { error: "No hashed list is kept for that date." }, CORS);
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=86400, immutable", "x-content-type-options": "nosniff", ...CORS });
      return res.end(text);
    }
    if (p === "/api/copy-check") {
      const v = copyCheckView();
      return v ? send(res, 200, v, { ...CACHE, ...CORS }) : send(res, 404, { error: copyRunning ? "The copy check is running; try again in a few minutes." : "The copy check has not run yet." });
    }
    if (p === "/api/since-published") return since ? send(res, 200, since, { ...CACHE, ...CORS }) : send(res, 404, { error: sinceRunning ? "The first check is running; try again in a few minutes." : "Not run yet: it runs once a day after the list is recorded on Solana." }, CORS);
    if (p === "/api/track-record") return trackRecord ? send(res, 200, trackRecord, CACHE) : send(res, 404, { error: "No track-record result yet." });
    // Not an error: the page shows a "first update running" state with progress.
    if (!results) return send(res, 200, { firstUpdateRunning: true, status: status() }, { "cache-control": "no-cache" });
    if (p === "/api/leaderboard") return send(res, 200, leaderboardView(results), CACHE);
    if (p === "/api/held-now") return send(res, 200, heldNowView(results), CACHE);
    if (p === "/api/method") return send(res, 200, methodView(results, trackRecord), CACHE);
    if (p === "/api/examples") return send(res, 200, { examples: examplesView(results), repeatWinners: results.wallets.length, dataAsOf: results.dataAsOf }, CACHE);
    if (p === "/api/wallet") {
      const address = url.searchParams.get("address") ?? "";
      if (!ADDRESS.test(address)) return send(res, 400, { error: "Give a Solana wallet address." });
      const v = walletView(results, address);
      if (!v) return send(res, 404, { error: "This wallet is not among the repeat winners in the latest update." });
      return send(res, 200, v, CACHE);
    }
    // Daily price chart of one of a wallet's calls: GET /api/chart?wallet=&mint=
    if (p === "/api/chart") {
      const wallet = url.searchParams.get("wallet") ?? "";
      const mint = url.searchParams.get("mint") ?? "";
      if (!ADDRESS.test(wallet) || !ADDRESS.test(mint)) return send(res, 400, { error: "Give a wallet and a token address." });
      const w = results.wallets.find((x) => x.address === wallet);
      const b = w ? chartableTokens(w.behaviour).find((x) => x.token === mint) : undefined;
      if (!b) return send(res, 404, { error: "No chart for this wallet and token." });
      if (!live) return send(res, 503, { error: "Live data is not configured on this server." });
      const key = `${wallet}:${mint}`;
      let hit = charts.get(key);
      if (!hit || Date.now() - hit.at > 3600_000) {
        if (!allowed(`chart:${ip}`, 60, 3600_000)) return send(res, 429, { error: "Too many charts this hour. Try again later." });
        hit = { at: Date.now(), value: walletChart(live, b, { firstPool: results.launches[mint]?.pool ?? null }) };
        charts.set(key, hit);
        hit.value.catch(() => charts.delete(key));
        if (charts.size > 2000) charts.clear();
      }
      const c = await hit.value;
      if (!c) return send(res, 404, { error: "No trade date to chart." });
      return send(res, 200, { ...c, symbol: results.universe.find((u) => u.mint === mint)?.symbol ?? null }, { "cache-control": "public, max-age=600" });
    }
    // Who's in: GET /api/token/<mint> (also ?mint=). Also meant for Sentinel to read.
    const tm = p.match(/^\/api\/token\/([^/]+)$/);
    if (tm || p === "/api/token") {
      const mint = tm ? decodeURIComponent(tm[1]!) : url.searchParams.get("mint") ?? "";
      if (!ADDRESS.test(mint)) return send(res, 400, { error: "Give a Solana token address." });
      if (!live) return send(res, 503, { error: "Live checks are not configured on this server." });
      const c = cachedCheck(mint);
      if (c.fresh && !allowed(`check:${ip}`, 30, 3600_000)) { checks.delete(mint); return send(res, 429, { error: "Too many token checks this hour. Try again later." }); }
      const v = await c.value;
      return send(res, 200, { ...v, trackRecord: trackRecord ? { verdict: trackRecord.verdict, sellDays: trackRecord.sellDays, buyDays: trackRecord.buyDays, allDays: trackRecord.allDays, sample: trackRecord.sample, asOf: trackRecord.asOf } : null }, { "cache-control": "public, max-age=120" });
    }
    // Phantom "check my holdings": one call for the wallet's balances.
    if (p === "/api/holdings") {
      const wallet = url.searchParams.get("wallet") ?? "";
      if (!ADDRESS.test(wallet)) return send(res, 400, { error: "Give a Solana wallet address." });
      if (!live) return send(res, 503, { error: "Live checks are not configured on this server." });
      if (!allowed(`hold:${ip}`, 10, 3600_000)) return send(res, 429, { error: "Too many requests this hour." });
      const bal = await live.walletBalances(wallet);
      const r: any = bal.data;
      const SKIP = new Set(["So11111111111111111111111111111111111111112", "11111111111111111111111111111111", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"]);
      const byAddr = results.wallets;
      const tokens = ((r?.data?.attributes?.balances ?? []) as any[])
        .map((x) => ({ mint: String(x.address ?? ""), symbol: x.symbol ?? null, valueUsd: Number(x.value_usd ?? 0) }))
        .filter((x) => ADDRESS.test(x.mint) && !SKIP.has(x.mint) && x.valueUsd >= 1)
        .sort((a, b) => b.valueUsd - a.valueUsd)
        .slice(0, 15)
        .map((x) => ({ ...x, repeatWinnersHolding: byAddr.filter((w) => w.holdings?.items.some((h) => h.mint === x.mint)).length }));
      return send(res, 200, { wallet, tokens, receipt: bal.receipt }, { "cache-control": "private, max-age=60" });
    }
    return send(res, 404, { error: "Not found" });
  }
  return serveStatic(p, res);
}

createServer((req, res) => {
  handle(req, res).catch((err) => {
    const status = (err as any)?.status === 404 || (err instanceof HttpError && err.status === 404) ? 404 : 502;
    console.error("request failed:", req.url, err instanceof HttpError ? `${err.status} ${err.url}` : err instanceof Error ? err.message : err);
    if (!res.headersSent) send(res, status, { error: status === 404 ? "CoinGecko has no on-chain data for that address." : "Data source error. Try again shortly." });
  });
}).listen(s.port, () => {
  console.log(`Repeat Winners listening on ${s.port}; data in ${s.dataDir}; result ${results ? "from " + results.dataAsOf : "missing"}; fingerprints on ${s.cluster}: ${recordingWallet ? "recorded by " + recordingWallet : "computed, not recorded (no RECORDING_WALLET_SECRET)"}`);
});

if (process.env.REPEAT_WINNERS_DISABLE_SCHEDULE !== "1") {
  void scheduledRun();
  setInterval(() => void scheduledRun(), 3600_000);
}

// Wallet moves: every MOVES_EVERY_HOURS (default 2), post what the wallets on the
// latest recorded list traded since the last check. Telegram only; nothing on Solana.
const moves = movesConfig(process.env);
const movesState = MovesState.inDataDir(s.dataDir);
let movesRunning = false;
async function movesTick() {
  if (!moves || !telegram || !live || movesRunning) return;
  const date = archive.dates().find((d) => fpStore.list().some((r) => r.date === d && r.recordedAt));
  const wallets = date ? walletsOf(date) : null;
  if (!date || !wallets) return;
  movesRunning = true;
  try {
    const out = await movesStep({ cg: live, cfg: telegram, state: movesState, everyMs: moves.everyMs, wallets, listDate: date, log: (m) => console.log(m) });
    if (out !== "not_due") console.log(`[moves] ${out}`);
  } catch (e) {
    console.error("wallet moves check failed (will retry later):", e instanceof Error ? e.message.slice(0, 200) : e);
  } finally {
    movesRunning = false;
  }
}
if (process.env.REPEAT_WINNERS_DISABLE_SCHEDULE !== "1" && moves && telegram) {
  setTimeout(() => void movesTick(), 60_000);
  setInterval(() => void movesTick(), 10 * 60_000);
}
