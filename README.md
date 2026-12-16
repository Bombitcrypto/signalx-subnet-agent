# SignalX Subnet Agent

**Every Bittensor subnet. Scored live.**

An autonomous agent that monitors the Bittensor network by reading Subtensor
chain storage directly from a public Finney RPC endpoint — no API key, no
indexer, no simulated data. It scores the health of every registered subnet
with a transparent formula, flags anomalies the moment they appear, maintains
a local watchlist, and exports a full JSON report on demand.

Built for the **2026 Bittensor Global Hackathon** (HackQuest) —
**Track 2: AI Agents & Autonomous Systems**.

- Live app: https://sxsubnet.vercel.app
- Stack: Vite + TypeScript, zero runtime dependencies
- License: MIT

## What the agent does

Every scan (automatic every 60 seconds, block height polled every 12 seconds)
the agent:

1. Reads the Finney chain head (`chain_getHeader`), `TotalNetworks` and
   `TotalIssuance` from `SubtensorModule` storage.
2. Bulk-reads seven per-subnet storage maps for all ~140 subnets with
   `state_getKeysPaged` + `state_queryStorageAt`:
   `SubnetworkN` (UID count), `Tempo`, `SubnetAlphaIn`, `SubnetMovingPrice`,
   `Burn`, `SubnetVolume`, `NetworkRegisteredAt`.
3. Scores every subnet (root SN0 excluded from ranking), ranks the top 10,
   and evaluates anomaly rules.
4. Fetches the TAO price, 24h change and market cap from CoinGecko's public
   API (60s cache; rate-limit and network errors are shown, never hidden).
5. Logs every scan, alert count and failure in the activity log. If the RPC
   fails, the UI says so — numbers are never faked.

### Features

- **Network overview** — live block height, subnet count, total issuance
  (τ), TAO price with 24h change and market cap.
- **Agent ranking** — top 10 subnets by health score, plus a top-10 bar
  chart switchable between score and volume (hand-drawn SVG).
- **All-subnets table** — every subnet with score, UIDs, tempo, α-in,
  volume, moving price, burn and age. Sortable columns, netuid search,
  filters (watchlist / with alerts / new / top 25).
- **Subnet detail** — click any row for the full stat grid and the
  per-component score breakdown. Deep-linkable: `#subnet-3`.
- **Anomaly alerts** — severity-ranked rules (below).
- **Watchlist** — star subnets; stored in `localStorage`, re-scored every
  scan, included in exports.
- **JSON report export** — one click downloads the complete scan: block,
  issuance, price, formula, watchlist and every subnet with its alerts.
- **Auto-refresh toggle**, manual scan button, session counters, activity
  log, SignalX V4 black/gold command-center UI (sidebar, orb canvas, BNB
  cursor, motion system), fully responsive.

## Health score (transparent formula)

Shown verbatim in the UI and in every exported report:

```
score (0–100) =
    35 · log-liquidity   α-in, log10 min–max normalised across live subnets
  + 25 · log-volume      volume, same normalisation (zero volume = 0)
  + 20 · UID fullness    min(uid / 256, 1)
  + 10 · log-age         min(log10(ageBlocks + 1) / log10(2,160,000), 1)  (~300 days)
  + 10 · price signal    min(movingPrice / 0.05 τ, 1)
```

Log-normalisation keeps the score relative to the live network instead of
hard-coded thresholds that rot as the network grows.

### Anomaly rules

| Severity | Rule |
|---|---|
| HIGH | UID count < 64 |
| HIGH | Zero recorded volume |
| MED | UID count < 192 (below the typical 256) |
| MED | No moving price in storage |
| MED | Unusual tempo (> 1,000 blocks) |
| INFO | Brand-new subnet (registered < 7,200 blocks ago, ~1 day) |
| INFO | Young subnet (age < 50,400 blocks, ~7 days) |

## Data sources & storage layout

| Source | Endpoint | Auth |
|---|---|---|
| Subtensor Finney JSON-RPC | `https://entrypoint-finney.opentensor.ai:443` | none (CORS `*`) |
| CoinGecko public API | `api.coingecko.com/api/v3/simple/price?ids=bittensor…` | none |

Storage keys are `twox128("SubtensorModule") ++ twox128(item) ++ netuid`,
where the map hasher is Identity, so netuid is appended as u16
little-endian. Module prefix: `658faa385070e074c85bf6b568cf0555`.
All prefixes were verified live against Finney on 2026-12-16
(block 9,733,927 · 140 subnets · 11,835,911 τ issued · TAO $151.08).

Unit conventions: rao ÷ 1e9 = TAO; α-in and volume raw values ÷ 1e9 =
token units; `SubnetMovingPrice` is an on-chain fixed-point value read as
raw ÷ 1e9 = τ per α and labelled indicative in the UI. Subnet age uses
~12s block time.

Endpoint overrides for self-hosting or a local relay:
`?rpc=<url>&price=<url>`.

## Run locally

```bash
npm install
npm run dev          # http://localhost:5173
npm run build        # tsc + vite build → dist/
npm run smoke:node   # live Finney + CoinGecko smoke test (prints real numbers)
```

Requires Node ≥ 20. No environment variables, no API keys.

## Architecture

```
src/main.ts     agent: RPC client, storage decoding, scoring, alerts, UI rendering
src/visual.ts   SignalX V4 visual system (orb canvas, BNB cursor, motion, clock)
src/style.css   SignalX V4 black/gold design system
scripts/smoke-node.mjs   standalone live-data smoke test
index.html      command-center layout (sidebar, hero, lab panels, session strip)
```

The agent is read-only: it never connects a wallet, signs, or submits
extrinsics. This is subnet intelligence, not financial advice.

## Roadmap

- Historical score tracking with per-subnet trend sparklines
- Emission / incentive / validator-set maps for deeper health signals
- Webhook / Telegram alert delivery for watchlist changes
- Taostats enrichment (subnet names) behind an optional API key
