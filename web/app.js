// Repeat Winners web client. No framework, no build step.
const $ = (s, el = document) => el.querySelector(s);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SENTINEL = (m) => `https://avoid-sentinel-production.up.railway.app/#/?mint=${encodeURIComponent(m)}`;
const HINDSIGHT = (w) => `https://wallet-hindsight-production.up.railway.app/#/?wallet=${encodeURIComponent(w)}`;
const JUPITER = (m) => `https://jup.ag/swap/SOL-${encodeURIComponent(m)}`;
const SOLSCAN = (a) => `https://solscan.io/account/${encodeURIComponent(a)}`;
const CG = `<p class="faint">Data provided by <a href="https://www.coingecko.com/en/api">CoinGecko</a>.</p>`;
const ext = (href, text) => `<a href="${esc(href)}" target="_blank" rel="noopener">${text}</a>`;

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
const int = (v) => (v === null || v === undefined ? "—" : Number(v).toLocaleString("en-US"));
// Never round a share below 100% up to 100%, or above 0% down to 0%.
const pctOf = (x) => {
  if (x === null || x === undefined || !Number.isFinite(x)) return "—";
  const v = x * 100;
  if (v > 99.5 && v < 100) return "99.9%";
  if (v > 0 && v < 0.5) return "0.1%";
  return (v >= 10 ? Math.round(v) : v.toFixed(1)) + "%";
};
const when = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "—");
const day = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" }) : "—");
const pct1 = (x) => (x === null || x === undefined ? "—" : (x * 100).toFixed(1) + "%");
const short = (a) => (a ? a.slice(0, 4) + "…" + a.slice(-4) : "");
function hours(h) {
  if (h === null || h === undefined) return "—";
  if (h < 0) return "before the first pool";
  if (h < 1) return Math.max(1, Math.round(h * 60)) + " min";
  if (h < 48) return h.toFixed(1) + " h";
  return Math.round(h / 24) + " days";
}
const SKIP = {
  too_busy: "too many trades to read in full",
  history_too_long: "trading history longer than the scan reads",
  no_trades_found: "no trades found",
  no_buys: "no buys (tokens arrived by transfer)",
  no_fall: "price never fell 50% from its peak",
  no_price_history: "no daily price history",
  no_pool_date: "no pool creation date",
  no_record: "full record not read",
  flat: "closed at break-even",
};
const skipText = (reasons) => Object.entries(reasons || {}).map(([k, v]) => `${v} ${SKIP[k] ?? k}`).join("; ");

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
    const r = receipts[id];
    return `<sup class="rc"><a href="#rc-${key}-${n}" data-receipt title="${esc(r.endpoint)} · fetched ${esc(r.fetchedAt)}">[${n}]</a></sup>`;
  }).join("");
  const list = () => {
    if (!order.length) return "";
    let h = `<details class="receipts"><summary>${order.length} receipt${order.length === 1 ? "" : "s"}: the CoinGecko request behind each numbered figure</summary><ol>`;
    order.forEach((id, i) => {
      const r = receipts[id];
      h += `<li id="rc-${key}-${i + 1}">${esc(r.endpoint)} · fetched ${esc(r.fetchedAt)}<br>${esc(r.url)}<br>sha256 ${esc(r.bodySha256)}</li>`;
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
  li.classList.add("hit");
  setTimeout(() => li.classList.remove("hit"), 1600);
});

// ---------- first update running ----------
let pollTimer = null;
let pollDelay = 15000;
let polls = 0;
function firstRun(out, status) {
  const p = status?.progress;
  const share = p && p.total ? Math.round((p.done / p.total) * 100) : 0;
  out.innerHTML = `<div class="av-callout info"><div class="av-label">First update running</div>
    <p>Repeat Winners is reading the top traders of the leading Solana meme tokens from CoinGecko, then each candidate wallet's record, holdings and trades. This takes several minutes. The page checks again by itself.</p>
    ${p ? `<p class="faint">${esc(p.stage)}: ${int(p.done)} of ${int(p.total)} · ${int(p.calls)} requests so far · started ${when(p.startedAt)}</p><div class="progress"><div style="width:${share}%"></div></div>` : `<p class="faint">${status?.lastError ? esc(status.lastError) : "Starting…"}</p>`}</div>`;
  clearTimeout(pollTimer);
  // Bounded back-off; pauses while the tab is hidden; stops after 60 checks.
  if (++polls > 60) return;
  pollTimer = setTimeout(() => { if (!document.hidden) route(); else { pollDelay = Math.min(pollDelay * 2, 120000); firstRun(out, status); } }, pollDelay);
  pollDelay = Math.min(pollDelay * 1.3, 60000);
}
function fail(out, err) {
  if (err instanceof FirstRun) return firstRun(out, err.status);
  out.innerHTML = `<div class="av-callout critical"><p>${esc(err.message)}</p></div>`;
}
const asOf = (d) => `<p class="faint">List as of ${when(d.dataAsOf)}. Rebuilt every day; nothing shown is older than 24 hours.</p>`;

// ---------- shared bits ----------
const labelTags = (labels) => labels.map((t) => `<span class="av-tag neutral">${esc(t)}</span>`).join("");
const insiderTag = `<span class="av-tag warning">Possible insider</span>`;
function insiderCallout(statements, ref) {
  if (!statements.length) return "";
  return statements.map((s) => `<div class="av-callout warning"><div class="av-label">Possible insider</div><p>${esc(s.statement ?? s)}${ref ? ref(s.ids ?? []) : ""}</p></div>`).join("");
}
function trackRecordCallout(tr) {
  if (!tr) return `<div class="av-callout"><div class="av-label">Track record</div><p class="muted">The track-record test has not been run on this server, so there is no record to show.</p></div>`;
  const s = tr.sellDays, b = tr.buyDays, a = tr.allDays;
  return `<div class="av-callout info"><div class="av-label">Track record: does their selling mean anything?</div>
    <p>${esc(tr.verdict)}</p>
    <p class="faint">On ${int(tr.sample.collapsedTokens)} past Solana meme tokens that collapsed (Long Tail Ledger's random sample), repeat winners were top traders on ${int(tr.sample.matchedTokens)}. Days followed by a 50% fall within 7 days: ${int(s.hits)} of ${int(s.n)} selling days (${pct1(s.rate)}), ${int(b.hits)} of ${int(b.n)} buying days (${pct1(b.rate)}), ${int(a.hits)} of ${int(a.n)} days overall (${pct1(a.rate)}). The list picks wallets that took profit, which on a collapsed token means selling before the fall, so part of this comes from how the list was built. It describes the past, not what happens next. <a href="#/about">Method</a></p></div>`;
}

// ---------- home: who's in ----------
let examplesLoaded = false;
async function loadExamples() {
  if (examplesLoaded) return;
  try {
    const d = await api("/api/examples");
    examplesLoaded = true;
    $("#examples").innerHTML = d.examples.map((x) => `<button class="av-btn small" type="button" data-mint="${esc(x.mint)}">${esc(x.symbol || short(x.mint))}</button>`).join("");
    $("#check-status").innerHTML = `<p class="faint" style="text-align:center">Checked against ${int(d.repeatWinners)} repeat winners · ${asOf(d).replace(/<\/?p[^>]*>/g, "")}</p>`;
  } catch (err) {
    if (err instanceof FirstRun) firstRun($("#check-out"), err.status);
  }
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-mint]");
  if (!b) return;
  location.hash = `#/?mint=${b.dataset.mint}`;
});
$("#check-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const m = $("#mint").value.trim();
  if (!ADDRESS.test(m)) { $("#check-note").textContent = "That does not look like a Solana token address."; return; }
  if (location.hash === `#/?mint=${m}`) renderCheck(m); else location.hash = `#/?mint=${m}`;
});

function netText(n, partial) {
  if (!n) return "—";
  if (!n.buys && !n.sells) return "no trades";
  const dir = n.netUsd > 0 ? "net buyer" : n.netUsd < 0 ? "net seller" : "even";
  return `${dir} ${usd(n.netUsd, { sign: true })} <span class="faint">(${n.buys} buys, ${n.sells} sells${partial ? ", newest 300 trades only" : ""})</span>`;
}
function entryText(e, launchAt) {
  if (!e) return launchAt ? "—" : "— (no pool date)";
  if (e.kind === "measured") return `first bought ${hours(e.hoursAfterLaunch)} after the first pool`;
  if (e.kind === "within30d") return "bought in the first 30 days (too many trades to find the exact first buy)";
  if (e.kind === "after30d") return "no buy in the first 30 days after the first pool";
  return "—";
}
const WHY = { top_trader: "top trader", traded_last_24h: "traded last 24h", holds_now: "held at last update" };

async function renderCheck(mint) {
  const out = $("#check-out");
  $("#mint").value = mint;
  $("#check-note").textContent = "";
  out.innerHTML = `<div class="av-card"><p class="muted">Checking ${esc(short(mint))} against the repeat-winner list. Usually a few seconds…</p></div>`;
  try {
    const d = await api(`/api/token/${encodeURIComponent(mint)}`);
    const { ref, list } = receiptBook(d.receipts, "c");
    const s = d.summary;
    let h = `<div class="av-card"><div class="av-label">Token</div>
      <h2 style="margin:0">${esc(d.symbol || short(d.mint))}${d.name ? ` <span class="muted" style="font-weight:400">${esc(d.name)}</span>` : ""}</h2>
      <div class="addr faint">${esc(d.mint)}</div>
      <p class="faint">First pool ${d.launchAt ? when(d.launchAt) : "— (CoinGecko lists no pool date)"} · checked ${when(d.checkedAt)} · ${d.calls ? `${int(d.calls)} live CoinGecko request${d.calls === 1 ? "" : "s"} in ${(d.durationMs / 1000).toFixed(1)} s` : "answered from responses fetched in the last 24 hours (see receipts)"}</p>
      <div class="links">${ext(d.links.sentinel, "Risk brief on Sentinel")} ${ext(d.links.jupiter, "Swap on Jupiter")}</div>
      <p class="faint">The Jupiter link opens Jupiter's own swap page. Repeat Winners takes no fee, holds nothing and does not suggest buying or selling.</p>`;
    h += `<div class="av-stats">
      <div class="av-stat"><div class="num">${int(s.matched)}</div><div class="cap">repeat winners found</div></div>
      <div class="av-stat"><div class="num">${s.checked ? `${int(s.netBuyers24h)} / ${int(s.netSellers24h)}` : "—"}</div><div class="cap">net buyers / sellers 24h</div></div>
      <div class="av-stat"><div class="num">${s.checked ? usd(s.netUsd24h, { sign: true }) : "—"}</div><div class="cap">their net flow 24h</div></div>
      <div class="av-stat"><div class="num">${s.checked ? usd(s.netUsd7d, { sign: true }) : "—"}</div><div class="cap">their net flow 7d</div></div>
    </div>`;
    if (s.matched && !s.checked) h += `<p class="faint">Net flows: — (the trade reads for these wallets failed; try again shortly).</p>`;
    h += `</div>`;
    if (!d.matched.length) {
      h += `<div class="av-callout"><p>None of the ${int(d.repeatWinnersInList)} repeat winners is among this token's top traders, traded it in the last 24 hours, or held it at the last update.${ref(Object.keys(d.receipts))}</p></div>`;
    } else {
      h += `<div class="section-head"><h2>Repeat winners in this token</h2><span class="faint">${int(d.matched.length)} found${d.matched.length > s.checked ? ` · trades read for the first ${int(s.checked)} by rank` : ""}</span></div><div class="av-rows">`;
      for (const m of d.matched) {
        const flagged = m.insiderStatements.length > 0;
        const tags = m.why.map((w) => `<span class="av-tag neutral">${WHY[w]}</span>`).join("") + labelTags(m.labels) + (flagged ? insiderTag : "");
        const kv = [];
        if (m.topTrader) kv.push(`realized here <b>${usd(m.topTrader.realizedUsd, { sign: true })}</b>${ref(m.topTrader.receiptId)}`);
        if (m.holdingUsd !== null) kv.push(`held <b>${usd(m.holdingUsd)}</b> at last update${ref(m.holdingReceiptIds)}`);
        if (m.checked) {
          kv.push(`entry: ${entryText(m.entry, d.launchAt)}${m.entry ? ref(m.entry.receiptIds) : ""}`);
          kv.push(`24h: ${netText(m.net24h)}${ref(m.netReceiptIds)}`);
          kv.push(`7d: ${netText(m.net7d, m.net7dPartial)}${ref(m.netReceiptIds)}`);
        } else kv.push(`<span class="faint">trades not read (only the first ${int(s.checked)} by rank are read live)</span>`);
        h += `<div class="av-row${flagged ? " warning" : ""}"><div class="row-main">
          <div><span class="rank">#${m.rank}</span><a class="addr" href="#/wallet/${esc(m.address)}">${esc(m.address)}</a></div>
          <div class="tags">${tags}</div>
          <div class="kv">${kv.map((x) => `<span>${x}</span>`).join("")}</div>
          ${insiderCallout(m.insiderStatements, null)}
        </div></div>`;
      }
      h += `</div>`;
    }
    h += trackRecordCallout(d.trackRecord);
    h += list() + `<p class="faint">Repeat-winner list as of ${when(d.listAsOf)}. Entry times come from the wallet's own trades; "first pool" is the earliest pool CoinGecko lists for the token.</p>` + CG;
    out.innerHTML = h;
  } catch (err) { fail(out, err); }
}

// Phantom: read-only, asks for the public address only, never a signature.
$("#connect").addEventListener("click", async () => {
  const note = $("#check-note");
  const out = $("#holdings-out");
  const provider = window.phantom?.solana ?? window.solana;
  if (!provider?.isPhantom) { note.innerHTML = `Phantom was not found in this browser. <a href="https://phantom.app/" target="_blank" rel="noopener">Get Phantom</a>, or paste a token address.`; return; }
  try {
    const { publicKey } = await provider.connect();
    const wallet = publicKey.toString();
    note.textContent = `Reading the tokens held by ${short(wallet)}…`;
    const d = await api(`/api/holdings?wallet=${encodeURIComponent(wallet)}`);
    note.textContent = "";
    if (!d.tokens.length) { out.innerHTML = `<div class="av-callout"><p>No tokens found in this wallet besides SOL and stablecoins.</p></div>`; return; }
    const { ref, list } = receiptBook({ [d.receipt.id]: d.receipt }, "h");
    out.innerHTML = `<div class="av-card"><div class="av-label">Your holdings (largest first)</div><div class="av-rows">` +
      d.tokens.map((t) => `<div class="av-row"><div class="row-main"><b>${esc(t.symbol || short(t.mint))}</b> <span class="faint addr">${esc(t.mint)}</span><div class="kv"><span>value <b>${usd(t.valueUsd)}</b>${ref(d.receipt.id)}</span><span>${t.repeatWinnersHolding ? `held by <b>${int(t.repeatWinnersHolding)}</b> repeat winner${t.repeatWinnersHolding === 1 ? "" : "s"} at last update` : "no repeat winner held it at last update"}</span></div></div><div class="row-side"><button class="av-btn small" type="button" data-mint="${esc(t.mint)}">Who's in</button></div></div>`).join("") +
      `</div>${list()}<p class="faint">Read once from CoinGecko with your public address; nothing is stored.</p></div>`;
  } catch (err) {
    note.textContent = err instanceof FirstRun ? "The first update is still running." : err?.message || "Could not connect.";
  }
});

// ---------- leaderboard ----------
let boardTab = "winners";
function histogram(h, min) {
  const max = Math.max(...h.map((x) => x.wallets));
  const ln = (v) => Math.log10(v + 1) / Math.log10(max + 1);
  const bars = h.map((x) => `<div class="bar${x.wins < min ? " dim" : ""}" style="height:${Math.max(1.5, ln(x.wallets) * 100)}%" data-tip="${int(x.wallets)} wallet${x.wallets === 1 ? "" : "s"} won on ${x.wins} token${x.wins === 1 ? "" : "s"}"></div>`).join("");
  const xs = h.map((x) => `<span>${x.wins}</span>`).join("");
  const table = h.map((x) => `<tr><td>${x.wins}</td><td class="num">${int(x.wallets)}</td></tr>`).join("");
  return `<div class="av-card"><div class="av-label">Winning once is common. Winning again is rare.</div>
    <p class="faint" style="margin:0">Wallets in the top-trader lists by number of different tokens each took more than the minimum profit on. Log scale; faded bars are below the repeat-winner line. All wallets, infrastructure included.</p>
    <div class="hist-wrap"><div class="hist" role="img" aria-label="Wallets by number of winning tokens (table view below)">${bars}</div><div class="hist-x">${xs}</div></div>
    <p class="faint" style="margin:4px 0 0;text-align:center">Number of winning tokens</p>
    <details class="table"><summary>Table view</summary><div class="av-table-wrap"><table class="av-table"><thead><tr><th>Winning tokens</th><th class="num">Wallets</th></tr></thead><tbody>${table}</tbody></table></div></details></div>`;
}
document.addEventListener("mouseover", (e) => {
  const b = e.target.closest(".hist .bar");
  const wrap = e.target.closest(".hist-wrap");
  document.querySelectorAll(".hist-wrap .tip").forEach((t) => t.remove());
  if (!b || !wrap) return;
  const t = document.createElement("div");
  t.className = "tip";
  t.textContent = b.dataset.tip;
  const r = b.getBoundingClientRect(), w = wrap.getBoundingClientRect();
  t.style.left = Math.min(Math.max(r.left - w.left + r.width / 2, 80), w.width - 80) + "px";
  t.style.top = r.top - w.top + "px";
  wrap.appendChild(t);
});

function winnerRow(w) {
  const flagged = w.flags.length > 0;
  const tops = w.topWins.map((t) => `${esc(t.symbol || short(t.mint))} ${usd(t.realizedUsd, { sign: true })}`).join(" · ") + (w.winCount > w.topWins.length ? ` · +${w.winCount - w.topWins.length} more` : "");
  const rec = w.record
    ? `record: profit on <b>${int(w.record.inProfit)}</b> of ${int(w.record.inProfit + w.record.inLoss)} tokens closed · ${int(w.record.totalTokens)} tokens traded · realized <b>${usd(w.record.realizedUsd, { sign: true })}</b>`
    : `<span class="faint">full record not read (only the top ${int(lastBoard?.params.enrichTop)} are read each day)</span>`;
  const given = w.labels.filter((l) => l.given).map((l) => l.text);
  return `<div class="av-row${flagged ? " warning" : ""}"><div class="row-main">
    <div><span class="rank">#${w.rank}</span><a class="addr" href="#/wallet/${esc(w.address)}">${esc(w.address)}</a></div>
    <div class="kv"><span>won on <b>${w.winCount}</b> tokens, <b>${usd(w.winsRealizedUsd, { sign: true })}</b> realized on them</span><span>${rec}</span></div>
    <div class="kv faint"><span>${tops}</span></div>
    ${given.length || flagged ? `<div class="tags">${labelTags(given)}${flagged ? insiderTag : ""}</div>` : ""}
    ${insiderCallout(w.flagStatements.map((f) => f.statement), null)}
  </div></div>`;
}
let lastBoard = null;
async function renderBoard() {
  const out = $("#board-out");
  try {
    const d = await api("/api/leaderboard");
    lastBoard = d;
    pollDelay = 15000; polls = 0;
    const c = d.counts;
    let h = `<div class="av-stats">
      <div class="av-stat"><div class="num">${int(c.tokens)}</div><div class="cap">tokens scanned</div></div>
      <div class="av-stat"><div class="num">${int(c.distinctWallets)}</div><div class="cap">wallets in top-trader lists</div></div>
      <div class="av-stat"><div class="num">${int(c.candidates)}</div><div class="cap">won on ${d.params.minWinningTokens}+ tokens</div></div>
      <div class="av-stat"><div class="num">${int(c.infrastructure)}</div><div class="cap">set aside as infrastructure</div></div>
      <div class="av-stat"><div class="num">${int(c.repeatWinners)}</div><div class="cap">repeat winners</div></div>
      <div class="av-stat"><div class="num">${int(d.flagCounts.any)}</div><div class="cap">with a possible insider marker</div></div>
    </div>`;
    h += `<p class="faint">A win is a token where the wallet's realized profit was more than $${int(d.params.minProfitUsd)}, in CoinGecko's top-trader list for that token (up to 50 wallets each). Labels count only tokens with complete trade data. <a href="#/about">How it works</a></p>`;
    h += histogram(d.histogram, d.params.minWinningTokens);
    h += `<div class="tabs" role="tablist"><button role="tab" data-tab="winners" aria-selected="${boardTab === "winners"}">Repeat winners (${int(c.repeatWinners)})</button><button role="tab" data-tab="infra" aria-selected="${boardTab === "infra"}">Set aside as infrastructure (${int(c.infrastructure)})</button></div>`;
    if (boardTab === "winners") {
      h += `<div class="av-rows">${d.winners.map(winnerRow).join("")}</div>`;
    } else {
      h += `<p class="faint">Pools, routers, exchanges, programs and bots also show up as "winners". They are set aside by rule before anyone is called a repeat winner: ${Object.entries(d.infraCounts).map(([k, v]) => `${esc(k.replace(/_/g, " "))} ${int(v)}`).join(" · ")}.</p><div class="av-rows">` +
        d.infrastructure.map((i) => `<div class="av-row"><div class="row-main"><a class="addr" href="#/wallet/${esc(i.address)}">${esc(i.address)}</a><div class="kv"><span>won on <b>${i.winCount}</b> tokens</span></div><div class="kv faint">${i.reasons.map((r) => `<span>${esc(r)}</span>`).join("")}</div></div></div>`).join("") + `</div>`;
    }
    h += asOf(d) + `<div id="fp-line"></div>` + CG;
    out.innerHTML = h;
    fingerprintLine($("#fp-line"));
  } catch (err) { fail(out, err); }
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-tab]");
  if (!b) return;
  boardTab = b.dataset.tab;
  renderBoard();
});

// ---------- wallet ----------
async function renderWallet(address) {
  const out = $("#wallet-out");
  out.innerHTML = `<p class="faint">Loading…</p>`;
  if (!ADDRESS.test(address)) { out.innerHTML = `<div class="av-callout critical"><p>That is not a Solana address.</p></div>`; return; }
  try {
    const d = await api(`/api/wallet?address=${encodeURIComponent(address)}`);
    const { ref, list } = receiptBook(d.receipts, "w");
    if (d.infrastructure) {
      const i = d.infrastructure;
      out.innerHTML = `<div class="av-label">Set aside as infrastructure</div><h2 class="addr" style="margin-top:0">${esc(i.address)}</h2>
        <p>This wallet won on ${i.winCount} tokens but was set aside before ranking, because:</p><ul class="facts">${i.verdicts.map((v) => `<li>${esc(v.reason)}${ref(i.receiptIds)}</li>`).join("")}</ul>
        <p class="faint">Infrastructure rules describe trading patterns, not who runs the wallet.</p>
        <div class="links">${ext(d.links.hindsight, "Wallet Hindsight")} ${ext(d.links.solscan, "Solscan")}</div>${list()}${asOf(d)}${CG}`;
      return;
    }
    const w = d.wallet;
    const tok = (m) => esc(d.tokens[m]?.symbol || short(m));
    let h = `<div class="av-label">Repeat winner #${w.rank}</div><h2 class="addr" style="margin-top:0">${esc(w.address)}</h2>`;
    h += `<div class="links">${ext(d.links.hindsight, "Wallet Hindsight")} ${ext(d.links.solscan, "Solscan")}</div>`;
    const r = w.record;
    h += `<div class="av-stats">
      <div class="av-stat"><div class="num">${w.winCount}</div><div class="cap">winning tokens</div></div>
      <div class="av-stat"><div class="num">${usd(w.winsRealizedUsd, { sign: true })}</div><div class="cap">realized on those</div></div>
      <div class="av-stat"><div class="num">${r ? `${int(r.inProfit)} / ${int(r.inLoss)}` : "—"}</div><div class="cap">tokens closed in profit / loss</div></div>
      <div class="av-stat"><div class="num">${r ? usd(r.realizedUsd, { sign: true }) : "—"}</div><div class="cap">realized, whole wallet</div></div>
      <div class="av-stat"><div class="num">${r ? int(r.totalTokens) : "—"}</div><div class="cap">tokens traded</div></div>
    </div>`;
    if (r) h += `<p class="faint">Whole-wallet figures are CoinGecko's for this wallet on Solana${ref(r.receiptIds)}. ${r.partial ? "The record has more token lines than were read, so the profit/loss split covers the lines read only." : ""}</p>`;
    else h += `<p class="faint">Full record: — (only the top ${int(d.params.enrichTop)} wallets are read each day).</p>`;

    // Behaviour labels
    h += `<h2>Behaviour</h2><p class="faint">A label is given when it holds on more than half of the tokens with complete data, and at least ${d.params.behaviour.minTokens} such tokens. Counts are shown either way.</p><div class="av-rows">`;
    for (const l of w.labels) {
      h += `<div class="av-row"><div class="row-main"><span class="av-tag ${l.given ? "info" : "neutral"}">${l.given ? "given" : "not given"}</span> <b>${esc(l.text)}</b>${l.skipped ? `<div class="faint">${int(l.skipped)} skipped: ${esc(skipText(l.skipReasons))}</div>` : ""}</div></div>`;
    }
    h += `</div>`;

    // Possible insider
    if (w.flags.length) {
      h += `<h2>Markers</h2>`;
      for (const f of w.flags) {
        h += `<div class="av-callout warning"><span class="av-tag warning">Possible insider</span>
          <p>Flagged automatically by rule: ${esc(f.ruleText)}.</p><ul class="facts">${f.facts.map((x) => `<li>${esc(x.text)}${ref(x.receiptIds)}</li>`).join("")}</ul>
          <p class="faint">${esc(d.disclaimer)}</p></div>`;
      }
    }

    // Per-token behaviour
    if (w.behaviour.length) {
      h += `<h2>Trades on its largest tokens</h2><p class="faint">Read from the token's first pool forward. Early entry: first buy within ${d.params.behaviour.earlyEntryHours} hours. Early exit: sold at least ${pctOf(d.params.behaviour.exitShare)} of what it bought before the price first closed ${pctOf(d.params.behaviour.fallShare)} below its peak.</p>
        <div class="av-table-wrap"><table class="av-table"><thead><tr><th>Token</th><th>First buy after first pool</th><th>Early entry</th><th>50% fall</th><th class="num">Sold before fall</th><th>Early exit</th></tr></thead><tbody>`;
      for (const b of w.behaviour) {
        const yn = (v, skip) => (v === null ? `<span class="faint">— ${esc(SKIP[skip] ?? "")}</span>` : v ? "yes" : "no");
        const sold = b.boughtBeforeFall ? pctOf(b.soldBeforeFall / b.boughtBeforeFall) : "—";
        h += `<tr><td>${tok(b.token)}${ref(b.receiptIds)}</td><td>${hours(b.hoursAfterLaunch)}</td><td>${yn(b.earlyEntry, b.earlyEntrySkip)}</td><td>${b.fall ? day(b.fall.at) : "—"}</td><td class="num">${sold}</td><td>${yn(b.earlyExit, b.earlyExitSkip)}</td></tr>`;
      }
      h += `</tbody></table></div>`;
    }

    // Price charts for its largest calls
    if (d.charts?.length) {
      h += `<h2>Price and its trades</h2><p class="faint">Daily closing price from CoinGecko's on-chain data for up to ${int(d.chartLimit)} of its largest calls, with its first buy and last sell from the trades read (UTC dates). Hover or tap for a day's close. What a price did after a wallet sold says nothing about what it does next.</p>`;
      for (const mint of d.charts) h += `<div class="av-card pchart-card" data-chart="${esc(mint)}"><div class="av-label">${tok(mint)} <span class="faint addr mint">${esc(mint)}</span></div><div class="pchart-box"><p class="faint">Loading the price…</p></div><div class="pchart-notes"></div></div>`;
    }

    // Wins
    h += `<h2>Winning tokens</h2><div class="av-table-wrap"><table class="av-table"><thead><tr><th>Token</th><th class="num">Realized</th><th class="num">Buys / sells</th><th class="num">Bought for</th><th class="num">Sold for</th><th></th></tr></thead><tbody>`;
    for (const x of w.wins) h += `<tr><td>${tok(x.token)}</td><td class="num">${usd(x.realizedUsd, { sign: true })}${ref(x.receiptId)}</td><td class="num">${int(x.buyCount)} / ${int(x.sellCount)}</td><td class="num">${usd(x.buyUsd)}</td><td class="num">${usd(x.sellUsd)}</td><td>${ext(SENTINEL(x.token), "Sentinel")}</td></tr>`;
    h += `</tbody></table></div>`;
    if (w.otherAppearances.length) {
      h += `<h3>Other top-trader appearances (under the win line)</h3><div class="av-table-wrap"><table class="av-table"><thead><tr><th>Token</th><th class="num">Realized</th><th class="num">Buys / sells</th></tr></thead><tbody>`;
      for (const x of w.otherAppearances) h += `<tr><td>${tok(x.token)}</td><td class="num">${usd(x.realizedUsd, { sign: true })}${ref(x.receiptId)}</td><td class="num">${int(x.buyCount)} / ${int(x.sellCount)}</td></tr>`;
      h += `</tbody></table></div>`;
    }
    if (r?.biggestLosses?.length) {
      h += `<h3>Biggest losses</h3><div class="av-table-wrap"><table class="av-table"><thead><tr><th>Token</th><th class="num">Realized</th></tr></thead><tbody>`;
      for (const x of r.biggestLosses) h += `<tr><td>${tok(x.mint)}</td><td class="num">${usd(x.realizedUsd, { sign: true })}${ref(r.receiptIds)}</td></tr>`;
      h += `</tbody></table></div>`;
    }
    // Holdings
    h += `<h2>Held at last update</h2>`;
    if (!w.holdings) h += `<p class="faint">— (holdings are read for the top ${int(d.params.enrichTop)} wallets only)</p>`;
    else if (!w.holdings.items.length) h += `<p class="faint">No token above ${usd(d.params.minHoldingUsd)} with a pool of at least ${usd(d.params.minHoldingLiquidityUsd)}${ref(w.holdings.receiptIds)}.</p>`;
    else {
      const hrow = (x) => `<div class="av-row"><div class="row-main"><b>${esc(x.symbol || short(x.mint))}</b> <span class="faint addr">${esc(x.mint)}</span></div><div class="row-side">${usd(x.valueUsd)}${ref(w.holdings.receiptIds)} · <a href="#/?mint=${esc(x.mint)}">who's in</a> · ${ext(SENTINEL(x.mint), "Sentinel")}</div></div>`;
      const items = w.holdings.items;
      h += `<div class="av-rows">${items.slice(0, 15).map(hrow).join("")}</div>`;
      if (items.length > 15) h += `<details class="table"><summary>${int(items.length - 15)} more holdings</summary><div class="av-rows">${items.slice(15).map(hrow).join("")}</div></details>`;
    }
    h += list() + asOf(d) + CG;
    out.innerHTML = h;
    if (d.charts?.length) loadCharts(w.address, d.charts, (m) => d.tokens[m]?.symbol || short(m));
  } catch (err) { fail(out, err); }
}

// ---------- price charts on the wallet page ----------
// One series (daily close) in greyscale; entry and exit in the text ink with their own shapes;
// colour only for the day the price closed 50% below its peak (a collapse, so the risk colour).
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
function priceText(v) {
  if (!Number.isFinite(v)) return "—";
  if (v >= 1000) return "$" + Math.round(v).toLocaleString("en-US");
  if (v >= 1) return "$" + v.toFixed(2);
  return "$" + Number(v.toPrecision(2)).toLocaleString("en-US", { maximumFractionDigits: 20 });
}
function logTicks(min, max) {
  const out = [];
  for (let e = Math.floor(Math.log10(min)); e <= Math.ceil(Math.log10(max)); e++) for (const m of [1, 2, 5]) { const v = m * 10 ** e; if (v >= min && v <= max) out.push(v); }
  return out.length > 6 ? out.filter((v) => v.toExponential().startsWith("1")) : out;
}
function linTicks(min, max) {
  const step0 = (max - min) / 4 || max || 1;
  const p = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 5, 10].map((m) => m * p).find((x) => x >= step0) ?? step0;
  const out = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) out.push(v);
  return out;
}
const MARK = { entry: "first buy", exit: "last sell", fall: "50% below peak" };
const KEY_ICON = {
  entry: `<svg class="pchart" width="12" height="12" aria-hidden="true"><path d="M1,11 L11,11 L6,1 Z" class="dot entry"/></svg>`,
  exit: `<svg class="pchart" width="12" height="12" aria-hidden="true"><path d="M2,2 L10,2 L6,10 Z" class="dot exit"/></svg>`,
  fall: `<svg class="pchart" width="12" height="12" aria-hidden="true"><circle cx="6" cy="6" r="4.5" class="dot fall"/></svg>`,
};
function drawChart(box, c) {
  const W = Math.max(260, Math.floor(box.clientWidth)), H = 230;
  const pts = c.closes.map(([t, v]) => [t * 1000, v]);
  if (pts.length < 2) { box.innerHTML = `<p class="faint">— CoinGecko returned fewer than two daily prices for this window, so there is no chart.</p>`; return; }
  const marks = c.markers.map((m) => ({ ...m, ms: Date.parse(m.at) }));
  const x0 = Math.min(c.window.fromS * 1000, pts[0][0]), x1 = Math.max(c.window.toS * 1000 - 86400000, pts.at(-1)[0]);
  const vals = pts.map((p) => p[1]);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const log = hi / lo > 20;
  if (log) { lo /= 1.3; hi *= 1.3; } else { const pad = (hi - lo) * 0.08 || hi * 0.1; lo = Math.max(0, lo - pad); hi += pad; }
  const M = { l: 58, r: 10, t: 10 + 15 * Math.max(1, marks.length), b: 22 };
  const X = (ms) => M.l + ((ms - x0) / (x1 - x0 || 1)) * (W - M.l - M.r);
  const Y = (v) => M.t + (1 - (log ? (Math.log(v) - Math.log(lo)) / (Math.log(hi) - Math.log(lo)) : (v - lo) / (hi - lo))) * (H - M.t - M.b);
  const yt = (log ? logTicks(lo, hi) : linTicks(lo, hi)).filter((v) => v > 0).slice(0, 6);
  const nx = W < 500 ? 3 : 5;
  const xt = Array.from({ length: nx }, (_, i) => x0 + ((x1 - x0) * i) / (nx - 1));
  const closeAt = (ms) => pts.reduce((best, p) => (Math.abs(p[0] - ms) < Math.abs(best[0] - ms) ? p : best), pts[0]);
  let g = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Daily price of ${esc(c.symbol || "the token")} with the wallet's trades marked (table view below)" class="pchart">`;
  for (const v of yt) g += `<line x1="${M.l}" x2="${W - M.r}" y1="${Y(v)}" y2="${Y(v)}" class="grid"/><text x="${M.l - 6}" y="${Y(v) + 3}" text-anchor="end" class="axis">${priceText(v)}</text>`;
  g += `<line x1="${M.l}" x2="${W - M.r}" y1="${H - M.b}" y2="${H - M.b}" class="base"/>`;
  xt.forEach((t, i) => (g += `<text x="${X(t)}" y="${H - 6}" text-anchor="${i === 0 ? "start" : i === nx - 1 ? "end" : "middle"}" class="axis">${new Date(t).toLocaleDateString("en-GB", { day: W < 500 ? undefined : "numeric", month: "short", year: "2-digit", timeZone: "UTC" })}</text>`));
  g += `<path d="${pts.map((p, i) => `${i ? "L" : "M"}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join("")}" class="line"/>`;
  marks.forEach((m, i) => {
    if (m.ms < x0 - 86400000 || m.ms > x1 + 86400000) return;
    const x = X(Math.min(Math.max(m.ms, x0), x1)), ly = 11 + 15 * i;
    const y = Y(closeAt(m.ms)[1]);
    const anchor = x > W - 110 ? "end" : x < M.l + 55 ? "start" : "middle";
    g += `<line x1="${x}" x2="${x}" y1="${ly + 4}" y2="${H - M.b}" class="mk ${m.kind}"/>`;
    g += `<text x="${x}" y="${ly}" text-anchor="${anchor}" class="mlabel ${m.kind}">${esc(`${MARK[m.kind]} ${isoDay(m.ms)}`)}</text>`;
    if (m.kind === "entry") g += `<path d="M${x - 6},${y + 5} L${x + 6},${y + 5} L${x},${y - 6} Z" class="dot ${m.kind}"/>`;
    else if (m.kind === "exit") g += `<path d="M${x - 6},${y - 5} L${x + 6},${y - 5} L${x},${y + 6} Z" class="dot ${m.kind}"/>`;
    else g += `<circle cx="${x}" cy="${y}" r="4.5" class="dot ${m.kind}"/>`;
  });
  g += `<line class="cross" y1="${M.t}" y2="${H - M.b}" x1="-10" x2="-10"/><circle class="crossdot" r="4" cx="-10" cy="-10"/><rect class="hit" x="${M.l}" y="0" width="${W - M.l - M.r}" height="${H}"/></svg>`;
  box.innerHTML = `<div class="pchart-wrap">${g}<div class="tip ptip" hidden></div></div>`;
  const svg = box.querySelector("svg"), tip = box.querySelector(".ptip"), cross = svg.querySelector(".cross"), dot = svg.querySelector(".crossdot");
  const hit = svg.querySelector(".hit");
  const move = (e) => {
    const r = svg.getBoundingClientRect();
    const p = closeAt(x0 + ((e.clientX - r.left - M.l) / (W - M.l - M.r)) * (x1 - x0));
    const px = X(p[0]), py = Y(p[1]);
    cross.setAttribute("x1", px); cross.setAttribute("x2", px); dot.setAttribute("cx", px); dot.setAttribute("cy", py);
    const onDay = marks.filter((m) => isoDay(m.ms) === isoDay(p[0])).map((m) => MARK[m.kind]);
    tip.hidden = false;
    tip.textContent = `${isoDay(p[0])} · close ${priceText(p[1])}${onDay.length ? " · " + onDay.join(", ") : ""}`;
    tip.style.left = Math.min(Math.max(px, 100), W - 100) + "px";
    tip.style.top = Math.max(py, 44) + "px";
  };
  hit.addEventListener("pointermove", move);
  hit.addEventListener("pointerdown", move);
  hit.addEventListener("pointerleave", () => { tip.hidden = true; cross.setAttribute("x1", -10); cross.setAttribute("x2", -10); dot.setAttribute("cx", -10); });
}
// Charts load one after another, not all at once.
async function loadCharts(wallet, mints, tokName) {
  for (const mint of mints) {
    const card = [...document.querySelectorAll("[data-chart]")].find((el) => el.dataset.chart === mint);
    if (!card) return; // the page changed
    const box = card.querySelector(".pchart-box");
    try {
      const c = await api(`/api/chart?wallet=${encodeURIComponent(wallet)}&mint=${encodeURIComponent(mint)}`);
      c.symbol = c.symbol || tokName(mint);
      card._redraw = () => drawChart(box, c);
      card._redraw();
      const closeOn = (iso) => (c.closes.find(([t]) => isoDay(t * 1000) === iso.slice(0, 10)) ?? [0, NaN])[1];
      const rows = c.markers.map((m) => `<tr><td>${esc(MARK[m.kind])}</td><td>${esc(m.at.slice(0, 10))}</td><td class="num">${priceText(closeOn(m.at))}</td></tr>`).join("");
      const rc = c.receipts.map((r) => `<li>${esc(r.endpoint)} · fetched ${esc(r.fetchedAt)}<br>${esc(r.url)}<br>sha256 ${esc(r.bodySha256)}</li>`).join("");
      const present = new Set(c.markers.map((m) => m.kind));
      const key = ["entry", "exit", "fall"].filter((k) => present.has(k)).map((k) => `<span>${KEY_ICON[k]}${MARK[k]}</span>`).join("");
      card.querySelector(".pchart-notes").innerHTML = `<div class="pchart-key">${key}<span class="faint">${int(c.closes.length)} daily closes${c.reachesStart ? "" : " (the start of the window was not reached)"}</span></div>
        <p class="faint">Prices: ${c.source.kind === "first_pool" ? `daily closes of the token's first pool, <span class="addr">${esc(c.source.pool)}</span> (CoinGecko's main pool for it started after this wallet's first trade)` : "daily closes from CoinGecko's on-chain data for the token"}, in USD.${c.tradeNote ? ` Trades: ${esc(c.tradeNote)}.` : ""}</p>
        <details class="table"><summary>Table view and ${c.receipts.length} receipt${c.receipts.length === 1 ? "" : "s"}</summary><div class="av-table-wrap"><table class="av-table"><thead><tr><th>Mark</th><th>Date (UTC)</th><th class="num">Close that day</th></tr></thead><tbody>${rows || `<tr><td colspan="3">— no trade dates to mark</td></tr>`}</tbody></table></div><ol class="rc-list">${rc}</ol></details>`;
    } catch (err) {
      box.innerHTML = `<p class="faint">— Price chart not available: ${esc(err.message)}</p>`;
    }
  }
}
let resizeTimer = null;
window.addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => document.querySelectorAll("[data-chart]").forEach((c) => c._redraw?.()), 150); });

// ---------- held now ----------
async function renderHeld() {
  const out = $("#held-out");
  try {
    const d = await api("/api/held-now");
    pollDelay = 15000; polls = 0;
    const { ref, list } = receiptBook(d.receipts, "n");
    let h = `<p class="faint">From the balances of ${int(d.walletsRead)} repeat winners. Tokens worth at least ${usd(d.minHoldingUsd)} in a wallet, with pools of at least ${usd(d.minHoldingLiquidityUsd)}.</p><div class="av-rows">`;
    for (const x of d.rows) {
      h += `<div class="av-row"><div class="row-main"><b>${esc(x.symbol || short(x.mint))}</b> <span class="muted">${esc(x.name || "")}</span> <span class="faint addr">${esc(x.mint)}</span>
        <div class="kv"><span>held by <b>${x.holders.length}</b> repeat winner${x.holders.length === 1 ? "" : "s"}</span><span>together <b>${usd(x.totalValueUsd)}</b></span></div>
        <div class="kv faint">${x.holders.map((w) => `<span><a href="#/wallet/${esc(w.address)}">#${w.rank} ${esc(short(w.address))}</a> ${usd(w.valueUsd)}${ref(w.receiptIds)}</span>`).join("")}</div></div>
        <div class="row-side"><a href="#/?mint=${esc(x.mint)}">who's in now</a> · ${ext(x.sentinel, "Sentinel")}</div></div>`;
    }
    h += `</div>` + list() + asOf(d) + CG;
    out.innerHTML = h;
  } catch (err) { fail(out, err); }
}

// ---------- daily list fingerprint ----------
const canon = (v) => Array.isArray(v) ? `[${v.map(canon).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}` : JSON.stringify(v);
async function sha256hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const SITE = "https://repeat-winners-production.up.railway.app";
const SHA_CHECK = (date) => `curl -s "${SITE}/api/leaderboard?date=${date}" | sha256sum`;
const NODE_CHECK = `curl -s ${SITE}/api/leaderboard | node -e 'const c=(v)=>Array.isArray(v)?"["+v.map(c).join(",")+"]":v&&typeof v=="object"?"{"+Object.keys(v).sort().map(k=>JSON.stringify(k)+":"+c(v[k])).join(",")+"}":JSON.stringify(v);let t="";process.stdin.on("data",d=>t+=d).on("end",()=>console.log(require("crypto").createHash("sha256").update(c(JSON.parse(t))).digest("hex")))'`;
function fpStatus(r) {
  if (r.signature) return `<span class="av-tag ok">recorded</span> ${ext(r.explorerUrl, "view on Solana Explorer")}`;
  if (r.sending) return `<span class="av-tag neutral">sending</span>`;
  return `<span class="av-tag neutral">not recorded</span> <span class="faint">${esc(r.note || "")}</span>`;
}
async function renderFingerprints(out) {
  try {
    const d = await api("/api/fingerprints");
    let h = `<div class="prose"><h2>Daily list fingerprint</h2>
      <p>Once a day, after the update, the leaderboard exactly as <code>/api/leaderboard</code> serves it is written as fixed text (keys in alphabetical order, no spaces) and hashed with SHA-256. ${d.recording ? `The hash is written on Solana (${esc(d.cluster)}) with the Memo program, as <code>${esc(d.memoPrefix)}:&lt;date&gt;:&lt;hash&gt;</code>, by the wallet <span class="addr">${esc(d.recordingWallet)}</span>.` : `On a server with a recording wallet the hash is written on Solana with the Memo program, as <code>${esc(d.memoPrefix)}:&lt;date&gt;:&lt;hash&gt;</code>. This server has no recording wallet, so its fingerprints are computed and shown but not written on Solana.`} One fingerprint per date: the first list of the day.</p>
      <p>A match shows the list existed, unchanged, when that block was made. It does not show the list is right.</p>
      <h3>How to check one</h3>
      <ol><li>Fetch the exact text that was hashed: <code>/api/leaderboard?date=YYYY-MM-DD</code> (one per fingerprinted date, linked in the table). Its SHA-256, byte for byte, is the fingerprint:<pre class="code">${esc(SHA_CHECK(d.records[0]?.date ?? "YYYY-MM-DD"))}</pre></li>
      <li>Or hash the live list yourself: <code>/api/leaderboard</code> written with keys in alphabetical order and no spaces. In a terminal with Node:<pre class="code">${esc(NODE_CHECK)}</pre></li>
      <li>Open the transaction from the table and compare the memo's hash with yours. They must be identical. The family's ${ext("https://long-tail-ledger-production.up.railway.app/#/verify", "Verify page")} does this in the browser.</li></ol>
      <p><button class="av-btn" type="button" id="fp-check">Check the latest list in this browser</button> <span id="fp-result" class="faint" role="status"></span></p></div>`;
    if (!d.records.length) h += `<p class="faint">No fingerprint yet: the first one is made after the first update.</p>`;
    else h += `<div class="av-table-wrap"><table class="av-table fp-table"><thead><tr><th>Date (UTC)</th><th>SHA-256 of the list</th><th>On Solana</th></tr></thead><tbody>${d.records.map((r) => `<tr><td>${esc(r.date)}${r.listUrl ? `<br><a href="${esc(r.listUrl)}" target="_blank" rel="noopener">hashed list</a>` : ""}</td><td class="addr">${esc(r.sha256)}</td><td>${fpStatus(r)}</td></tr>`).join("")}</tbody></table></div>`;
    out.innerHTML = h;
    $("#fp-check", out)?.addEventListener("click", async () => {
      const res = $("#fp-result", out);
      res.textContent = "Hashing…";
      try {
        // The kept text of the latest fingerprint when there is one (hashed byte for byte), else the live list made canonical here.
        const kept = d.records.find((r) => r.listUrl);
        let hash, date;
        if (kept) {
          hash = await sha256hex(await fetch(kept.listUrl).then((r) => r.text()));
          date = kept.date;
        } else {
          const list = await fetch("/api/leaderboard").then((r) => r.json());
          hash = await sha256hex(canon(list));
          date = list.generatedAt ? new Date(list.generatedAt).toISOString().slice(0, 10) : null;
        }
        const rec = d.records.find((r) => r.date === date);
        if (!rec) res.textContent = `SHA-256 ${hash}. No fingerprint for ${date ?? "this list"} yet.`;
        else if (rec.sha256 === hash) res.textContent = `SHA-256 ${hash}: matches the fingerprint of ${date}.`;
        else res.textContent = `SHA-256 ${hash}: differs from the fingerprint of ${date}. The list was rebuilt later that day (only the first list of a date is fingerprinted), or it changed.`;
      } catch (e) { res.textContent = "Could not hash the list in this browser."; }
    });
  } catch (err) {
    out.innerHTML = "";
  }
}
async function fingerprintLine(el) {
  try {
    const d = await api("/api/fingerprints");
    const r = d.records[0];
    if (!r) return;
    el.innerHTML = `<p class="faint">List fingerprint ${esc(r.date)}: SHA-256 <span class="addr">${esc(r.sha256.slice(0, 16))}…</span> · ${r.signature ? `${ext(r.explorerUrl, "recorded on Solana")}` : "computed, not recorded on Solana"} · <a href="#/about">how to check it</a></p>`;
  } catch { /* the line is optional */ }
}

// ---------- how it works ----------
async function renderAbout() {
  const out = $("#about-out");
  try {
    const d = await api("/api/method");
    const { ref, list } = receiptBook(d.receipts, "m");
    const p = d.params, I = p.infra, B = p.behaviour, c = d.counts, tr = d.trackRecord;
    let h = `<div class="prose">
      <h2>What it does</h2>
      <p>Once a day Repeat Winners reads CoinGecko's top-trader lists (up to 50 wallets each) for ${int(c.tokens)} Solana meme tokens: the largest by market cap and by trading volume in CoinGecko's Solana meme category, plus a list of celebrity coins${ref([...Object.keys(d.receipts)].slice(0, 3))}. A wallet "won" on a token when its realized profit there was more than $${int(p.minProfitUsd)}. Wallets that won on ${p.minWinningTokens} or more different tokens are candidates: ${int(c.candidates)} in this update, out of ${int(c.distinctWallets)} wallets in the lists.</p>
      <h2>Infrastructure is set aside first</h2>
      <p>Pools, routers, exchanges, programs, market makers and bots show up as "winners". Before anyone is called a repeat winner, a wallet is set aside when:</p>
      <ul><li><b>A.</b> CoinGecko's record shows more than ${int(I.maxTokensTraded)} different tokens traded (${int(d.infraCounts.tokens_traded)} wallets).</li>
      <li><b>B.</b> CoinGecko labels it a pool, exchange, router, program, market maker or similar (${int(d.infraCounts.coingecko_label)}).</li>
      <li><b>C.</b> It trades both ways continuously: at least ${int(I.twoWayMinEach)} buys and ${int(I.twoWayMinEach)} sells on more than ${pctOf(I.twoWayShare)} of the tokens where it is a top trader, or more than ${int(I.maxWinTrades)} buys and sells on its winning tokens (${int(d.infraCounts.two_way_trading)}).</li></ul>
      <p>${int(c.infrastructure)} candidates were set aside, leaving ${int(c.repeatWinners)} repeat winners. The top 50 before and after the filter were also checked by hand; the notes are in <a href="https://github.com/Chadjective/repeat-winners/blob/main/data/hand-check.md" target="_blank" rel="noopener">data/hand-check.md</a>.</p>
      <h2>Behaviour labels</h2>
      <p>Labels describe trading behaviour only, and show their counts, in the form "early entrant: N of M tokens". Trades are read for up to ${B.maxTokensPerWallet} of each wallet's tokens (largest results first), from the token's first pool forward in 30-day windows. A token is counted only when its trade data is complete; skipped tokens and the reason are shown on each wallet page. A label is given when it holds on more than half of the counted tokens and at least ${B.minTokens} were counted.</p>
      <ul><li><b>Early entrant</b>: first buy within ${B.earlyEntryHours} hours of the token's first pool (${int(d.labelCounts.early_entrant)} wallets).</li>
      <li><b>Early exiter</b>: on tokens whose daily price later closed ${pctOf(B.fallShare)} or more below its highest close since the wallet's first trade, sold at least ${pctOf(B.exitShare)} of what it had bought before that day (${int(d.labelCounts.early_exiter)}).</li>
      <li><b>Consistent winner</b>: positive realized profit on more than half the tokens it closed, from CoinGecko's full wallet record (${int(d.labelCounts.consistent_winner)}).</li></ul>
      <h2>"Possible insider" markers</h2>
      <p>A wallet gets the marker only when an explicit rule fires on public on-chain data. Next to it, the page states the rule and the facts that triggered it, with receipts. It is not an accusation or a finding of wrongdoing.</p>
      <ul>${Object.entries(d.rules).map(([k, v]) => `<li>${esc(v)} (${int(d.flagCounts[k])} wallets)</li>`).join("")}</ul>
      <p>${int(d.flagCounts.any)} repeat winners carry at least one marker.</p>
      <h2>Who's in (the token check)</h2>
      <p>For a token you paste, the server makes three live CoinGecko requests (the token's top traders, its trades in the last 24 hours, its pools) and matches them against the stored list and the holdings read at the last update. For the first six matched wallets by rank it reads that wallet's trades in the token for the last 7 days (one request each) and, when the daily scan did not already measure the entry, the first 30 days after the first pool (one more). Results are kept for five minutes.</p>
    </div>`;
    h += trackRecordCallout(tr);
    if (tr) h += `<div class="prose"><p class="faint">${esc(tr.method)} ${esc(tr.limits)} Sample: ${int(tr.sample.pairs)} wallet-token pairs, ${int(tr.sample.pairsUsed)} used${Object.keys(tr.sample.skipped).length ? ` (${Object.entries(tr.sample.skipped).map(([k, v]) => `${int(v)} ${esc(k)}`).join("; ")})` : ""}. Run on ${esc(tr.asOf)} against the list of ${day(tr.listAsOf)}: ${int(tr.calls)} requests, ${int(tr.durationSec)} s.</p></div>`;
    h += `<div class="prose"><h2>Limits</h2><ul>
      <li><b>Survivorship bias.</b> Only tokens that are large today, or celebrity coins, are scanned. Wallets that won on tokens that have since died are missed, and the wins shown are the ones that happened on survivors.</li>
      <li><b>Capped lists.</b> CoinGecko's top-trader list holds at most 50 wallets per token. A wallet that won on a token but was not in its top 50 does not get the win counted.</li>
      <li><b>Zero-cost transfers.</b> CoinGecko counts tokens received by transfer at zero cost, so profit on them is overstated. The zero-cost marker states this case openly.</li>
      <li><b>Partial trade history.</b> Tokens with too many trades to read in full are skipped for labels, never guessed.</li>
      <li><b>Identity.</b> Nothing here says who owns a wallet; one person can use many wallets and one wallet can serve many people.</li>
      <li>Not financial advice. Nothing here says to buy or sell anything.</li></ul>
      <h2>If you'd copied them</h2>
      <p>What following these wallets a few minutes, an hour or a day late would have made, against their own result and holding SOL: <a href="#/copy">If you copied them</a>.</p>
      <h2>Ask for a correction</h2>
      <p>If you think a wallet is shown wrongly (it is infrastructure, a label or marker misreads its trades, or a figure is off), open an issue at <a href="https://github.com/Chadjective/repeat-winners/issues" target="_blank" rel="noopener">github.com/Chadjective/repeat-winners</a>. Corrections are reviewed on request, in line with AVOID.NET's right-of-reply practice.</p>
      <h2>This update</h2>
      <p>${int(d.run.calls)} CoinGecko requests in ${int(d.run.durationSec)} s, ${int(d.run.tokensScanned)} tokens scanned${d.tokensFailed.length ? `, ${d.tokensFailed.length} without a top-trader list` : ""}${d.budgetReached ? "; the request budget was reached, so some steps were cut short" : ""}.</p></div>`;
    h += `<div class="av-table-wrap"><table class="av-table"><thead><tr><th>CoinGecko endpoint</th><th class="num">Requests</th></tr></thead><tbody>${Object.entries(d.callsByEndpoint).sort((a, b) => b[1] - a[1]).map(([k, v]) => `<tr><td class="addr">${esc(k)}</td><td class="num">${int(v)}</td></tr>`).join("")}</tbody></table></div>`;
    h += `<h2>Tokens scanned</h2><div class="av-table-wrap"><table class="av-table"><thead><tr><th>Token</th><th>Why</th><th class="num">Market cap</th></tr></thead><tbody>${d.universe.map((u) => `<tr><td>${esc(u.symbol)} <span class="faint">${esc(u.name)}</span></td><td>${esc(u.picked.join(", ").replace(/_/g, " "))}</td><td class="num">${usd(u.marketCapUsd)}${ref(u.receiptId)}</td></tr>`).join("")}</tbody></table></div>`;
    h += `<div class="prose"><h2>Related</h2><p>${ext("https://avoid-sentinel-production.up.railway.app/", "AVOID Sentinel")} (token risk briefs) · ${ext("https://wallet-hindsight-production.up.railway.app/", "Wallet Hindsight")} (what a wallet's trades would be worth had it held) · ${ext("https://long-tail-ledger-production.up.railway.app/", "Long Tail Ledger")} (what happened to Solana meme tokens) · ${ext("https://avoid.net", "AVOID.NET")}. Source: ${ext("https://github.com/Chadjective/repeat-winners", "github.com/Chadjective/repeat-winners")} (MIT). JSON for other tools: <code>GET /api/token/&lt;mint&gt;</code>.</p></div>`;
    h += `<div id="fp-out"></div>`;
    h += list() + asOf(d) + CG;
    out.innerHTML = h;
    renderFingerprints($("#fp-out"));
  } catch (err) { fail(out, err); }
}

// ---------- if you'd copied them ----------
const sPct = (x) => {
  if (x === null || x === undefined || !Number.isFinite(x)) return "—";
  const v = x * 100;
  const r = Math.abs(v) >= 10 ? Math.round(v) : Math.round(v * 10) / 10;
  return (r > 0 ? "+" : r < 0 ? "−" : "") + Math.abs(r) + "%";
};
const MISS = { no_price: "no price at the delayed time", not_yet: "delayed time still in the future", no_trade_price: "the wallet's own trade had no USD value", no_latest_price: "no latest price for a position still held" };
function copyStat(cap, s, note) {
  return `<div class="av-stat"><div class="cap">${esc(cap)}</div><div class="num">${sPct(s.medianReturn)}</div><div class="faint">median per buy · total ${sPct(s.totalReturn)}${note ? ` · ${note}` : ""}</div></div>`;
}
async function renderCopy() {
  const out = $("#copy-out");
  try {
    const r = await fetch("/api/copy-check");
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { out.innerHTML = `<div class="av-callout"><p class="muted">${esc(d.error || "No result yet.")}</p></div>` + CG; return; }
    let h = `<div class="av-callout info copy-answer"><div class="av-label">The answer</div><p class="copy-sentence">${esc(d.sentence)}</p>
      <p class="faint">$${int(d.params.stakeUsd)} per copied buy. Median and total return per copied buy; "their own" is the same $${int(d.params.stakeUsd)}-per-buy rule at the prices the wallets actually got. Fees and slippage ignored except in the 2% row. Not a forecast, not advice.</p></div>`;
    if (!d.current) h += `<p class="faint">This result is for the list of ${day(d.listGeneratedAt)}; the check for the latest list ${d.running ? "is running now" : "runs after each update"}.</p>`;
    for (const row of d.rows) {
      const ex = Object.entries(row.excluded || {}).filter(([, v]) => v).map(([k, v]) => `${int(v)} ${esc(MISS[k] ?? k)}`).join("; ");
      h += `<div class="av-card copy-card"><div class="section-head"><h2>${esc(row.label[0].toUpperCase() + row.label.slice(1))}</h2><span class="faint">${int(row.counted)} of ${int(row.copiedBuys)} copied buys counted · ${int(row.wallets)} wallets · ${int(row.tokens)} tokens</span></div>
        <div class="av-stats">${copyStat("Copying", row.copy, `${pctOf(row.copy.shareMadeMoney)} made money`)}${copyStat("Copying, 2% cost", row.copyWithCost, `${pctOf(row.copyWithCost.shareMadeMoney)} made money`)}${copyStat("Their own", row.own, `${pctOf(row.own.shareMadeMoney)} made money`)}${copyStat("Holding SOL", row.sol, `${pctOf(row.sol.shareMadeMoney)} made money`)}</div>
        <p class="faint">${ex ? `Left out: ${ex}. ` : "Nothing left out. "}${row.stillOpen ? `${int(row.stillOpen)} counted buys were still partly held at the end and are valued at the token's latest price.` : "No counted buy was still held at the end."}</p></div>`;
    }
    const sk = Object.entries(d.sample.skipped || {}).map(([k, v]) => `${int(v)} ${esc(k)}`).join("; ");
    h += `<div class="prose"><h2>Method</h2><ul>${d.method.map((m) => `<li>${esc(m)}</li>`).join("")}</ul>
      <h2>Limits</h2><ul>${d.limits.map((m) => `<li>${esc(m)}</li>`).join("")}</ul>
      <h2>This run</h2><p>${int(d.sample.pairsUsed)} wallet-token pairs counted (${int(d.sample.wallets)} wallets, ${int(d.sample.tokens)} tokens) out of ${int(d.sample.eligiblePairs)} eligible; ${int(d.sample.tried)} drawn${sk ? `, of which skipped: ${sk}` : ""}. Run ${when(d.asOf)} on the list of ${day(d.listGeneratedAt)}: ${int(d.calls)} CoinGecko requests in ${int(d.durationSec)} s. Only these aggregates are kept; no prices or trades are stored.</p></div>`;
    h += `<div class="av-table-wrap"><table class="av-table"><thead><tr><th>CoinGecko endpoint</th><th class="num">Requests</th></tr></thead><tbody>${Object.entries(d.callsByEndpoint).sort((a, b) => b[1] - a[1]).map(([k, v]) => `<tr><td class="addr">${esc(k)}</td><td class="num">${int(v)}</td></tr>`).join("")}</tbody></table></div>`;
    h += `<details class="receipts"><summary>Receipt: the ${int(d.responses.count)} distinct CoinGecko responses behind these figures</summary><ol><li>SHA-256 over the sorted SHA-256 of every response used: <span class="addr">${esc(d.responses.digest)}</span>. The responses themselves are deleted when the run ends (CoinGecko's 24-hour limit on stored data).</li></ol></details>`;
    h += `<p class="faint">JSON: <code>GET /api/copy-check</code>. <a href="#/about">How the list is built</a>.</p>` + CG;
    out.innerHTML = h;
  } catch (err) { fail(out, err); }
}

// ---------- since we published it ----------
const GT = (m) => `https://www.geckoterminal.com/solana/tokens/${encodeURIComponent(m)}`;
const signed = (x) => (x === null || x === undefined ? "—" : (x > 0 ? "+" : x < 0 ? "−" : "") + Math.abs(x * 100).toFixed(Math.abs(x) < 0.1 ? 1 : 0) + "%");
async function renderSince() {
  const out = $("#since-out");
  try {
    const r = await fetch("/api/since-published");
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { out.innerHTML = `<div class="av-callout"><p class="muted">${esc(d.error || "No result yet.")}</p></div>` + CG; return; }
    const H = d.headline;
    const verdict = H.picks === 0 ? "No pick is old enough to judge yet."
      : `Across ${int(H.picks)} picks by ${int(H.wallets)} wallets, the median token is ${signed(H.medianChange)} since the wallet bought it; holding SOL over the same spans, ${signed(H.medianSol)}. ${int(H.beatSol)} of ${int(H.withSol)} beat SOL.`;
    let h = `<div class="av-callout info copy-answer"><div class="av-label">So far</div><p class="copy-sentence">${esc(verdict)}</p>
      <p class="faint">Picks at least ${int(d.params.minAgeHours)} hours old, marked at today's price. Measured from ${esc(day(d.lists[0]?.publishedAt))}; it grows by one list a day, and small samples swing. Not a forecast, not advice.</p></div>`;
    if (H.picks) h += `<div class="av-stats">
      <div class="av-stat"><div class="num">${signed(H.medianChange)}</div><div class="cap">median pick</div></div>
      <div class="av-stat"><div class="num">${signed(H.meanChange)}</div><div class="cap">average pick (equal stakes)</div></div>
      <div class="av-stat"><div class="num">${signed(H.medianSol)}</div><div class="cap">SOL over the same spans</div></div>
      <div class="av-stat"><div class="num">${int(H.up)} / ${int(H.picks)}</div><div class="cap">picks up · ${int(H.doubled)} doubled · ${int(H.halved)} halved</div></div>
    </div>`;
    h += `<div class="prose"><h2>Lists on Solana</h2></div><div class="av-table-wrap"><table class="av-table"><thead><tr><th>List</th><th>Recorded on Solana</th><th class="num">Wallets first named</th><th class="num">Picks</th><th class="num">Median</th><th class="num">SOL</th></tr></thead><tbody>`;
    for (const l of d.lists) {
      const b = d.byList.find((x) => x.date === l.date) ?? {};
      h += `<tr><td>${esc(l.date)} · <a href="/api/leaderboard?date=${esc(l.date)}">list</a></td><td>${l.signature ? ext(`https://explorer.solana.com/tx/${l.signature}`, esc(when(l.publishedAt))) : esc(when(l.publishedAt))}</td><td class="num">${int(l.wallets)}</td><td class="num">${int(b.picks)}</td><td class="num">${signed(b.medianChange)}</td><td class="num">${signed(b.medianSol)}</td></tr>`;
    }
    h += `</tbody></table></div>`;
    if ((d.byWallet ?? []).length) {
      h += `<div class="prose"><h2>By wallet</h2><p class="faint">A few busy wallets can make most of the picks.</p></div><div class="av-table-wrap"><table class="av-table"><thead><tr><th>Wallet</th><th class="num">Picks</th><th class="num">Median</th><th class="num">Beat SOL</th></tr></thead><tbody>`;
      for (const w of d.byWallet) h += `<tr><td class="addr"><a href="#/wallet/${esc(w.wallet)}">${esc(short(w.wallet))}</a></td><td class="num">${int(w.picks)}</td><td class="num">${signed(w.medianChange)}</td><td class="num">${int(w.beatSol)} of ${int(w.withSol)}</td></tr>`;
      h += `</tbody></table></div>`;
    }
    h += `<details class="receipts"><summary>Every pick (${int(d.picks.length)}, newest first)</summary><div class="av-table-wrap"><table class="av-table"><thead><tr><th>Bought</th><th>Wallet</th><th>Token</th><th class="num">Since</th><th class="num">SOL</th><th>Wallet sold since?</th></tr></thead><tbody>`;
    for (const p of d.picks) h += `<tr${p.ageHours < d.params.minAgeHours ? ` class="faint"` : ""}><td>${esc(when(p.boughtAt))}${p.ageHours < d.params.minAgeHours ? " · too new" : ""}</td><td class="addr">${esc(short(p.wallet))}</td><td class="addr">${ext(GT(p.token), esc(short(p.token)))}</td><td class="num">${signed(p.change)}</td><td class="num">${signed(p.solChange)}</td><td>${p.walletSoldSince ? "yes" : "no"}</td></tr>`;
    h += `</tbody></table></div></details>`;
    h += `<div class="prose"><h2>Method</h2><ul>${d.method.map((m) => `<li>${esc(m)}</li>`).join("")}</ul><h2>Limits</h2><ul>${d.limits.map((m) => `<li>${esc(m)}</li>`).join("")}</ul>
      <h2>This run</h2><p>${esc(when(d.asOf))}: ${int(d.walletsRead)} of ${int(d.walletsTracked)} wallets read (${int(d.walletsActive)} traded since publication${d.walletsIncomplete ? `; ${int(d.walletsIncomplete)} too busy to read in full` : ""}), ${int(d.calls)} CoinGecko requests. ${d.noPriceNow ? `${int(d.noPriceNow)} picks had no price today and are left out of the figures. ` : ""}Only percentage changes are kept; no prices or trades are stored.</p></div>`;
    h += `<p class="faint">JSON: <code>GET /api/since-published</code>. Compare: <a href="#/copy">if you'd copied them</a> (looks back, a follower's delay).</p>` + CG;
    out.innerHTML = h;
  } catch (err) { fail(out, err); }
}

// ---------- router ----------
function route() {
  const [path, query] = location.hash.replace(/^#/, "").split("?");
  const m = (path || "/").match(/^\/wallet\/([^/]+)$/);
  const view = m ? "wallet" : { "/leaderboard": "board", "/held": "held", "/about": "about", "/copy": "copy", "/since": "since" }[path] ?? "check";
  document.querySelectorAll("[data-view]").forEach((s) => (s.hidden = s.dataset.view !== view));
  document.querySelectorAll(".av-nav a").forEach((a) => a.classList.toggle("active", a.dataset.route === view || (view === "wallet" && a.dataset.route === "board")));
  if (view === "check") {
    loadExamples();
    const mint = new URLSearchParams(query || "").get("mint");
    if (mint && ADDRESS.test(mint)) renderCheck(mint);
    else if (!mint) $("#check-out").innerHTML = "";
  }
  if (view === "board") renderBoard();
  if (view === "wallet") renderWallet(decodeURIComponent(m[1]));
  if (view === "held") renderHeld();
  if (view === "about") renderAbout();
  if (view === "copy") renderCopy();
  if (view === "since") renderSince();
}
window.addEventListener("hashchange", () => { route(); window.scrollTo(0, 0); });
route();
