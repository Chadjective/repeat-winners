/**
 * Run the "If you'd copied them" check once against the stored daily result:
 *   npx tsx scripts/copy-check.ts            (full sample)
 *   npx tsx scripts/copy-check.ts 5          (5 pairs: a quick check)
 * Writes <dataDir>/copy-check.json (aggregates only). The server runs the same job after each update.
 */
import { readResults } from "../src/pipeline.js";
import { runCopyCheck } from "../src/copyRun.js";
import { settings } from "../src/settings.js";

const s = settings();
const results = readResults(s.dataDir);
if (!results) { console.error(`No daily result in ${s.dataDir}; run the pipeline first.`); process.exit(1); }
const n = process.argv[2] ? Number(process.argv[2]) : undefined;
const r = await runCopyCheck({ results, dataDir: s.dataDir, apiKey: s.apiKey, baseUrl: s.baseUrl, samplePairs: n, log: (m) => console.log(m) });
console.log(JSON.stringify({ sentence: r.sentence, sample: r.sample, calls: r.calls, callsByEndpoint: r.callsByEndpoint, durationSec: r.durationSec }, null, 1));
for (const row of r.rows) console.log(row.key, row.counted, "of", row.copiedBuys, JSON.stringify(row.excluded), "copy", row.copy.medianReturn?.toFixed(3), row.copy.totalReturn?.toFixed(3), "cost", row.copyWithCost.medianReturn?.toFixed(3), "own", row.own.medianReturn?.toFixed(3), row.own.totalReturn?.toFixed(3), "sol", row.sol.medianReturn?.toFixed(3), "win", row.copy.shareMadeMoney?.toFixed(2), "open", row.stillOpen);
