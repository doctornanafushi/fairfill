# FairFill — fair prices for tokenized stocks, before you buy
🥉 **3rd place** — True Markets × DevSpot "Build the Next Fintech App" (Gateway Buildathon, Dec 2026) · [Project page](https://devspot.app/projects/fairfill)
**Live app:** https://fairfill.vercel.app · **Demo video:** https://youtu.be/3rseF_RgkkM · Built on **True Markets Gateway** · Solana · xStocks · Ondo Global Markets

Tokenized stocks promise that anyone, anywhere, can own a piece of a real company, 24/7, from a wallet.
We measured what actually happens when an ordinary user tries to buy one. In many cases the user
pays far too much and nothing on screen tells them so.

**FairFill makes sure no one has to be an expert to buy a tokenized stock at a fair price.**
Before you buy, it compares every route against the real share price, recommends the fairest one,
buys through True Markets Gateway, and refuses to trade when every quote is broken. After you buy,
it gives you a signed best execution report.

![Compare view: TSM, $1,000](docs/img/compare-tsm.png)

---

## Why this matters: protecting the everyday buyer

Real-world assets only work for everyone if a newcomer gets the same fair price as a professional.
On today's on-chain tokenized stock market that isn't guaranteed. In our scan:

| What we measured | Result |
|---|---|
| Tokenized stocks on Solana tradeable through Gateway | **1,966** |
| Stocks with more than $1,000 of DEX liquidity | **~50** |
| Worst overpayment on a small **$50** AMM swap (thin pool) | **up to 24%** over the real share price |
| AMM quotes that stayed frozen while the stock moved | **3 days** without a change |
| TSM, $1,000: AMM routes vs Gateway | **+42% and +237%** vs **+0.15%** |
| One weekend quote for 1 share of AAOI | **$336,700** (real price ≈ $40) |

Wallets and aggregators show *a* price, but not whether it is *fair*. A professional checks the
order book, the oracle and the token's share ratio. A newcomer just presses "Swap". FairFill does
the professional's checks for everyone, automatically, at the moment of the trade.

Our principles:

- **Honest, not promotional.** When the AMM is cheaper (e.g. AAPL, $100: +0.01% via Jupiter), FairFill says so and links to Jupiter. We recommend Gateway only when it is actually the fairest route.
- **Safe by default.** If every option is broken, the answer is "better not to buy", and the Buy button stays disabled.
- **Verifiable.** Every fill comes with a report that anyone can check, so trust is earned, not assumed.
- **Self-custodial.** FairFill never sees the user's private key, and no single party can move user funds alone.

---

## What FairFill does

### 1. Compare every route against the real share price
For a ticker and an amount, FairFill queries at the same moment:

- **the AMM**, via a Jupiter aggregator quote;
- **True Markets Gateway**, via an order quote;
- **the real stock price**, via an oracle (Pyth if a key is set, otherwise Finnhub, with Pyth's public market-hours metadata used to flag stale prices).

It does this for **every token that represents the stock**, e.g. `TSMX` (xStocks) and `TSMON` (Ondo).
Each option is shown as the price per real share, including fees. It is judged **Fair** (< 2%),
**Caution** (2–10%) or **Overpriced** (≥ 10%) against the reference price.

### 2. Correct the token-to-share ratio on-chain
A token is not always one share. FairFill reads each token's Token-2022 `ScaledUiAmount` multiplier
over Solana RPC: dividends are reinvested and stock splits are applied. For example,
**1 NFLXx = 10 shares** after the split. Without this, every Netflix quote would look ~900% overpriced.

### 3. Show how the price moves with order size, and why
FairFill quotes each route at 7 sizes ($10 → $10,000) and fits a line to the results. The point
where the lines cross is the order size above which Gateway beats the AMM (TSM: ≈ $30).

![Price vs order size: TSM](docs/img/curve-tsm.png)

**Why a straight line?** For a constant-product pool `x·y = k` (USDC reserve Y, stock reserve X,
fee factor γ), spending Δ USDC returns `XγΔ / (Y + γΔ)` tokens. The average price is therefore

```
p(Δ) = p₀/γ + Δ/X          — exactly linear in the order size Δ
```

FairFill fits `p(Δ) = α + βΔ`. Here α is the fee-inclusive marginal price, and α/β ≈ Y/γ estimates
the pool's depth. Concentrated-liquidity pools behave like a constant-product pool inside their
active range, so a falling R² shows where an order walks out of that range. Gateway quotes stay flat (β ≈ 0).

### 4. Buy through Gateway, with a last-second guard
1. **Sign in with Solana.** The user signs a one-time message (no transaction, no fee). The server verifies the ed25519 signature against an HMAC-protected nonce.
2. **Get a personal Gateway wallet.** Each Solana wallet is mapped to its own Gateway user.
3. **Deposit USDC.** FairFill builds an unsigned transaction; Phantom signs it. The server only broadcasts it and confirms it on-chain.
4. **Buy.** FairFill creates the Gateway order and **re-checks the live quote against the real price right before signing**. It refuses to sign if the price moved too far (≥ 10%).

![Guard: no fair option, better not to buy](docs/img/guard.png)

### 5. Best execution report
Every fill comes with a report. It shows the fill price per share, every alternative at that same
moment, the **% saved vs the worst option** (computed as `1 − fill price ÷ worst price`) and an honest
**difference vs the next-best option**, even when that is negative. The share link is HMAC-signed,
so anyone can verify that the report came from FairFill and was not edited. A JSON export is included.

![Best execution report](docs/img/report.png)

---

## Real trades on Solana mainnet

These were done through the deployed app with real funds:

| Trade | Result |
|---|---|
| USDC deposit from Phantom to the user's Gateway wallet | Finalized on Solana |
| $1 of AAOI as `AAOION` via Gateway (US market open) | Quoted +0.45%, **filled at $39.67 / share (+0.38%)** after the pre-sign re-check |
| $1 of AAPL as `AAPLX` via Gateway, with report | **3.75% less** than the worst option (`AAPLON` via Jupiter, +4.51%). The report also states honestly that `AAPLX` via Jupiter was 0.50% cheaper at that moment |
| AAOI, weekend | **Blocked.** Ondo route unavailable, remaining quotes up to $336,700 / share |

---

## True Markets Gateway integration

| Gateway API | Used for |
|---|---|
| `POST /v1/auth/api-key/token` | Org token, minted by signing with the org's ES256 API key (cached ~55 min) |
| `GET /v1/gateway/assets` | Discover every tokenized stock on Solana (issuer, asset class) |
| `POST /v1/gateway/orders` | Quotes for comparison and the price curve (never executed), and real buy orders |
| `POST /v1/gateway/orders/{id}/execute` | Execute after FairFill's guard passes; payloads stamped with the signer key (P-256) |
| `GET /v1/gateway/orders/{id}` | Poll until the order is complete |
| `POST /v1/account/organizations/{org}/users` · `GET …/users/{id}` | One Gateway user + Solana wallet per signed-in wallet (`TM-On-Behalf-Of`) |
| `GET /v1/gateway/balances` | Show the user's Gateway USDC and stock balances |
| `POST /v1/gateway/transfers` · `POST …/transfers/{id}/execute` · `GET …/transfers/{id}` | Withdraw USDC or stocks from the Gateway wallet to the user's own signed-in wallet (signer-stamped, destination fixed to the session wallet) |

Gateway is the route FairFill recommends most often for anything beyond tiny orders. Its quotes
stay flat as size grows, and its 2-of-2 wallet design (FairFill's signer + True Markets) means
neither side can move user funds alone.

---

## Use FairFill from AI agents (MCP)

FairFill is also an MCP server, so AI agents (Claude, Cursor, DeFAI agents) can check whether a price is fair before they trade.

- **Endpoint:** `https://fairfill.vercel.app/api/mcp` (Streamable HTTP)
- **Read-only tools** — nothing is ever executed:

| Tool | What it returns |
|---|---|
| `compare_prices` | Every route (AMM, Gateway) for every token of a stock, priced per real share vs the real price, with a verdict and the fairest route |
| `price_curve` | Price vs order size per route, the linear fit (depth ≈ α/β) and where Gateway becomes cheaper than the AMM |
| `list_tokens` | The tokenized versions of a stock and how many shares one token represents |
| `verify_report` | Whether a FairFill best execution report link is genuine, and its contents |

---

## Security design

- **No user private keys on the server.** Sign-in is a message signature, and deposits are signed in the user's own wallet.
- **2-of-2 Gateway wallets.** Every transaction needs both FairFill's signer and True Markets.
- **Pre-sign price guard.** The live quote is re-checked against the oracle per share, multiplier-adjusted, right before signing.
- **Signed sessions and reports.** HMAC nonce (single-use, short-lived), HTTP-only session cookie, HMAC-signed report links.
- **Keys only in environment variables.** The API key and signer key are never committed.
- **Compliance.** Functions run in Tokyo (`hnd1`). Deposits and buys are blocked for US and UK users, matching tokenized-stock restrictions.

---

## Tech stack

Next.js 16 (App Router, Turbopack) · TypeScript · Tailwind CSS v4 · Vercel · Solana web3.js +
Phantom · Helius RPC · Jupiter quote API · Finnhub / Pyth · Turnkey API-key stamper (Gateway signer)

```
src/lib/server/
  gateway.ts    auth token, assets, quotes
  jupiter.ts    AMM quotes
  reference.ts  oracle price + market-hours / stale detection
  solana.ts     Token-2022 ScaledUiAmount multipliers
  compare.ts    per-share pricing, verdicts, recommendation
  curve.ts      7-size sampling, linear fit, crossover
  session.ts    Sign in with Solana (ed25519)
  trading.ts    Gateway users, balances, guarded buy
  deposit.ts    unsigned USDC deposit tx + rebroadcast
  report.ts     best execution report + signature
research/       scripts and raw data behind the numbers above
```

## Run locally

```bash
cp .env.example .env.local   # fill in the values (see comments in the file)
npm install
npm run dev                  # http://localhost:3000
```

You need a True Markets org API key and a signer key (from the Gateway quickstart), a Finnhub key,
and a Solana RPC URL. The compare and curve endpoints only quote. Orders are executed only from
`/api/buy`, after the user confirms.

## Limitations and next steps

- **Oracle.** Finnhub's free tier is for non-commercial use. Production should use a paid real-time oracle (e.g. Pyth Pro).
- **More routes.** Add more venues (and sell orders), and alert users when a stock they hold becomes unsafe to trade on-chain.
- **Off-hours.** Gateway's Ondo route is sometimes unavailable on weekends (503). FairFill retries, then shows "no quote".

---

_Tokenized stocks are not offered to persons in the United States or the United Kingdom. FairFill
shows quotes for information only and is not investment advice. Every trade moves real funds on-chain._
