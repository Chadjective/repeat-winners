/**
 * Writes data/hand-check.md: the top 50 candidates (wallets that won on 3+
 * tokens, before the infrastructure filter) and the top 50 repeat winners
 * (after it), one line each: kept or set aside, and why.
 *
 *   npx tsx scripts/hand-check.ts
 *
 * The rule outcome is computed; the "review" notes below were added by hand
 * after looking at each wallet's top-trader lines, record and holdings.
 * The file states which threshold each wallet crossed, not CoinGecko's figures,
 * so it does not keep market data past its 24-hour limit.
 */
import { writeFileSync } from "node:fs";
import { readResults } from "../src/pipeline.js";
import { INFRA } from "../src/behaviour.js";
import { settings } from "../src/settings.js";

const r = readResults(settings().dataDir);
if (!r) throw new Error("Run the pipeline first.");

/** Hand review notes, by address (or its first characters). */
const REVIEW: Record<string, string> = {
  "25mYnjJ2MXHZH6NvTTdA63JvjgRVcuiaj6MRiEQNs1Dq": "Few trades per token and no two-way pattern, so not infrastructure. Every winning token arrived at zero cost and was then sold; the zero-cost rule marks it.",
  "BKU6jJbUqVhUfEEvPenwGSwCPKNCwjVZPg2Vs5tW6aGr": "Modest trade counts, one-directional (mostly sells after receiving tokens). Not infrastructure; zero-cost rule marks it.",
  "Bdrs3hKcEe4PpM91risoYm5YKceQ7tsaovs4otog6HBz": "Many trades, but almost all sells after receiving tokens at zero cost; no token with sustained two-way trading, so under every infrastructure threshold. Kept, marked by the zero-cost rule.",
  "Bjehj5Xyg1": "Sells almost only: thousands of sells and next to no buys on its winning tokens, after receiving them at zero cost. No two-way trading, so not a pool, router or market maker; the pattern fits a wallet that receives tokens and sells them in many pieces. Kept, marked by the zero-cost rule.",
  "gh7gW8FtC8": "Sells almost only: thousands of sells and next to no buys on its winning tokens, after receiving them at zero cost. No two-way trading, so not a pool, router or market maker; the pattern fits a wallet that receives tokens and sells them in many pieces. Kept, marked by the zero-cost rule.",
  "6Yj5b8Uwxj": "Sells almost only: thousands of sells and next to no buys on its winning tokens, after receiving them at zero cost. No two-way trading, so not a pool, router or market maker; the pattern fits a wallet that receives tokens and sells them in many pieces. Kept, marked by the zero-cost rule.",
  "G5ssckNR85": "Sells almost only: thousands of sells and next to no buys on its winning tokens, after receiving them at zero cost. No two-way trading, so not a pool, router or market maker; the pattern fits a wallet that receives tokens and sells them in many pieces. Kept, marked by the zero-cost rule.",
  "3XtpeFJQfrcuJXeL29BSvtqxMuPDsDk9hm65CT2hg1Gz": "Close to the 1,000-token line but under it; nearly all closed tokens in profit and wins arrived at zero cost. Kept, marked by the zero-cost rule.",
  "G3K9kWBDUmtnxypFZSzZDdMS9d8GWnZUrbsvobSJkwVG": "Close to the 1,000-token line but under it; more losing tokens than winning ones, which looks like an active trader rather than a router.",
  "HyNiuntjo51d5paTG7rX5XLLAAi68GQMN1STwSmvna4F": "Many tokens traded, roughly half won and half lost; trader-like, not infrastructure.",
  "GZJhTLSHcmpEDzG5waLgpRTV4oRnywT2G5wQxqxujMo1": "Borderline: two-way trading on just over half of its listed tokens. Set aside by rule C; could be a very active person.",
  "FZU5bqYanp": "No two-way pattern per token, but more than 10,000 buys and sells on its winning tokens: machine pace.",
  "CxLqd89BRr": "More than 10,000 buys and sells on its winning tokens: machine pace.",
  "8psNvWTrdN": "More than 10,000 buys and sells on its winning tokens: machine pace.",
  "PNLCQcVCD2": "More than 10,000 buys and sells on its winning tokens: machine pace.",
};

const RULE = {
  coingecko_label: "rule B: CoinGecko labels it a pool, exchange, router, program or similar",
  two_way_trading: `rule C: continuous two-way trading (${INFRA.twoWayMinEach}+ buys and ${INFRA.twoWayMinEach}+ sells on more than half its listed tokens, or more than ${INFRA.maxWinTrades.toLocaleString("en-US")} buys and sells on its winning tokens)`,
  tokens_traded: `rule A: more than ${INFRA.maxTokensTraded.toLocaleString("en-US")} different tokens traded`,
} as const;

type Line = { address: string; winCount: number; profit: number; kept: boolean; why: string };
const kept: Line[] = r.wallets.map((w) => ({ address: w.address, winCount: w.winCount, profit: w.winsRealizedUsd, kept: true, why: "under every infrastructure threshold (A, B and C)" }));
const setAside: Line[] = r.infrastructure.map((i) => ({ address: i.address, winCount: i.winCount, profit: i.winsRealizedUsd, kept: false, why: i.verdicts.map((v) => RULE[v.rule]).join("; ") }));
const candidates = [...kept, ...setAside].sort((a, b) => b.winCount - a.winCount || b.profit - a.profit).slice(0, 50);

const review = (a: string) => Object.entries(REVIEW).find(([k]) => a.startsWith(k))?.[1];
const line = (l: Line, i: number) => `${i + 1}. \`${l.address}\` — **${l.kept ? "kept" : "set aside as infrastructure"}**: ${l.why}.${review(l.address) ? ` Review: ${review(l.address)}` : ""}`;

const md = `# Hand check: infrastructure filter

Checked against the update of ${r.dataAsOf.slice(0, 10)}. Rules (method page has the detail):

- ${RULE.tokens_traded}
- ${RULE.coingecko_label}
- ${RULE.two_way_trading}

## Top 50 candidates before the filter

Wallets that won on ${r.params.minWinningTokens}+ tokens, ranked by number of winning tokens, then profit on them. ${candidates.filter((c) => !c.kept).length} of these 50 were set aside.

${candidates.map(line).join("\n")}

## Top 50 repeat winners after the filter

The target is no infrastructure here. Each was looked at by hand (top-trader lines, full record, holdings). Result: none of these looks like a pool, exchange, router, program or market maker; the borderline cases are noted.

${kept.slice(0, 50).map(line).join("\n")}
`;
writeFileSync("data/hand-check.md", md);
console.log(`wrote data/hand-check.md: ${candidates.filter((c) => !c.kept).length} of the top 50 candidates set aside; ${Math.min(50, kept.length)} repeat winners listed`);
