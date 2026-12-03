/**
 * Run the pipeline once from the command line:
 *   npm run pipeline            (full run)
 *   npm run pipeline -- --small (20 tokens, 10 wallets: a quick check)
 */
import { fileURLToPath } from "node:url";
import { runPipeline } from "./pipeline.js";
import { settings } from "./settings.js";

const s = settings();
const small = process.argv.includes("--small");
const r = await runPipeline({
  dataDir: s.dataDir,
  apiKey: s.apiKey,
  baseUrl: s.baseUrl,
  celebrityFile: fileURLToPath(new URL("../data/celebrity-coins.json", import.meta.url)),
  limits: small ? { universe: 20, enrichTop: 10 } : undefined,
  onProgress: (() => {
    let last = "";
    return (p) => {
      const line = `${p.stage} ${p.done}/${p.total} (calls ${p.calls})`;
      if (p.done === p.total || p.done % 25 === 0) if (line !== last) { last = line; console.log("  " + line); }
    };
  })(),
});
console.log(`repeat winners ${r.wallets.length}; flagged ${JSON.stringify(r.flagCounts)}; calls ${r.run.calls}; ${r.run.durationSec}s`);
