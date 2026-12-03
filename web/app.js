// Repeat Winners web client. No framework, no build step.
const $ = (s, el = document) => el.querySelector(s);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SENTINEL = (m) => `https://avoid-sentinel-production.up.railway.app/#/?mint=${encodeURIComponent(m)}`;
const HINDSIGHT = (w) => `https://wallet-hindsight-production.up.railway.app/#/?wallet=${encodeURIComponent(w)}`;
const CG = `<p class="muted">Data provided by <a href="https://www.coingecko.com/en/api" rel="noopener">CoinGecko</a>.</p>`;

// ---------- formatting ----------
function usd(v, { sign = false } = {}) {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  const a = Math.abs(v);
  const s = v < 0 ? "−" : sign && v > 0 ? "+" : "";
  if (a >= 1e9) return s + "$" + (a / 1e9).toFixed(2) + "B";
  if (a >= 1e6) return s + "$" + (a / 1e6).toFixed(2) + "M";
  if (a >= 1e3) return s + "$" + (a / 1e3).toFixed(1) + "K";
  if (a >= 1) return s + "$" + a.toFixed(0);
  if (a === 0) return "$0";
  return s + "$" + a.toPrecision(2);
}
function price(v) {
  if (v === null || v === undefined) return "—";
  if (v === 0) return "$0";
  if (v >= 1) return "$" + v.toFixed(2);
  return "$" + v.toPrecision(3);
}
const int = (v) => (v === null || v === undefined ? "—" : Number(v).toLocaleString("en-US"));
// Never round a share below 100% up to 100%, or above 0% down to 0%.
const pctOf = (x) => {
  if (x === null || x === undefined) return "—";
  const v = x * 100;
  if (v > 99.5 && v < 100) return "99.9%";
  if (v > 0 && v < 0.5) return "0.1%";
  return Math.round(v) + "%";
};
const when = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "—");
const sym = (tokens, mint) => esc(tokens?.[mint]?.symbol || mint.slice(0, 4) + "…" + mint.slice(-4));

class FirstRun extends Error {
  constructor(status) { super("first update running"); this.status = status; }
}
async function api(path) {
  const r = await fetch(path);
  const body = await r.json().catch(() => ({}));
  if (body.firstUpdateRunning) throw new FirstRun(body.status);
  if (!r.ok) throw new Error(body.error || `Request failed (${r.status})`);
  return body;
}

// ---------- receipts: numbered in order of first use on a page ----------
function receiptBook(receipts, key) {
  const order = [];
  const ref = (...ids) => ids.flat().filter((id) => id && receipts[id]).map((id) => {
    let n = order.indexOf(id) + 1;
    if (!n) { order.push(id); n = order.length; }
    return `<sup><a href="#rc-${key}-${n}" data-receipt>[${n}]</a></sup>`;
  }).join("");
  const list = () => {
    if (!order.length) return "";
    let h = `<details class="receipts"><summary>${order.length} receipt${order.length === 1 ? "" : "s"}: the request behind each numbered figure</summary><ol>`;
    order.forEach((id, i) => {
      const r = receipts[id];
      h += `<li id="rc-${key}-${i + 1}">${esc(r.source)} · ${esc(r.endpoint)} · fetched ${esc(r.fetchedAt)}<br>${esc(r.url)}<br>sha256 ${esc(r.bodySha256)}</li>`;
    });
    return h + `</ol></details>`;
  };
  return { ref, list };
}
document.addEventListener("click", (e) => {
  const a = e.target.closest("a[data-receipt]");
  if (!a) return;
  e.preventDefault();
  const li = document.getElementById(a.getAttribute("href").slice(1));
  if (!li) return;
  li.closest("details").open = true;
  li.scrollIntoView({ behavior: "smooth", block: "center" });
  li.style.background = "var(--flag-bg)";
  setTimeout(() => (li.style.background = ""), 1600);
});

// ---------- first update running ----------
let pollTimer = null;
let pollDelay = 15000;
function firstRun(out, status) {
  const p = status?.progress;
  const share = p && p.total ? Math.round((p.done / p.total) * 100) : 0;
  out.innerHTML = `<div class="banner"><h3 style="margin:0">The first update is running</h3>
    <p>Repeat Winners is reading the top traders of the leading Solana meme tokens from CoinGecko, then each leading wallet's record and holdings. This takes several minutes. The page refreshes by itself.</p>
    ${p ? `<p class="muted">${esc(p.stage)}: ${p.done} of ${p.total} · started ${when(p.startedAt)}</p><div class="progress"><div style="width:${share}%"></div></div>` : `<p class="muted">${status?.lastError ? esc(status.lastError) : "Starting…"}</p>`}</div>`;
  clearTimeout(pollTimer);
  // Bounded back-off; stops polling while the tab is hidden.
  pollTimer = setTimeout(() => { if (!document.hidden) route(); else pollDelay = Math.min(pollDelay * 2, 120000); }, pollDelay);
  pollDelay = Math.min(pollDelay * 1.3, 60000);
}
function fail(out, err) {
  if (err instanceof FirstRun) return firstRun(out, err.status);
  out.innerHTML = `<p class="error">${esc(err.message)}</p>`;
}
const asOf = (d) => `<p class="muted">Data as of ${when(d.dataAsOf)}. Updated every day; nothing shown is older than 24 hours.</p>`;

// ---------- leaderboard ----------
let boardTab = "people";
function histogram(h, min) {
  const max = Math.max(...h.map((x) => x.wallets));
  const ln = (v) => Math.log10(v + 1) / Math.log10(max + 1);
  let bars = "", xs = "";
  for (const x of h) {
    bars += `<div class="bar${x.wins < min ? " dim" : ""}" style="height:${Math.max(2, ln(x.wallets) * 100)}%" title="${x.wallets.toLocaleString("en-US")} wallet${x.wallets === 1 ? "" : "s"} won on ${x.wins} token${x.wins === 1 ? "" : "s"}"></div>`;
    xs += `<span>${x.wins}</span>`;
  }
  const table = h.map((x) => `<tr><td>${x.wins}</td><td class="num">${int(x.wallets)}</td></tr>`).join("");
  return `<div class="card"><h3 style="margin:0">Winning once is common. Winning again is rare.</h3>
    <p class="muted" style="margin:4px 0 0">Wallets by number of different tokens they took more than the minimum profit on (log scale; faded bars are below the repeat-winner line). All wallets in the lists, high-activity accounts included. Hover a bar for its count.</p>
    <div class="bars" role="img" aria-label="Wallets by number of winning tokens">${bars}</div><div class="bar-x">${xs}</div>
    <p class="muted" style="margin:6px 0 0">Number of winning tokens</p>
    <details class="receipts"><summary>Table view</summary><div class="table-wrap"><table><thead><tr><th>Winning tokens</th><th>Wallets</th></tr></thead><tbody>${table}</tbody></table></div></details></div>`;
}

function boardItem(w) {
  const chips = w.topWins.map((t) => `<span class="chip">${esc(t.symbol ?? t.mint.slice(0, 4))} ${usd(t.realizedUsd, { sign: true })}</span>`).join("") + (w.winCount > w.topWins.length ? `<span class="muted" style="font-size:12px">+${w.winCount - w.topWins.length} more</span>` : "");
  const rec = w.record
    ? `Overall: ${w.record.partial ? "hit rate — (record too large to read in full)" : `profit on ${int(w.record.inProfit)} of ${int(w.record.inProfit + w.record.inLoss)} tokens closed (${pctOf(w.record.shareInProfit)})`} · ${int(w.record.totalTokens)} tokens traded · realized ${usd(w.record.realizedUsd, { sign: true })}`
    : w.highActivity ? esc("High-activity account: " + w.highActivity) : "Full record not read (only the top-ranked wallets are read each day).";
  const badges = (w.flags.length ? `<span class="badge">Possible insider</span>` : "") + (w.label || w.type || w.name ? `<span class="badge busy">${esc([w.name, w.label, w.type].filter(Boolean).join(" · "))}</span>` : "");
  return `<li><div class="rk">${w.rank}</div>
    <div class="who"><a href="#/wallet/${esc(w.address)}">${esc(w.address)}</a><div>${badges}</div><div class="chips">${chips}</div></div>
    <div class="big"><b>${w.winCount} tokens</b><span>${usd(w.winsRealizedUsd, { sign: true })} realized on them</span></div>
    <div class="sub">${rec}${w.flagStatements.map((t) => `<div class="flagbox" style="margin:8px 0 0;padding:8px 12px;color:var(--ink)"><span class="badge">Possible insider</span> ${esc(t)}</div>`).join("")}</div></li>`;
}

async function renderBoard() {
  const out = $("#board-out");
  try {
    const d = await api("/api/leaderboard");
    pollDelay = 15000;
    const list = boardTab === "people" ? d.people : d.highActivity;
    let h = `<div class="stats">
      <div class="stat"><b>${int(d.counts.tokens)}</b><span>meme tokens scanned</span></div>
      <div class="stat"><b>${int(d.counts.distinctWallets)}</b><span>wallets in their top-trader lists</span></div>
      <div class="stat"><b>${int(d.counts.people)}</b><span>repeat winners (${d.params.minWinningTokens}+ tokens)</span></div>
      <div class="stat"><b>${int(d.flagCounts.any)}</b><span>marked "possible insider" by rule</span></div></div>`;
    h += histogram(d.histogram, d.params.minWinningTokens);
    h += `<div class="tabs"><button data-tab="people" class="${boardTab === "people" ? "on" : ""}">Repeat winners (${d.people.length})</button><button data-tab="busy" class="${boardTab === "busy" ? "on" : ""}">High-activity accounts (${d.highActivity.length})</button></div>`;
    h += boardTab === "people"
      ? `<p class="muted">A win is more than $${int(d.params.minProfitUsd)} of realized profit on one token. Ranked by number of winning tokens, then profit on them. Open a wallet for its full record, losses and receipts.</p>`
      : `<p class="muted">Accounts that trade like machines (routers, market makers, bots): more than 10,000 buys and sells on their winning tokens, or more than 2,000 different tokens traded. Listed apart so the main list is about wallets that look like individual traders.</p>`;
    h += `<ol class="lb">${list.map(boardItem).join("")}</ol>`;
    h += asOf(d) + CG;
    out.innerHTML = h;
  } catch (err) { fail(out, err); }
}
$("#board-out").addEventListener("click", (e) => {
  const t = e.target.closest("button[data-tab]");
  if (!t) return;
  boardTab = t.dataset.tab;
  renderBoard();
});

// ---------- wallet ----------
async function renderWallet(address) {
  const out = $("#wallet-out");
  if (!ADDRESS.test(address)) { out.innerHTML = `<p class="error">That does not look like a Solana wallet address.</p>`; return; }
  out.innerHTML = `<p class="skeleton">Loading…</p>`;
  try {
    const d = await api(`/api/wallet?address=${encodeURIComponent(address)}`);
    const w = d.wallet, T = d.tokens, rec = w.record;
    const { ref, list } = receiptBook(d.receipts, w.address.slice(0, 6));
    const winIds = w.wins.map((x) => x.receiptId);
    let h = `<h1 class="addr-h">${esc(w.address)}</h1>`;
    h += `<div>${w.highActivity ? `<span class="badge busy">High-activity account</span>` : `<span class="badge busy">Repeat winner #${w.rank}</span>`}${w.flags.length ? `<span class="badge">Possible insider</span>` : ""}${w.label || w.type || w.name ? `<span class="badge busy">CoinGecko: ${esc([w.name, w.label, w.type].filter(Boolean).join(" · "))}</span>` : ""}</div>`;
    h += `<div class="linkrow"><a href="${esc(d.links.hindsight)}" rel="noopener">Wallet Hindsight: what if it had held?</a><a href="${esc(d.links.solscan)}" rel="noopener">Solscan</a></div>`;

    for (const f of w.flags) {
      h += `<div class="flagbox"><span class="badge">Possible insider</span><p><b>Flagged automatically by rule:</b> ${esc(f.ruleText)}.</p><p><b>Facts:</b></p><ul>${f.facts.map((x) => `<li>${esc(x.text)}${ref(x.receiptIds)}</li>`).join("")}</ul><p>${esc(d.disclaimer)}</p></div>`;
    }
    if (w.highActivity) h += `<div class="flagbox">Listed as a high-activity account: ${esc(w.highActivity)}. Accounts like this are usually routers, market makers or bots, so they are kept off the main list.</div>`;

    h += `<div class="stats">
      <div class="stat"><b>${w.winCount}</b><span>different meme tokens won on (table below)</span></div>
      <div class="stat"><b>${usd(w.winsRealizedUsd, { sign: true })}</b><span>realized profit on those wins (sum of the table below, each line with its receipt)</span></div>`;
    if (rec) {
      h += rec.partial
        ? `<div class="stat"><b>—</b><span>hit rate: this wallet has ${int(rec.totalTokens)} token lines, more than the ${int(rec.tokensRead)} read, and CoinGecko lists the most profitable first</span></div>`
        : `<div class="stat"><b>${pctOf(rec.shareInProfit)}${ref(rec.receiptIds)}</b><span>of tokens closed were in profit (${int(rec.inProfit)} of ${int(rec.inProfit + rec.inLoss)})</span></div>`;
      h += `
      <div class="stat"><b>${int(rec.totalTokens)}${ref(rec.receiptIds[0])}</b><span>tokens traded in all</span></div>
      <div class="stat"><b>${usd(rec.realizedUsd, { sign: true })}${ref(rec.receiptIds[0])}</b><span>realized on all tokens</span></div>
      <div class="stat"><b>${usd(rec.realizedLossesUsd)}${ref(rec.receiptIds)}</b><span>realized losses on losing tokens</span></div>`;
    }
    if (w.holdings) h += `<div class="stat"><b>${usd(w.holdings.items.reduce((s, x) => s + x.valueUsd, 0))}${ref(w.holdings.receiptIds)}</b><span>held now in tokens worth ${usd(d.params.minHoldingUsd)}+ (SOL and stablecoins left out)</span></div>`;
    h += `</div>`;

    if (rec) {
      const n = rec.inProfit + rec.inLoss;
      h += rec.partial
        ? `<p><b>Luck or skill?</b> Can't tell from the record: this wallet has ${int(rec.totalTokens)} token lines and only the ${int(rec.tokensRead)} most profitable were read${ref(rec.receiptIds)}, so its losses are not visible here. Wallet Hindsight and Solscan show more.</p>`
        : `<p><b>Luck or skill?</b> Across all ${int(rec.tokensRead)} tokens it traded (SOL and stablecoins left out), this wallet closed ${int(rec.inProfit)} in profit and ${int(rec.inLoss)} at a loss${n ? `, a ${pctOf(rec.shareInProfit)} hit rate` : ""}. Gains on winners: ${usd(rec.realizedGainsUsd, { sign: true })}; losses on losers: ${usd(rec.realizedLossesUsd)}${ref(rec.receiptIds)}.${rec.inLoss === 0 || rec.shareInProfit > 0.9 ? ` A very high hit rate often means tokens arrived from another wallet: CoinGecko counts those at zero cost, so the whole sale shows as profit.` : ""}</p>`;
    } else if (!w.highActivity) {
      h += `<p class="muted">Full record and holdings are read for the top ${d.params.enrichTop} repeat winners each day; this wallet ranks below that.</p>`;
    }

    const checks = new Map(w.earlyChecks.map((c) => [c.token, c]));
    const launchCell = (c) => {
      if (!c) return `<span class="muted">not checked</span>`;
      if (!c.launchAt) return `<span class="muted">no pool date</span>`;
      if (c.minutesAfterLaunch === null) return `no buy in first ${d.params.earlyMinutes} min${ref(c.receiptIds)}`;
      const m = c.minutesAfterLaunch;
      return `${m < 1 ? Math.round(m * 60) + " s" : Math.round(m) + " min"} after first pool${ref(c.receiptIds)}`;
    };
    h += `<h2>Winning tokens</h2><div class="table-wrap"><table><thead><tr><th>Token</th><th>Realized profit</th><th>Avg buy price</th><th>Buys / sells</th><th>First buy</th></tr></thead><tbody>`;
    for (const x of w.wins) {
      h += `<tr><td><a href="${esc(SENTINEL(x.token))}" rel="noopener" title="Sentinel brief">${sym(T, x.token)}</a></td><td class="num">${usd(x.realizedUsd, { sign: true })}${ref(x.receiptId)}</td><td class="num">${price(x.avgBuyUsd)}</td><td class="num">${int(x.buyCount)} / ${int(x.sellCount)}</td><td>${launchCell(checks.get(x.token))}</td></tr>`;
    }
    h += `</tbody></table></div><p class="muted">Token names open AVOID Sentinel's brief. "First buy" is checked for the ${d.params.earlyMaxTokensChecked} largest wins of the top ${d.params.enrichTop} wallets.</p>`;

    if (w.otherAppearances.length) {
      h += `<h2>Other top-trader appearances</h2><p class="muted">Tokens where this wallet is in the top-trader list but made $${int(d.params.minProfitUsd)} or less, or lost.</p><div class="table-wrap"><table><thead><tr><th>Token</th><th>Realized</th><th>Unrealized</th><th>Buys / sells</th></tr></thead><tbody>`;
      for (const x of w.otherAppearances) h += `<tr><td><a href="${esc(SENTINEL(x.token))}" rel="noopener">${sym(T, x.token)}</a></td><td class="num">${usd(x.realizedUsd, { sign: true })}${ref(x.receiptId)}</td><td class="num">${usd(x.unrealizedUsd, { sign: true })}</td><td class="num">${int(x.buyCount)} / ${int(x.sellCount)}</td></tr>`;
      h += `</tbody></table></div>`;
    }
    if (rec?.biggestLosses?.length) {
      h += `<h2>Biggest realized losses</h2><div class="table-wrap"><table><thead><tr><th>Token</th><th>Realized</th></tr></thead><tbody>`;
      for (const l of rec.biggestLosses) h += `<tr><td><a href="${esc(SENTINEL(l.mint))}" rel="noopener">${esc(l.symbol || l.mint.slice(0, 6))}</a></td><td class="num">${usd(l.realizedUsd, { sign: true })}${ref(rec.receiptIds)}</td></tr>`;
      h += `</tbody></table></div>`;
    }
    if (w.holdings) {
      h += `<h2>Holding now</h2>`;
      if (!w.holdings.items.length) h += `<p class="muted">No token worth ${usd(d.params.minHoldingUsd)} or more besides SOL and stablecoins${ref(w.holdings.receiptIds)}.</p>`;
      else {
        h += `<div class="table-wrap"><table><thead><tr><th>Token</th><th>Value now</th></tr></thead><tbody>`;
        for (const x of w.holdings.items.slice(0, 30)) h += `<tr><td><a href="${esc(SENTINEL(x.mint))}" rel="noopener">${esc(x.symbol || x.mint.slice(0, 6))}</a> <span class="muted">${esc(x.name ?? "")}</span></td><td class="num">${usd(x.valueUsd)}${ref(w.holdings.receiptIds)}</td></tr>`;
        h += `</tbody></table></div>${w.holdings.items.length > 30 ? `<p class="muted">Largest 30 of ${w.holdings.items.length} shown.</p>` : ""}`;
      }
    }
    h += list() + asOf(d) + CG;
    out.innerHTML = h;
  } catch (err) { fail(out, err); }
}

// ---------- held now ----------
async function renderHeld() {
  const out = $("#held-out");
  try {
    const d = await api("/api/held-now");
    pollDelay = 15000;
    const { ref, list } = receiptBook(d.receipts, "held");
    let h = `<p class="muted">From the current balances of ${int(d.walletsRead)} repeat winners on the main list. Counted: tokens worth ${usd(d.minHoldingUsd)} or more in a wallet, in tokens whose trading pools hold at least ${usd(d.minHoldingLiquidityUsd)} (airdropped spam often shows a price but has no market). SOL and stablecoins left out. "Holders" is how many of these wallets hold the token; "Value" is their combined holding.</p>`;
    h += `<div class="table-wrap"><table><thead><tr><th>#</th><th>Token</th><th>Holders</th><th>Value</th></tr></thead><tbody>`;
    d.rows.forEach((r, i) => {
      const holders = r.holders.map((x) => `<li><a href="#/wallet/${esc(x.address)}">${esc(x.address)}</a> · ${usd(x.valueUsd)}${ref(x.receiptIds)}</li>`).join("");
      h += `<tr><td>${i + 1}</td><td><a href="${esc(r.sentinel)}" rel="noopener" title="Sentinel brief">${esc(r.symbol || r.mint.slice(0, 6))}</a> <span class="muted">${esc(r.name ?? "")}</span>
        <details class="holders"><summary>who</summary><ul>${holders}</ul></details></td><td class="num">${r.holders.length}</td><td class="num">${usd(r.totalValueUsd)}</td></tr>`;
    });
    h += `</tbody></table></div><p class="muted">Token names open AVOID Sentinel's risk brief. Open "who" for each wallet and its receipt.</p>`;
    h += list() + asOf(d) + CG;
    out.innerHTML = h;
  } catch (err) { fail(out, err); }
}

// ---------- method ----------
async function renderAbout() {
  const out = $("#about-out");
  try {
    const d = await api("/api/method");
    const p = d.params;
    const { ref, list } = receiptBook(d.receipts, "about");
    let h = `<h2>The idea</h2><p>Anyone can look lucky once. A wallet that took profit on many different meme tokens is more interesting: it might be skilled, early, well connected, or a bot. Repeat Winners finds those wallets in public on-chain data and shows the whole record, so you can judge for yourself.</p>`;
    h += `<h2>Method</h2><ol>
      <li><b>Tokens.</b> The ${p.universeByMarketCap} largest Solana meme tokens by market cap in CoinGecko's "Solana Meme" category, plus the most traded by 24-hour volume up to ${p.universeSize}, plus ${d.universe.filter((u) => u.picked.includes("celebrity")).length} celebrity-launched coins from Long Tail Ledger's list. This update: ${int(d.counts.tokens)} tokens.</li>
      <li><b>Top traders.</b> For each token, CoinGecko's top-trader list sorted by realized profit. CoinGecko returns at most 50 traders per token. This update: ${int(d.counts.traderRows)} lines, ${int(d.counts.distinctWallets)} different wallets.</li>
      <li><b>A win</b> is realized profit above $${int(p.minProfitUsd)} on one token. <b>A repeat winner</b> won on ${p.minWinningTokens} or more different tokens. Ranked by number of winning tokens, then the profit on them.</li>
      <li><b>Left out:</b> addresses CoinGecko labels as a pool, exchange, program or similar (${d.counts ? int(d.excluded.length) : "—"} this update). <b>Listed apart:</b> high-activity accounts with more than ${int(p.highActivityTrades)} buys and sells on their winning tokens, or more than ${int(p.highActivityTokens)} different tokens traded (${int(d.counts.highActivity)} this update).</li>
      <li><b>Full record.</b> For the top ${p.enrichTop} repeat winners: CoinGecko's wallet profit-and-loss (up to ${p.pnlMaxPages * 300} token lines) for the share of tokens closed in profit and total realized profit, and current balances (up to ${p.balanceMaxPages * 100} holdings).</li>
      <li><b>Held now.</b> Tokens worth $${int(p.minHoldingUsd)} or more in those wallets, in tokens whose pools hold at least $${int(p.minHoldingLiquidityUsd)}, ranked by how many repeat winners hold them. SOL and stablecoins are left out.</li></ol>`;
    h += `<h2>"Possible insider" rules</h2><p>A wallet is marked <span class="badge">Possible insider</span> when any rule below fires. The wallet page shows which rule fired and the facts behind it, each with its receipt. ${esc(d.disclaimer)}</p><ol>
      <li><b>Zero-cost tokens:</b> ${esc(d.rules.zero_cost)}. Tokens received without buying them usually came from a transfer, airdrop or allocation. Fired on ${int(d.flagCounts.zero_cost)} wallets.</li>
      <li><b>Launch-time buying:</b> ${esc(d.rules.early_entry)}. "First pool" is the earliest creation time among the token's pools that CoinGecko lists; the wallet's buys come from its trades in the ${p.earlyMinutes} minutes after that. Checked for the ${p.earlyMaxTokensChecked} largest wins of the top ${p.enrichTop} wallets. Fired on ${int(d.flagCounts.early_entry)} wallets.</li>
      <li><b>CoinGecko's label:</b> ${esc(d.rules.coingecko_label)}. Fired on ${int(d.flagCounts.coingecko_label)} wallets${d.flagCounts.coingecko_label === 0 ? " (CoinGecko gave no such label to any wallet in this update)" : ""}.</li></ol>`;
    h += `<p class="muted">Counts are for the main list. A rule firing does not show that anyone did anything wrong: early buyers include ordinary fast traders, and zero-cost tokens include airdrops.</p>`;
    h += `<h2>Limits</h2><ul>
      <li><b>Survivorship bias.</b> Only tokens that are big or busy today are scanned. Wallets that won on tokens that later died, or lost on them, are under-counted, so records here look better than wallets' real records.</li>
      <li><b>Capped lists.</b> CoinGecko lists at most 50 top traders per token. A wallet that made good money on a token but ranked 51st does not count as winning on it.</li>
      <li><b>Transfers count as zero cost.</b> CoinGecko's profit figures treat tokens moved in from another wallet as bought at $0, so the whole later sale shows as profit. Wallets that move tokens between their own addresses can look far more profitable here than they are. The zero-cost rule exists to make this visible.</li>
      <li><b>Realized profit only</b> decides a win; open positions are shown but not counted.</li>
      <li><b>One address is not one person.</b> A trader can use many wallets, and one address can be shared.</li>
      <li><b>Records can be partial.</b> Very active wallets have more token lines than are read; their page says so.</li>
      <li>Figures are CoinGecko's on-chain calculations, refreshed daily. Not financial advice.</li></ul>`;
    h += `<h2>CoinGecko endpoints used</h2><p class="muted">Calls in the latest update: ${int(d.run.calls)} in ${Math.round(d.run.durationSec / 60)} minutes.</p><div class="table-wrap"><table><thead><tr><th>Endpoint</th><th>Calls</th></tr></thead><tbody>`;
    for (const [k, v] of Object.entries(d.callsByEndpoint).sort((a, b) => b[1] - a[1])) h += `<tr><td class="mono">${esc(k)}</td><td class="num">${int(v)}</td></tr>`;
    h += `</tbody></table></div>`;
    h += `<details class="receipts"><summary>The ${d.universe.length} tokens scanned</summary><div class="table-wrap"><table><thead><tr><th>Token</th><th>Market cap</th><th>24h volume</th><th>Why</th></tr></thead><tbody>`;
    for (const u of d.universe) h += `<tr><td><a href="${esc(SENTINEL(u.mint))}" rel="noopener">${esc(u.symbol)}</a></td><td class="num">${usd(u.marketCapUsd)}${u.marketCapUsd !== null ? ref(u.receiptId) : ""}</td><td class="num">${usd(u.volume24hUsd)}</td><td>${esc(u.picked.join(", ").replace("market_cap", "market cap"))}</td></tr>`;
    h += `</tbody></table></div>${d.tokensFailed.length ? `<p>CoinGecko returned no top-trader list for ${d.tokensFailed.length} token(s): ${d.tokensFailed.map((t) => `<span class="mono">${esc(t.mint)}</span> (${esc(t.error)})`).join(", ")}.</p>` : ""}</details>`;
    h += `<h2>Receipts</h2><p>Every figure is numbered. The number opens the exact request, the time it was made and the SHA-256 fingerprint of CoinGecko's response, so anyone can check it. Responses themselves are not kept for more than 24 hours.</p>`;
    h += `<h2>Related</h2><p><a href="https://avoid-sentinel-production.up.railway.app/" rel="noopener">AVOID Sentinel</a> (token risk briefs) · <a href="https://wallet-hindsight-production.up.railway.app/" rel="noopener">Wallet Hindsight</a> (what a wallet's trades would be worth had it held) · <a href="https://long-tail-ledger-production.up.railway.app/" rel="noopener">Long Tail Ledger</a> (what happened to 3,826 Solana meme tokens) · <a href="https://avoid.net" rel="noopener">AVOID.NET</a>. Source: <a href="https://github.com/Chadjective/repeat-winners" rel="noopener">github.com/Chadjective/repeat-winners</a> (MIT).</p>`;
    h += list() + asOf(d) + CG;
    out.innerHTML = h;
  } catch (err) { fail(out, err); }
}

// ---------- router ----------
function route() {
  const path = location.hash.replace(/^#/, "").split("?")[0] || "/";
  const m = path.match(/^\/wallet\/([^/]+)$/);
  const view = m ? "wallet" : { "/held": "held", "/about": "about" }[path] ?? "board";
  document.querySelectorAll("[data-view]").forEach((s) => (s.hidden = s.dataset.view !== view));
  document.querySelectorAll("nav a").forEach((a) => a.classList.toggle("active", a.dataset.route === view));
  if (view === "board") renderBoard();
  if (view === "wallet") renderWallet(decodeURIComponent(m[1]));
  if (view === "held") renderHeld();
  if (view === "about") renderAbout();
}
window.addEventListener("hashchange", () => { route(); window.scrollTo(0, 0); });
route();
