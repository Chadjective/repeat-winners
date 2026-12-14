# Repeat Winners

*They grip, then peel off clean.* Gecko toes hold on with millions of tiny hairs and let go in milliseconds, leaving nothing behind. Repeat winners trade the same way: in, take profit, out, on token after token.

**Who's in this token?** Paste a Solana token address and see which *repeat winners* (wallets that took profit on several different meme tokens) hold it or traded it, how early they got in, and whether they bought or sold in the last 24 hours and 7 days. Behind it sits a daily list of those wallets with their full record (losses included), what they hold, behaviour labels with counts, and rule-based "Possible insider" markers. Every figure links to the CoinGecko response it came from (endpoint, time fetched, sha256).

Part of the [AVOID.NET](https://avoid.net) family with [Sentinel](https://avoid-sentinel-production.up.railway.app/), [Wallet Hindsight](https://wallet-hindsight-production.up.railway.app/) and [Long Tail Ledger](https://long-tail-ledger-production.up.railway.app/).

**Live: https://repeat-winners-production.up.railway.app/** · Screenshots from the live site, 4 December 2026 (dark theme).

![Who's in this token: repeat winners holding or trading it, with their markers](docs/images/rw-check.png)
*Who's in this token: repeat winners holding or trading it, with their markers.*

<img src="docs/images/rw-wallet.png" width="49%" alt="A wallet's full record, losses included, and the rule behind each marker"> <img src="docs/images/rw-copy.png" width="49%" alt="If you'd copied them: the same trades 5 minutes, 1 hour and 1 day late">

*Left: a wallet's full record, losses included, and the rule behind each marker. Right: if you'd copied them: the same trades 5 minutes, 1 hour and 1 day late.*

## Built for this hackathon

A new project, entered in the **Trading** track only. All of the code in this repository was written for CoinGecko's Long Tail hackathon, starting on 3 December 2026 (see the commit history). It uses no data from [AVOID.NET](https://avoid.net), an existing crypto risk index; it only shares its name and its colour and font settings, copied into the shared style file (`avoid-theme.css`). It shares a small data library (`engine/`, written on 3 December) and the visual style with the other AVOID.NET family entries, each a separate product in a different track: AVOID Sentinel (AI Agents), Long Tail Ledger (Analytics), Wallet Hindsight (Consumer) and Repeat Winners (Trading).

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
- `#/wallet/<address>`: one wallet: labels with counts and skips, markers with rule and facts, per-token entry and exit, a daily price chart for up to 4 of its largest calls with its first buy and last sell marked, wins, losses, holdings.
- `#/held`: tokens held by the most repeat winners.
- `#/copy`: **If you copied them**: what following these wallets 5 minutes, an hour or a day late would have made, against their own result and holding SOL.
- `#/since`: **Since we published it**: a forward-only test. From the moment each wallet's first list was confirmed on Solana, every token it went on to buy, against its price in that buy and against holding SOL over the same time.
- `#/about`: method, rules, track record, limits, request counts, the daily list fingerprints and how to check one, and how to ask for a correction.

## API

| Route | What | Live CoinGecko requests |
|---|---|---|
| `GET /api/token/<mint>` (or `?mint=`) | Who's in: matched repeat winners, entry, net flow 24h/7d, labels, markers, track-record summary, receipts. Meant for Sentinel to read too. | 3 for the token, then up to 2 per wallet for the first 6 matched wallets; kept 5 minutes |
| `GET /api/holdings?wallet=` | A wallet's largest holdings and how many repeat winners hold each | 1 |
| `GET /api/leaderboard`, `/api/held-now`, `/api/method`, `/api/examples`, `/api/wallet?address=` | Views of the daily result | 0 |
| `GET /api/chart?wallet=&mint=` | Daily price of one of a wallet's charted calls, with its first buy, last sell and 50% fall marked, and receipts | 1 to 3 per source (about 180 days per request); kept an hour and shared by every wallet that traded the token |
| `GET /api/fingerprints` | The daily list fingerprints (date, SHA-256, Solana signature or null, explorer link) and today's hash | 0 |
| `GET /api/track-record` | The track-record test result | 0 |
| `GET /api/copy-check` | "If you'd copied them": aggregates per delay, method, limits, sample, request counts | 0 (the job runs after each update; see below) |
| `GET /api/since-published` | "Since we published it": headline, by list, by wallet, every pick (percentage changes only), method, limits | 0 (the job runs once a day; see below) |
| `GET /api/leaderboard?date=YYYY-MM-DD` | The exact text hashed for that date's fingerprint (see Verifying records) | 0 |
| `GET /api/status`, `/api/health` | Update progress and freshness | 0 |

Measured locally on the update of 2026-12-03: token checks took 5 to 7 live requests and 2 to 7 seconds (STONK: 7 requests, 6.8 s; TRUMP: 6, 2.0 s; PENGU: 5, 2.1 s). Measured locally on the update below: the four charts of wallet #7 used 9 OHLCV responses (2 to 3 per chart; two of the four needed the token's first pool, see Method). Limits: 120 API requests per minute per IP, 30 fresh token checks, 60 fresh charts and 10 holdings reads per hour per IP; bad addresses are refused with 400.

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

From `data/results.json` of that run (finished 22:29 UTC): 1,122 CoinGecko requests in 173 s. 160 tokens (3 without a top-trader list), 7,800 top-trader lines, 6,172 distinct wallets, 193 candidates. 138 set aside as infrastructure (two-way trading 109, more than 1,000 tokens 29, CoinGecko label 0), leaving **55 repeat winners**. Markers: zero-cost 27, early entry 4, CoinGecko label 0; 31 wallets carry at least one. Labels given: early entrant 6, early exiter 18, consistent winner 47. In the hand check, 46 of the top 50 candidates were set aside by rule. 52 of the 55 wallets have at least one call with a trade date to chart (166 charts over 74 different tokens).

Requests by endpoint: top_traders 160, wallet trades 601, wallet pnl 128, wallet balances 56, token pools 85, market_chart 88, coins/markets 3, coins/list 1.

### Price charts (wallet page)

For up to 4 of a wallet's largest calls (the tokens its trades were read for, largest realized result first), the wallet page draws the token's daily closing price in USD from CoinGecko's on-chain OHLCV, from 14 days before the wallet's first trade (never before the first pool) to 180 days after its last sell (never past today). Marked with UTC dates: the **first buy** and **last sell** found in the trades read, and the day the price first **closed 50% below its peak** (the only mark in colour). When the wallet bought nothing (tokens arrived by transfer) there is no entry mark, and the chart says so; when its trades could not be read in full, the chart says up to which date.

CoinGecko's token OHLCV follows the token's main pool. When that pool started after the wallet's first trade, the chart reads the token's first pool instead and names it. Each request returns about 180 days, so a chart takes 1 to 3 requests per source; responses are cached for an hour and shared across wallets, and charts load one at a time.

### Daily list fingerprint (Solana)

Once a day, after the data run, the leaderboard exactly as `/api/leaderboard` serves it is written as canonical JSON (object keys sorted, no whitespace) and hashed with SHA-256. With a recording wallet set, the hash is recorded on Solana with the SPL Memo program (v2, `MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`) as

```
repeat-winners:v1:<YYYY-MM-DD>:<sha256>
```

The date is the UTC day the update finished; only the first list of a date is fingerprinted. Records (date, hash, signature or null) are kept in `fingerprints.json` in the data directory and shown on the How it works page with an explorer link, and on the leaderboard.

At most one transaction per date, across restarts: the transaction is signed first and its signature saved before it is sent. After a restart, a saved signature is looked up on chain; a new transaction is sent only when the old one is not on chain and its blockhash has expired, so it can never land. With `RECORDING_WALLET_SECRET` unset, fingerprints are computed and shown but nothing is sent, and the app runs as normal.

How to check one: see [Verifying records](#verifying-records).

### If you'd copied them

`src/copyCheck.ts` (arithmetic) and `src/copyRun.ts` (the job) answer: had someone copied the repeat winners' trades, buying N after each of their buys and selling the same share N after each of their sells, what would they have made, for N = 5 minutes, 1 hour and 1 day, against the wallets' own result on the same trades and against holding SOL over the same periods? A fourth row copies with no delay at candle prices, to show how much of any gap comes from the price source rather than from being late.

- **Sample**: a seeded random sample of up to 40 wallet-token pairs (seed `repeat-winners:copy-check:v1:<list date>`) among pairs whose trades the daily scan read in full and that include a buy; the wallet's trades from its first trade on the token for up to 180 days; its first 10 buys per token are copied. Pairs whose prices would need more than 30 requests are skipped (counted); the job stops at 1,200 requests.
- **Copy rule**: $100 per copied buy; each wallet sale makes the copy sell the same share of what it holds (sale ÷ the wallet's holding from the trades read; more than it holds sells everything). Positions still open at the end are valued at the token's latest hourly close.
- **Prices**: CoinGecko on-chain OHLCV of the token (its first pool when the main pool has no candle then): minute candles for delays up to an hour, hourly candles for the 1-day delay. The price is the close of the candle containing the delayed time, or of the first candle after it if it starts within 15 minutes (minute) or 3 hours (hourly). Otherwise the buy is "no price" and left out (so is a buy when a later sale it would join has no price), and delayed times after now are "not yet"; both are counted. The wallets' own result applies the same rule at their actual trade prices (USD value ÷ tokens). SOL uses CoinGecko's hourly SOL price (`/coins/solana/market_chart/range`). Every column is counted on the same buys.
- **Returns**: per copied buy, value ÷ $100 − 1; median, total (all money back ÷ all money in − 1) and share of buys that made money. Fees and slippage are ignored; a variant takes a flat 2% round trip (1% on the buy, 1% on each sale and on the final valuation).
- The server runs it after each update (once per list; one attempt per six hours if it fails). Its responses sit in a run cache that is deleted at the end; only `copy-check.json` (aggregates, no prices or trades) is kept. `data/copy-check.json` is the committed snapshot of the run below.

Result of the run on the 2026-12-03 list (`data/copy-check.json`): 40 wallet-token pairs (22 wallets, 27 tokens; 41 drawn, 1 skipped for request cost), 308 copied buys. *On 295 copied buys, copying an hour late turned the wallets' median +13% per buy into +12% (5 minutes late +12%, a day late +9%), against +2% for holding SOL over the same periods.*

| Copied | Counted | Copy median | Copy, 2% cost | Their own median | SOL median | Copy total | Their own total | Copies that made money |
|---|---|---|---|---|---|---|---|---|
| at once (candle price) | 308 of 308 | +13.8% | +11.5% | +15.2% | +1.3% | +333% | +359% | 70% |
| 5 minutes late | 308 of 308 | +12.5% | +10.2% | +15.2% | +1.3% | +310% | +359% | 68% |
| 1 hour late | 295 of 308 (13 no price) | +12.0% | +9.8% | +13.5% | +1.6% | +221% | +329% | 66% |
| 1 day late | 298 of 308 (10 not yet) | +8.7% | +6.5% | +15.2% | +0.9% | +202% | +345% | 63% |

Totals are far above medians because a few copied buys multiplied many times; the median is the typical copy. About 60 counted buys per row were still partly held and are valued at the latest price. The run made 565 requests in 256 s: wallet trades 249, token OHLCV minute 204 and hour 74, pool OHLCV minute 15 and hour 2, SOL market chart range 21.

Limits: today's list (survivorship: the wallets are on it because they took profit, which a real-time copier could not know); a sample of 40 pairs leaning toward quieter ones; trades after 180 days not read; hourly candles hide moves within the hour in the 1-day case (minute candles within the minute); fees, slippage and price impact ignored beyond the 2% variant. It describes the past, is not a forecast and is not advice.

### Since we published it

Looking back flatters any list of winners: the wallets were chosen because they
won. This check only looks forward. A wallet counts from the moment the first
list naming it was confirmed on Solana (`recordedAt` of that date's fingerprint);
only buys it made after that moment count. One pick per wallet and token: its
first buy after publication, paying SOL, USDC or USDT for any other token
(CoinGecko marks some trades anomalous; those are skipped). The pick's entry is
the token's USD price in that trade; it is marked against the token's on-chain
price now, and compared with SOL's price change over the same span (SOL's price
from the nearest SOL trade within an hour, in the same trade data). Headline
figures use picks at least 24 hours old. Every token bought counts; none is left
out after the fact.

It runs once a day after the copy check: one `wallet_trades` read per listed
wallet (up to 4 pages of 300, newest first) and one price request per 30 tokens,
about 80 requests on 6 Dec. Only percentage changes are kept
(`<dataDir>/since-published.json`, replaced each run); the responses are deleted
when the run ends. First run, 6 Dec 2026, 81 picks old enough to judge by 15
wallets: median pick +0.1%, SOL over the same spans +6.8%, 38 of 81 beat SOL. One
wallet made 39 of the 81 picks; the page shows the picks per wallet. Entry is at
the wallet's own price; a copier pays more (see the copy check).

### Verifying records

The exact rule, so anyone can recompute a fingerprint (the family's public Verify page at https://long-tail-ledger-production.up.railway.app/#/verify does it in the browser):

1. **What is hashed**: the leaderboard object exactly as `GET /api/leaderboard` served it, from the first update that finished on that UTC date (`listDate` = the date of its `generatedAt`).
2. **Canonical JSON**: parse it, then write it back with every object's keys sorted (JavaScript's default string sort, i.e. by UTF-16 code units), arrays in their order, no whitespace at all, and strings, numbers, `true`, `false` and `null` written as `JSON.stringify` writes them. Fields whose value is `undefined` are dropped (they never appear in served JSON anyway). This is `canonicalJson` in `src/fingerprint.ts`; `canon` in `web/app.js` is the same function.
3. **Hash**: SHA-256 of that text encoded as UTF-8, written as 64 lowercase hex characters.
4. **On Solana**: the memo `repeat-winners:v1:<YYYY-MM-DD>:<sha256>`, sent with the SPL Memo program v2 (`MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`) by the recording wallet shown on the How it works page.

**Getting the hashed text later**: each fingerprinted list is kept, as that exact canonical text, in `<data dir>/leaderboards/<YYYY-MM-DD>.json` and served at `GET /api/leaderboard?date=YYYY-MM-DD`. Its bytes are the hashed text, so no re-serialising is needed:

```bash
curl -s "https://repeat-winners-production.up.railway.app/api/leaderboard?date=2026-12-03" | sha256sum
```

must print the date's fingerprint (also listed by `GET /api/fingerprints`, with `listUrl` for each kept list). Applying step 2 to the parsed body gives the same text again, so a verifier that always canonicalises gets the same hash. `/api/fingerprints`, `/api/leaderboard?date=` and `/api/copy-check` allow cross-origin reads (`access-control-allow-origin: *`). Lists fingerprinted before this archive existed are kept from the first check where the stored list still has the recorded hash. `LEADERBOARD_ARCHIVE_DAYS` limits how many days are kept (unset: all).

A match shows the list existed, unchanged, at that block's time. It does not show the list is right.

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

## How we use CoinGecko

The list of repeat winners, each wallet's record and every check are built from CoinGecko's on-chain Solana data.

| CoinGecko endpoint | What it gives us |
|---|---|
| `/coins/markets?category=solana-meme-coins` | Which meme tokens to look at. |
| `/coins/list?include_platform=true` | Each coin's Solana token address. |
| `/onchain/networks/solana/tokens/{token}/top_traders` | The wallets with the largest realized profit on each token: where repeat winners are found. |
| `/onchain/wallets/{wallet}/pnl and /balances` | Each wallet's wins, losses and holdings. |
| `/onchain/networks/solana/wallets/{wallet}/trades` | Each wallet's buys and sells: "If you'd copied them", "Since we published it" and alerts. |
| `/onchain/networks/solana/tokens/{token}/pools and /trades` | Token check: who is buying a token now. |
| `/onchain/networks/solana/tokens/{token}/ohlcv and pools/{pool}/ohlcv` | Price charts and prices at the delayed times for "If you'd copied them". |
| `/coins/{id}/market_chart and /market_chart/range` | Daily prices of listed tokens; SOL's price for the "holding SOL" comparison. |
| `/onchain/simple/networks/solana/token_price/{addresses}` | Today's price of each pick for "Since we published it". |

- **Receipts.** Every figure links to the exact CoinGecko request, when it was made and the SHA-256 fingerprint of the response. API keys travel only in request headers, so receipts are safe to show.
- **Fresh data.** A response is reused for 1 minute to 12 hours depending on how fast that data changes, and never after 24 hours, as CoinGecko's API terms ask.
- **Nothing raw is published.** Raw CoinGecko responses are never committed to the repository or offered as downloads; only figures calculated from them are.
- **Wallets.** Wallets are shown by address only; Repeat Winners never names who owns one.

Data provided by [CoinGecko](https://www.coingecko.com/en/api).

## Run it

Node 22.

```bash
npm ci
cp .env.example .env                     # add COINGECKO_PRO_API_KEY
npm start                                # server on PORT (default 3000); first update starts on its own
npm run pipeline                         # one update from the command line (-- --small for a quick check)
npx tsx scripts/hand-check.ts            # rewrite data/hand-check.md from the latest result
npx tsx scripts/track-record.ts ../long-tail-ledger 300
npx tsx scripts/copy-check.ts            # "If you'd copied them" on the stored list (the server also runs it after each update)
npm test && npm run typecheck
node scripts/screenshots.cjs http://localhost:3000 <wallet>          # every page, both themes, 1200px and 390px
node scripts/screenshots-detail.cjs http://localhost:3000 <wallet>   # price charts and the fingerprint section
```

Settings: `PORT`, `COINGECKO_PRO_API_KEY`, `REPEAT_WINNERS_DATA_DIR` (default `./data`; use a persistent volume such as `/data`). Results and caches stay in that directory and are never committed; anything older than 24 hours is refreshed or discarded. The fingerprint records (`fingerprints.json`, hashes and signatures only) stay there too and are kept, and so are the hashed daily lists in `leaderboards/` (see Verifying records; `LEADERBOARD_ARCHIVE_DAYS` limits them). The copy check keeps only its aggregates (`copy-check.json`); its responses are deleted when it ends. `data/copy-check.json` in the repository is a committed snapshot of those aggregates (no prices or trades), served until the server has run its own.

More settings: `LEADERBOARD_ARCHIVE_DAYS` (days of hashed lists to keep; unset keeps all), `REPEAT_WINNERS_DISABLE_COPY_CHECK=1` (skip the copy check after updates).

Fingerprint recording: `RECORDING_WALLET_SECRET` (the recording wallet's secret key as a JSON array of 64 numbers, the Solana CLI keypair format; set it as a secret in the host, never in a file in the repository), `SOLANA_CLUSTER` (default `mainnet-beta`), `SOLANA_RPC_URL` (default the cluster's public RPC). Each record costs one Solana transaction fee, so the wallet needs a little SOL.

`engine/` is the shared data engine copied from AVOID Sentinel (`engine/VERSION`), with two additions in `engine/src/coingecko.ts`: `poolOhlcv` (a pool's OHLCV, for the price-chart fallback) and `coinMarketChartRange` (`/coins/{id}/market_chart/range`, hourly SOL prices for the copy check). The Solana recording code follows Sentinel's `sentinel/src/record.ts`.

### Telegram alerts (optional)

The live site posts each new daily list to the public channel [t.me/longtailrepeatwins](https://t.me/longtailrepeatwins).

With `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` both set, the server posts one short message to that chat each time it records a new daily list on Solana: the number of wallets, how many were added and dropped since the previous list, up to three new wallets (shortened), and links to the leaderboard and the Solana record. A public channel's `@name` works as the chat id; the bot must be an admin of the channel. Each list is posted once (`telegram-posted.json` in the data directory), and only by the process that recorded it, so a restart never re-posts. A failed post is logged without the token and never stops the update. `REPEAT_WINNERS_DISABLE_TELEGRAM=1` turns it off.

**Wallet moves (every 2 hours).** With the same two variables set, the server also checks the wallets on the latest recorded list every `MOVES_EVERY_HOURS` hours (default 2) and posts which tokens they bought or sold in that window: up to five tokens, by number of wallets, each linked to its token check. A buy is SOL, USDC or USDT paid for another token; a sale is the reverse; anomalous trades are skipped. Quiet windows post nothing. The last window's end is kept in `telegram-moves.json` in the data directory, so a restart neither repeats nor skips one. Nothing is recorded on Solana and the daily list is untouched. One wallet-trades request per listed wallet per window (about 750 a day for 63 wallets). `REPEAT_WINNERS_DISABLE_MOVES=1` turns it off.

## Attribution and licence

Data provided by [CoinGecko](https://www.coingecko.com/en/api). MIT licence (`LICENSE`).
