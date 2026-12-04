/**
 * The daily list fingerprint and its Solana record.
 *
 * Once per day, after the data run, the leaderboard exactly as `/api/leaderboard`
 * serves it is written as canonical JSON (object keys sorted, no spaces) and
 * hashed with SHA-256. The hash is recorded on Solana with the SPL Memo program as
 *
 *   repeat-winners:v1:<YYYY-MM-DD>:<sha256>
 *
 * so anyone holding that day's list can recompute the hash and find the
 * transaction, which shows the list existed, unchanged, at that block's time.
 *
 * At most one record per date, across restarts: before a transaction is sent,
 * its signature (known once it is signed) is saved to disk. After a restart, a
 * saved signature is looked up on chain; a new transaction is sent only when the
 * old one can no longer land (its blockhash has expired) and is not on chain.
 *
 * With RECORDING_WALLET_SECRET unset, fingerprints are computed and shown but
 * nothing is sent. Recording code follows AVOID Sentinel's record.ts.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";

export const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
export const MEMO_PREFIX = "repeat-winners:v1";

/**
 * Canonical JSON: object keys sorted, no whitespace, and only what JSON itself
 * keeps (undefined fields dropped, like JSON.stringify). The same function in
 * the browser gives the same text from the parsed API response.
 */
export function canonicalJson(v: unknown): string {
  return stringify(JSON.parse(JSON.stringify(v ?? null)));
}
function stringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stringify).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stringify(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function listFingerprint(view: unknown): string {
  return sha256Hex(canonicalJson(view));
}

/** The list's date: the UTC day its update finished. */
export function listDate(generatedAt: string): string {
  return new Date(generatedAt).toISOString().slice(0, 10);
}

export function memoText(date: string, hash: string): string {
  return `${MEMO_PREFIX}:${date}:${hash}`;
}

export function parseMemo(text: string): { date: string; hash: string } | null {
  const m = text.match(/repeat-winners:v1:(\d{4}-\d{2}-\d{2}):([0-9a-f]{64})/);
  return m ? { date: m[1]!, hash: m[2]! } : null;
}

/** Secret as a JSON array of 64 numbers (the Solana CLI keypair format). */
export function keypairFromSecret(secret: string): Keypair {
  const bytes = JSON.parse(secret);
  if (!Array.isArray(bytes) || bytes.length !== 64) throw new Error("RECORDING_WALLET_SECRET must be a JSON array of 64 numbers");
  return Keypair.fromSecretKey(Uint8Array.from(bytes));
}

export function explorerUrl(signature: string, cluster: string): string {
  return `https://explorer.solana.com/tx/${signature}${cluster === "mainnet-beta" ? "" : `?cluster=${cluster}`}`;
}

// ---------------- the store ----------------

export interface FingerprintRecord {
  date: string;
  sha256: string;
  memo: string;
  /** When the list was built (its update finished) and when it was hashed. */
  listGeneratedAt: string;
  computedAt: string;
  /** Null until a transaction is confirmed. */
  signature: string | null;
  cluster: string | null;
  explorerUrl: string | null;
  recordedAt: string | null;
  /** A sent transaction not yet confirmed; checked on chain before anything else is sent. */
  pending: { signature: string; lastValidBlockHeight: number; sentAt: string } | null;
  note: string | null;
}

export class FingerprintStore {
  constructor(readonly file: string) {}
  static inDataDir(dataDir: string) {
    return new FingerprintStore(join(dataDir, "fingerprints.json"));
  }
  list(): FingerprintRecord[] {
    if (!existsSync(this.file)) return [];
    try {
      const v = JSON.parse(readFileSync(this.file, "utf8"));
      return Array.isArray(v?.records) ? v.records : [];
    } catch {
      return [];
    }
  }
  get(date: string): FingerprintRecord | undefined {
    return this.list().find((r) => r.date === date);
  }
  put(rec: FingerprintRecord) {
    const all = this.list().filter((r) => r.date !== rec.date);
    all.push(rec);
    all.sort((a, b) => (a.date < b.date ? 1 : -1));
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = this.file + ".tmp";
    writeFileSync(tmp, JSON.stringify({ version: 1, records: all }, null, 1));
    renameSync(tmp, this.file);
  }
}

// ---------------- the hashed lists ----------------

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Each day's fingerprinted leaderboard, kept as the exact text that was hashed
 * (canonical JSON, UTF-8), so anyone can fetch it later and recompute the SHA-256:
 * sha256(file bytes) equals the fingerprint of that date.
 */
export class LeaderboardArchive {
  constructor(readonly dir: string, readonly maxDays: number | null = null) {}
  static inDataDir(dataDir: string, maxDays: number | null = null) {
    return new LeaderboardArchive(join(dataDir, "leaderboards"), maxDays);
  }
  private file(date: string) {
    if (!DATE.test(date)) throw new Error("bad date");
    return join(this.dir, `${date}.json`);
  }
  has(date: string): boolean {
    return DATE.test(date) && existsSync(this.file(date));
  }
  /** The exact text hashed for `date`, or null. */
  read(date: string): string | null {
    if (!this.has(date)) return null;
    return readFileSync(this.file(date), "utf8");
  }
  write(date: string, text: string): void {
    mkdirSync(this.dir, { recursive: true });
    const f = this.file(date);
    writeFileSync(f + ".tmp", text, "utf8");
    renameSync(f + ".tmp", f);
  }
  dates(): string[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir).map((f) => f.replace(/\.json$/, "")).filter((d) => DATE.test(d)).sort().reverse();
  }
  /** With a retention limit set, delete lists older than `maxDays` days. */
  prune(now: Date = new Date()): void {
    if (this.maxDays === null) return;
    const cutoff = new Date(now.getTime() - this.maxDays * 86_400_000).toISOString().slice(0, 10);
    for (const d of this.dates()) if (d < cutoff) rmSync(this.file(d), { force: true });
  }
}

// ---------------- the chain ----------------

/** What the recorder needs from Solana; tests pass a fake. */
export interface MemoChain {
  cluster: string;
  /** Sign a memo transaction. The signature is known before anything is sent. */
  prepare(memo: string): Promise<{ signature: string; lastValidBlockHeight: number; send: () => Promise<void> }>;
  /** "confirmed" when on chain, "expired" when it can no longer land, else "unknown". */
  status(signature: string, lastValidBlockHeight: number): Promise<"confirmed" | "expired" | "unknown">;
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let out = "";
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; out = "1" + out; }
  return out;
}

export function solanaChain(opts: { rpcUrl: string; cluster: string; payer: Keypair }): MemoChain {
  const connection = new Connection(opts.rpcUrl, "confirmed");
  return {
    cluster: opts.cluster,
    async prepare(memo) {
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
      const ix = new TransactionInstruction({ programId: MEMO_PROGRAM_ID, keys: [{ pubkey: opts.payer.publicKey, isSigner: true, isWritable: false }], data: Buffer.from(memo, "utf8") });
      const tx = new Transaction({ feePayer: opts.payer.publicKey, blockhash, lastValidBlockHeight }).add(ix);
      tx.sign(opts.payer);
      const signature = base58(tx.signature!);
      const raw = tx.serialize();
      return {
        signature,
        lastValidBlockHeight,
        send: async () => {
          await connection.sendRawTransaction(raw, { skipPreflight: false, preflightCommitment: "confirmed" });
          await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
        },
      };
    },
    async status(signature, lastValidBlockHeight) {
      const s = (await connection.getSignatureStatuses([signature], { searchTransactionHistory: true })).value[0];
      if (s && !s.err && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return "confirmed";
      const height = await connection.getBlockHeight("confirmed");
      return !s && height > lastValidBlockHeight ? "expired" : "unknown";
    },
  };
}

// ---------------- the daily step ----------------

export interface DailyResult {
  record: FingerprintRecord;
  /** What happened this call: computed only, already recorded, sent, confirmed an earlier send, or waiting. */
  action: "computed" | "already_recorded" | "recorded" | "confirmed_pending" | "waiting" | "failed";
  error?: string;
}

/**
 * The once-per-day step. Computes the fingerprint for the list's date if there is
 * none yet (the first list of a date is the one fingerprinted), and records it on
 * Solana when a chain is given and that date has no transaction yet.
 */
export async function dailyFingerprint(args: {
  store: FingerprintStore;
  view: unknown;
  generatedAt: string;
  chain: MemoChain | null;
  /** Where the exact hashed text is kept (served by /api/leaderboard?date=). */
  archive?: LeaderboardArchive;
  now?: () => Date;
}): Promise<DailyResult> {
  const now = args.now ?? (() => new Date());
  const date = listDate(args.generatedAt);
  let rec = args.store.get(date);
  const text = canonicalJson(args.view);
  // Keep the hashed text: when the record is made, or later if this is still the list that was hashed.
  if (args.archive && !args.archive.has(date) && (!rec || rec.sha256 === sha256Hex(text))) {
    args.archive.write(date, text);
    args.archive.prune(now());
  }
  if (!rec) {
    const hash = sha256Hex(text);
    rec = {
      date, sha256: hash, memo: memoText(date, hash), listGeneratedAt: args.generatedAt, computedAt: now().toISOString(),
      signature: null, cluster: null, explorerUrl: null, recordedAt: null, pending: null,
      note: args.chain ? null : "No recording wallet is set on this server.",
    };
    args.store.put(rec);
  }
  if (rec.signature) return { record: rec, action: "already_recorded" };
  const chain = args.chain;
  if (!chain) return { record: rec, action: "computed" };

  // An earlier send that may have landed: look it up before anything else.
  if (rec.pending) {
    const st = await chain.status(rec.pending.signature, rec.pending.lastValidBlockHeight);
    if (st === "confirmed") {
      rec = { ...rec, signature: rec.pending.signature, cluster: chain.cluster, explorerUrl: explorerUrl(rec.pending.signature, chain.cluster), recordedAt: now().toISOString(), pending: null, note: null };
      args.store.put(rec);
      return { record: rec, action: "confirmed_pending" };
    }
    if (st === "unknown") return { record: rec, action: "waiting" };
    // Expired and not on chain: it can never land, so a new send cannot make a second record.
  }

  const p = await chain.prepare(rec.memo);
  rec = { ...rec, pending: { signature: p.signature, lastValidBlockHeight: p.lastValidBlockHeight, sentAt: now().toISOString() }, note: null };
  args.store.put(rec);
  try {
    await p.send();
  } catch (e) {
    // Leave it pending: the next check looks it up on chain before trying again.
    return { record: rec, action: "failed", error: e instanceof Error ? e.message.slice(0, 200) : String(e) };
  }
  rec = { ...rec, signature: p.signature, cluster: chain.cluster, explorerUrl: explorerUrl(p.signature, chain.cluster), recordedAt: now().toISOString(), pending: null };
  args.store.put(rec);
  return { record: rec, action: "recorded" };
}
