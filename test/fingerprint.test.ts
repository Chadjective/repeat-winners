import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FingerprintStore, LeaderboardArchive, base58, canonicalJson, dailyFingerprint, explorerUrl, listDate, listFingerprint, memoText, parseMemo, sha256Hex, type MemoChain,
} from "../src/fingerprint.js";

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "rw-fp-"));
  dirs.push(d);
  return d;
};
const store = () => FingerprintStore.inDataDir(tmp());
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A fake chain that counts sends; `land` decides whether a send reaches the chain. */
function fakeChain(opts: { land?: boolean; throwOnSend?: boolean; height?: number } = {}) {
  let n = 0;
  const onChain = new Set<string>();
  const c: { sends: number; height: number; onChain: Set<string>; chain: MemoChain } = {
    sends: 0,
    height: opts.height ?? 100,
    onChain,
    chain: {
      cluster: "mainnet-beta",
      async prepare(memo: string) {
        const signature = `sig${++n}-${memo.length}`;
        return {
          signature,
          lastValidBlockHeight: 150,
          send: async () => {
            c.sends++;
            if (opts.land !== false) onChain.add(signature);
            if (opts.throwOnSend) throw new Error("confirmation timed out");
          },
        };
      },
      async status(signature: string, lastValid: number) {
        if (onChain.has(signature)) return "confirmed" as const;
        return c.height > lastValid ? ("expired" as const) : ("unknown" as const);
      },
    },
  };
  return c;
}

const view = { winners: [{ rank: 1, address: "A", flags: [] }], counts: { tokens: 160 } };
const at = "2026-12-03T22:16:02.204Z";

describe("list fingerprint", () => {
  it("is the same whatever the key order", () => {
    const a = { b: 1, a: { d: [1, { z: 1, y: 2 }], c: "x" } };
    const b = { a: { c: "x", d: [1, { y: 2, z: 1 }] }, b: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(canonicalJson(a)).toBe('{"a":{"c":"x","d":[1,{"y":2,"z":1}]},"b":1}');
    expect(listFingerprint(a)).toBe(listFingerprint(b));
  });
  it("matches what a reader computes from the served JSON (undefined fields dropped)", () => {
    const v = { x: undefined, y: null, n: 0.1 + 0.2, s: "é" };
    const served = JSON.parse(JSON.stringify(v));
    expect(listFingerprint(v)).toBe(listFingerprint(served));
    expect(canonicalJson(v)).toBe('{"n":0.30000000000000004,"s":"é","y":null}');
  });
  it("is SHA-256 of the canonical text", () => {
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(listFingerprint({ b: 2, a: 1 })).toBe(sha256Hex('{"a":1,"b":2}'));
  });
  it("changes when any figure changes", () => {
    expect(listFingerprint(view)).not.toBe(listFingerprint({ ...view, counts: { tokens: 161 } }));
  });
  it("writes and reads the memo", () => {
    const h = listFingerprint(view);
    const m = memoText("2026-12-03", h);
    expect(m).toBe(`repeat-winners:v1:2026-12-03:${h}`);
    expect(parseMemo(`Program log: Memo (len 101): "${m}"`)).toEqual({ date: "2026-12-03", hash: h });
    expect(parseMemo("repeat-winners:v1:2026-12-03:xyz")).toBeNull();
  });
  it("dates the list by the UTC day its update finished", () => {
    expect(listDate("2026-12-03T23:59:59Z")).toBe("2026-12-03");
    expect(listDate("2026-12-04T00:00:01Z")).toBe("2026-12-04");
  });
  it("encodes base58 and builds explorer links", () => {
    expect(base58(Uint8Array.from([0, 0, 1]))).toBe("112");
    expect(base58(new TextEncoder().encode("hello world"))).toBe("StV1DL6CwTryKyV");
    expect(explorerUrl("S", "mainnet-beta")).toBe("https://explorer.solana.com/tx/S");
    expect(explorerUrl("S", "devnet")).toBe("https://explorer.solana.com/tx/S?cluster=devnet");
  });
});

describe("once per day", () => {
  it("without a recording wallet: computed and stored, nothing sent", async () => {
    const s = store();
    const r = await dailyFingerprint({ store: s, view, generatedAt: at, chain: null });
    expect(r.action).toBe("computed");
    expect(r.record).toMatchObject({ date: "2026-12-03", sha256: listFingerprint(view), signature: null });
    expect(s.list()).toHaveLength(1);
  });

  it("records once, and never again for that date (also after a restart)", async () => {
    const s = store();
    const c = fakeChain();
    const first = await dailyFingerprint({ store: s, view, generatedAt: at, chain: c.chain });
    expect(first.action).toBe("recorded");
    expect(first.record.signature).toMatch(/^sig1/);
    expect(first.record.explorerUrl).toBe(`https://explorer.solana.com/tx/${first.record.signature}`);
    // Same day, a later list (another update): still the first record, nothing sent.
    const again = await dailyFingerprint({ store: s, view: { ...view, counts: { tokens: 1 } }, generatedAt: "2026-12-03T23:30:00Z", chain: c.chain });
    expect(again.action).toBe("already_recorded");
    expect(again.record.sha256).toBe(first.record.sha256);
    // A restart reads the same file.
    const restarted = await dailyFingerprint({ store: new FingerprintStore(s.file), view, generatedAt: at, chain: c.chain });
    expect(restarted.action).toBe("already_recorded");
    expect(c.sends).toBe(1);
    // The next day gets its own record.
    const next = await dailyFingerprint({ store: s, view, generatedAt: "2026-12-04T22:00:00Z", chain: c.chain });
    expect(next.action).toBe("recorded");
    expect(c.sends).toBe(2);
    expect(s.list().map((r) => r.date)).toEqual(["2026-12-04", "2026-12-03"]);
  });

  it("a send that failed but landed is confirmed, not sent again", async () => {
    const s = store();
    const c = fakeChain({ throwOnSend: true });
    const r = await dailyFingerprint({ store: s, view, generatedAt: at, chain: c.chain });
    expect(r.action).toBe("failed");
    expect(r.record.signature).toBeNull();
    expect(s.get("2026-12-03")!.pending).not.toBeNull();
    const later = await dailyFingerprint({ store: new FingerprintStore(s.file), view, generatedAt: at, chain: c.chain });
    expect(later.action).toBe("confirmed_pending");
    expect(later.record.signature).toBe(r.record.pending!.signature);
    expect(c.sends).toBe(1);
  });

  it("waits while an unconfirmed send could still land, and retries only once it has expired", async () => {
    const s = store();
    const c = fakeChain({ land: false, throwOnSend: true, height: 100 });
    await dailyFingerprint({ store: s, view, generatedAt: at, chain: c.chain });
    expect(c.sends).toBe(1);
    const wait = await dailyFingerprint({ store: s, view, generatedAt: at, chain: c.chain });
    expect(wait.action).toBe("waiting");
    expect(c.sends).toBe(1);
    c.height = 200; // past lastValidBlockHeight: the first transaction can never land
    const retry = await dailyFingerprint({ store: s, view, generatedAt: at, chain: c.chain });
    expect(retry.action).toBe("failed");
    expect(c.sends).toBe(2);
  });

  it("a fingerprint computed without a wallet is recorded once a wallet is set, with the same hash", async () => {
    const s = store();
    const computed = await dailyFingerprint({ store: s, view, generatedAt: at, chain: null });
    const c = fakeChain();
    const r = await dailyFingerprint({ store: s, view: { other: true }, generatedAt: at, chain: c.chain });
    expect(r.action).toBe("recorded");
    expect(r.record.sha256).toBe(computed.record.sha256);
    expect(r.record.note).toBeNull();
  });
});

describe("the hashed list is kept", () => {
  it("keeps the exact text hashed, whose SHA-256 is the fingerprint", async () => {
    const d = tmp();
    const s = FingerprintStore.inDataDir(d);
    const a = LeaderboardArchive.inDataDir(d);
    const r = await dailyFingerprint({ store: s, view, generatedAt: at, chain: null, archive: a });
    const text = a.read("2026-12-03")!;
    expect(text).toBe(canonicalJson(view));
    expect(sha256Hex(text)).toBe(r.record.sha256);
    // A later list the same day does not replace it.
    await dailyFingerprint({ store: s, view: { ...view, counts: { tokens: 1 } }, generatedAt: "2026-12-03T23:30:00Z", chain: null, archive: a });
    expect(a.read("2026-12-03")).toBe(text);
    expect(a.dates()).toEqual(["2026-12-03"]);
  });

  it("backfills a list fingerprinted before the archive existed, only when it is still the same list", async () => {
    const d = tmp();
    const s = FingerprintStore.inDataDir(d);
    await dailyFingerprint({ store: s, view, generatedAt: at, chain: null });
    const a = LeaderboardArchive.inDataDir(d);
    await dailyFingerprint({ store: s, view: { other: 1 }, generatedAt: at, chain: null, archive: a });
    expect(a.has("2026-12-03")).toBe(false);
    await dailyFingerprint({ store: s, view, generatedAt: at, chain: null, archive: a });
    expect(sha256Hex(a.read("2026-12-03")!)).toBe(s.get("2026-12-03")!.sha256);
  });

  it("refuses bad dates and prunes only with a retention limit", () => {
    const d = tmp();
    const keepAll = LeaderboardArchive.inDataDir(d);
    keepAll.write("2026-01-01", "{}");
    keepAll.write("2026-12-03", "{}");
    expect(keepAll.read("../x")).toBeNull();
    expect(keepAll.has("2026-1-1")).toBe(false);
    keepAll.prune(new Date("2026-12-04T00:00:00Z"));
    expect(keepAll.dates()).toEqual(["2026-12-03", "2026-01-01"]);
    LeaderboardArchive.inDataDir(d, 30).prune(new Date("2026-12-04T00:00:00Z"));
    expect(keepAll.dates()).toEqual(["2026-12-03"]);
  });
});
