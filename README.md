# Repeat Winners

**Who's in this token?** Paste a Solana token address and see which *repeat winners* (wallets that took profit on several different meme tokens) hold it or traded it, how early they got in, and whether they bought or sold in the last 24 hours and 7 days. Behind it sits a daily list of those wallets with their full record (losses included), what they hold, behaviour labels with counts, and rule-based "Possible insider" markers. Every figure links to the CoinGecko response it came from (endpoint, time fetched, sha256).

Part of the [AVOID.NET](https://avoid.net) family with [Sentinel](https://avoid-sentinel-production.up.railway.app/), [Wallet Hindsight](https://wallet-hindsight-production.up.railway.app/) and [Long Tail Ledger](https://long-tail-ledger-production.up.railway.app/).

## Why it matters for the Trading track

Meme-token traders watch "smart money", but most lists of smart wallets are full of pools, routers and bots, show only the wins, and give no way to check a figure. Repeat Winners:

- sets infrastructure aside by explicit rules before calling anyone a repeat winner, and publishes a hand check of the top 50 ([data/hand-check.md](data/hand-check.md));
- shows each wallet's whole record from CoinGecko, not just its best trades;
- labels behaviour only with counts traceable to trades ("early entrant: 3 of 4 tokens"), counting only tokens with complete trade data and saying how many were skipped and why;
- tests its own premise on past collapses (the track-record test below) and shows the result next to every token check;
- links each token to Sentinel's risk brief and Jupiter's own swap page (no fee, no custody, no advice).

## Pages

- `#/` **Who's in**: the token check (home). Also "Check my holdings" with Phantom (read-only: asks for the public address, never a signature).
- `#/leaderboard`: repeat winners, plus a tab of the wallets set aside as infrastructure and why.
- `#/wallet/<address>`: one wallet: labels with counts and skips, markers with rule and facts, per-token entry and exit, wins, losses, holdings.
- `#/held`: tokens held by the most repeat winners.
- `#/about`: method, rules, track record, limits, request counts, and how to ask for a correction.

## API

| Route | What | Live CoinGecko requests |
|---|---|---|
| `GET /api/token/<mint>` (or `?mint=`) | Who's in: matched repeat winners, entry, net flow 24h/7d, labels, markers, track-record summary, receipts. Meant for Sentinel to read too. | 3 for the token, then up to 2 per wallet for the first 6 matched wallets; kept 5 minutes |
| `GET /api/holdings?wallet=` | A wallet's largest holdings and how many repeat winners hold each | 1 |
| `GET /api/leaderboard`, `/api/held-now`, `/api/method`, `/api/examples`, `/api/wallet?address=` | Views of the daily result | 0 |
| `GET /api/track-record` | The track-record test result | 0 |
| `GET /api/status`, `/api/health` | Update progress and freshness | 0 |

Measured locally on the update of 2026-12-03: token checks took 5 to 7 live requests and 2 to 7 seconds (STONK: 7 requests, 6.8 s; TRUMP: 6, 2.0 s; PENGU: 5, 2.1 s). Limits: 120 API requests per minute per IP, 30 fresh token checks and 10 holdings reads per hour per IP; bad addresses are refused with 400.

## Method

Once a day (and on start if the stored result is missing or older than 24 hours):

1. **Universe**: Solana meme tokens from CoinGecko's `solana-meme-coins` category, the largest by market cap then by volume, plus 13 celebrity coins (`data/celebrity-coins.json`), mapped to Solana mints with the coin list.
2. **Top traders** of each token (up to 50 wallets each). A *win* is realized profit over $1,000 on a token. Wallets with wins on 3+ tokens are *candidates*.
3. **Infrastructure filter**: set aside when (A) CoinGecko's record shows more than 1,000 tokens traded, (B) CoinGecko labels it a pool, exchange, router, program, market maker or similar, or (C) it trades both ways continuously (100+ buys and 100+ sells on more than half of the tokens where it is a top trader, or more than 10,000 buys and sells on its winning tokens).
4. **Record and holdings** for the remaining wallets (wallet PnL and balances). Holdings below $50 or in tokens whose pools hold less than $10,000 are left out (airdrop spam).
5. **Trades**: for up to 8 tokens per wallet, its trades from the token's first pool forward in 30-day windows, plus daily prices. These give the labels:
   - *Early entrant*: first buy within 24 hours of the first pool.
   - *Early exiter*: sold at least half of what it bought before the day the price first closed 50% below its highest close since the wallet's first trade.
   - *Consistent winner*: positive realized profit on most tokens it closed.
   A label is given when it holds on more than half the counted tokens, with at least 3 counted.
6. **"Possible insider" markers** by explicit rules: zero-cost receipt (CoinGecko's average buy price $0) on 2+ winning tokens; first buy within 60 minutes of the first pool on 2+ winning tokens; CoinGecko's own label mentions an insider, sniper, developer, creator, team or bundler role. Each marker is shown with the sentence "Flagged automatically by rule: … Facts: … This is a rule applied to public on-chain data, not an accusation or a finding of wrongdoing."

The run is resumable (state and a run cache under the data directory, deleted after success) and capped at 6,000 requests.

### This update (2026-12-03, clean run)

From `data/results.json` of that run: 1,112 CoinGecko requests in 171 s. 160 tokens (3 without a top-trader list), 7,800 top-trader lines, 6,163 distinct wallets, 194 candidates. 138 set aside as infrastructure (two-way trading 110, more than 1,000 tokens 28, CoinGecko label 0), leaving **56 repeat winners**. Markers: zero-cost 27, early entry 4, CoinGecko label 0; 31 wallets carry at least one. Labels given: early entrant 6, early exiter 18, consistent winner 48. In the hand check, 46 of the top 50 candidates were set aside by rule.

Requests by endpoint: top_traders 160, wallet trades 588, wallet pnl 129, wallet balances 57, token pools 87, market_chart 87, coins/markets 3, coins/list 1.

### Track-record test

`scripts/track-record.ts` takes Long Tail Ledger's seeded random sample of 300 Solana meme tokens that collapsed, finds repeat winners in each token's top traders, reads their trades from the first pool to a week after the collapse, and asks: how often did a day on which they sold come before a 50% fall within 7 days, compared with days they bought and all days of the same tokens?

Result (`data/track-record.json`, aggregate counts only): repeat winners were top traders on 57 of the 300 tokens (76 wallet-token pairs, 75 used). 182 of 1,310 selling days were followed by a 50% fall (13.9%), against 7 of 109 buying days (6.4%) and 4,083 of 98,970 days overall (4.1%). Part of this comes from how the list is built: wallets are picked because they took profit, which on a token that later collapses means selling before its fall. It describes the past and is not a forecast. The first run of the test made 704 requests in 111 s; it reads prices from the Ledger's local response cache when that cache is under 24 hours old (read-only, never copied here).

## Limits

- **Survivorship bias**: only tokens that are large today, plus celebrity coins, are scanned. Wins on tokens that have since died are missed.
- **Capped lists**: top-trader lists hold at most 50 wallets per token.
- **Zero-cost transfers**: CoinGecko counts tokens received by transfer at zero cost, which overstates profit. Many of the top repeat winners received tokens at $0 and sold them; the zero-cost marker says so.
- **Partial history**: tokens with too many trades to read in full are skipped for labels, never guessed.
- **Identity**: nothing here says who owns a wallet.
- Not financial advice; nothing here says to buy or sell.

Corrections: open an issue on this repository. They are reviewed on request, in line with AVOID.NET's right-of-reply practice.

## CoinGecko endpoints used

- `/coins/markets` (category `solana-meme-coins`), `/coins/list?include_platform=true`, `/coins/{id}/market_chart` (daily prices)
- `/onchain/networks/solana/tokens/{token}/top_traders`
- `/onchain/networks/solana/tokens/{token}/pools`
- `/onchain/networks/solana/tokens/{token}/trades`
- `/onchain/wallets/{wallet}/pnl`, `/onchain/wallets/{wallet}/balances`
- `/onchain/networks/solana/wallets/{wallet}/trades`

## Run it

Node 22.

```bash
npm ci
COINGECKO_PRO_API_KEY=... npm start     # server on PORT (default 3000); first update starts on its own
npm run pipeline                         # one update from the command line (-- --small for a quick check)
npx tsx scripts/hand-check.ts            # rewrite data/hand-check.md from the latest result
npx tsx scripts/track-record.ts ../long-tail-ledger 300
npm test && npm run typecheck
```

Settings: `PORT`, `COINGECKO_PRO_API_KEY`, `REPEAT_WINNERS_DATA_DIR` (default `./data`; use a persistent volume such as `/data`). Results and caches stay in that directory and are never committed; anything older than 24 hours is refreshed or discarded.

`engine/` is the shared data engine copied from AVOID Sentinel (`engine/VERSION`), unchanged.

## Attribution and licence

Data provided by [CoinGecko](https://www.coingecko.com/en/api). MIT licence (`LICENSE`).
