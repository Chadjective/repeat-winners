/**
 * Repeat Winners server: the website, a small JSON API over the latest result,
 * and the scheduled pipeline run. One process, so the product runs as a single
 * Railway service.
 *
 *   npm start
 *
 * Settings: PORT, COINGECKO_PRO_API_KEY, REPEAT_WINNERS_DATA_DIR (a persistent
 * volume in production). The pipeline runs on start when the stored result is
 * missing or due, then is checked every hour and re-run once the data is 23
 * hours old, so nothing shown is ever older than 24 hours.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { settings } from "./settings.js";
import { isExpired, needsRun, readResults, resultsFile, runPipeline, type Results, type RunProgress } from "./pipeline.js";
import { leaderboardView, walletView, heldNowView, methodView } from "./views.js";

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const PUBLIC_DIR = fileURLToPath(new URL("../web/", import.meta.url));
const CELEBRITY_FILE = fileURLToPath(new URL("../data/celebrity-coins.json", import.meta.url));
const s = settings();

let results: Results | null = readResults(s.dataDir);
let running = false;
let progress: RunProgress | null = null;
let lastError: string | null = null;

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
  if (running || !needsRun(results)) return;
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
    console.log(`pipeline finished in ${Math.round((Date.now() - started) / 1000)}s this session: ${r.run.calls} CoinGecko calls, ${r.run.durationSec}s total; ${r.peopleCount} repeat winners`);
  } catch (err) {
    lastError = err instanceof Error ? err.message.slice(0, 200) : String(err);
    console.error("pipeline failed (will resume at the next check):", err);
  } finally {
    running = false;
    progress = null;
  }
}

// ---- Rate limit per visitor (all answers come from memory, so limits are generous) ----
const hits = new Map<string, number[]>();
function allowed(ip: string, perMinute: number): boolean {
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= perMinute) { hits.set(ip, recent); return false; }
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 10_000) hits.clear();
  return true;
}
const clientIp = (req: IncomingMessage) => String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "?").split(",")[0]!.trim();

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
    lastError: lastError ? "The last update did not finish; it will resume at the next check." : null,
    dataAsOf: results?.dataAsOf ?? null,
    expiresAt: results?.expiresAt ?? null,
    generatedAt: results?.generatedAt ?? null,
    run: results ? { calls: results.run.calls, durationSec: results.run.durationSec, tokensScanned: results.run.tokensScanned } : null,
  };
}

const CACHE = { "cache-control": "public, max-age=300" };

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://local");
  const p = url.pathname;
  if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "GET only" });

  if (p.startsWith("/api/")) {
    if (!allowed(clientIp(req), 120)) return send(res, 429, { error: "Too many requests. Try again in a minute." });
    discardExpired();
    if (p === "/api/health") return send(res, 200, { ok: true, ...status() }, { "cache-control": "no-cache" });
    if (p === "/api/status") return send(res, 200, status(), { "cache-control": "no-cache" });
    // Not an error: the page shows a "first update running" state with progress.
    if (!results) return send(res, 200, { firstUpdateRunning: true, status: status() }, { "cache-control": "no-cache" });
    if (p === "/api/leaderboard") return send(res, 200, leaderboardView(results), CACHE);
    if (p === "/api/held-now") return send(res, 200, heldNowView(results), CACHE);
    if (p === "/api/method") return send(res, 200, methodView(results), CACHE);
    if (p === "/api/wallet") {
      const address = url.searchParams.get("address") ?? "";
      if (!ADDRESS.test(address)) return send(res, 400, { error: "Give a Solana wallet address." });
      const v = walletView(results, address);
      if (!v) return send(res, 404, { error: "This wallet is not among the repeat winners in the latest update." });
      return send(res, 200, v, CACHE);
    }
    return send(res, 404, { error: "Not found" });
  }
  return serveStatic(p, res);
}

createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error("request failed:", req.url, err);
    if (!res.headersSent) send(res, 500, { error: "Something went wrong. Try again shortly." });
  });
}).listen(s.port, () => {
  console.log(`Repeat Winners listening on ${s.port}; data in ${s.dataDir}; result ${results ? "from " + results.dataAsOf : "missing"}`);
});

if (process.env.REPEAT_WINNERS_DISABLE_SCHEDULE !== "1") {
  void scheduledRun();
  setInterval(() => void scheduledRun(), 3600_000);
}
