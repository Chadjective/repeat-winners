/** Settings from environment variables first, then a local .env file. */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseDotEnv } from "../engine/src/config.js";
import { CoinGecko } from "../engine/src/coingecko.js";
import { DiskCache, MAX_CACHE_AGE_MS, type CacheEntry } from "../engine/src/cache.js";
import type { FetchLike } from "../engine/src/http.js";

export function settings(cwd = process.cwd()) {
  const file = join(cwd, ".env");
  const env = { ...(existsSync(file) ? parseDotEnv(readFileSync(file, "utf8")) : {}), ...process.env };
  const cluster = env.SOLANA_CLUSTER || "mainnet-beta";
  const apiKey = env.COINGECKO_PRO_API_KEY || (env.CG_KEY_FROM_PROXY === "1" ? "injected-by-proxy" : "");
  return {
    apiKey,
    baseUrl: env.COINGECKO_BASE_URL || "https://pro-api.coingecko.com/api/v3",
    dataDir: resolve(cwd, env.REPEAT_WINNERS_DATA_DIR || "data"),
    port: Number(env.PORT ?? 3000),
    // Daily list fingerprint on Solana (as in AVOID Sentinel). With no secret, fingerprints are computed but not recorded.
    cluster,
    rpcUrl: env.SOLANA_RPC_URL || (cluster === "mainnet-beta" ? "https://api.mainnet-beta.solana.com" : `https://api.${cluster}.solana.com`),
    recordingSecret: env.RECORDING_WALLET_SECRET || null,
    // Days to keep each day's hashed leaderboard (served at /api/leaderboard?date=); unset keeps them all.
    leaderboardArchiveDays: env.LEADERBOARD_ARCHIVE_DAYS && Number(env.LEADERBOARD_ARCHIVE_DAYS) > 0 ? Number(env.LEADERBOARD_ARCHIVE_DAYS) : null,
  };
}

/**
 * A cache that belongs to one pipeline run. Everything saved during the run
 * stays usable until the run ends (so a crash resumes without repeating calls),
 * but never past CoinGecko's 24-hour limit. Each run starts with an empty one.
 */
export class RunCache extends DiskCache {
  override get(key: string, _maxAgeMs: number): CacheEntry | undefined {
    return super.get(key, MAX_CACHE_AGE_MS);
  }
}

/** Counts every HTTP request actually sent (cache hits are not requests). */
export class CallCounter {
  calls = 0;
  readonly byEndpoint: Record<string, number> = {};
  /** Called after each request is counted (the pipeline saves its state here). */
  onCall?: () => void;
  wrap(inner: FetchLike = globalThis.fetch as unknown as FetchLike): FetchLike {
    return (url, init) => {
      this.calls++;
      const path = new URL(url).pathname.replace(/\/api\/v3/, "");
      const key = path
        .replace(/\/tokens\/[^/]+/, "/tokens/{token}")
        .replace(/\/wallets\/[^/]+/, "/wallets/{wallet}")
        .replace(/\/pools\/[^/]+\/ohlcv/, "/pools/{pool}/ohlcv")
        .replace(/^\/coins\/(?!markets|list)[^/]+\//, "/coins/{id}/");
      this.byEndpoint[key] = (this.byEndpoint[key] ?? 0) + 1;
      this.onCall?.();
      return inner(url, init);
    };
  }
}

export function makeClient(opts: { apiKey: string; baseUrl: string; cacheDir: string; counter: CallCounter; perMinute?: number }): CoinGecko {
  return new CoinGecko({
    apiKey: opts.apiKey,
    baseUrl: opts.baseUrl,
    cache: new RunCache(opts.cacheDir),
    fetchImpl: opts.counter.wrap(),
    perMinute: opts.perMinute ?? 300,
  });
}
