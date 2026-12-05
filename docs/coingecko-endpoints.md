# CoinGecko API reference for GeckoStrategy

Base URL `https://pro-api.coingecko.com/api/v3` (stated in every page's embedded OpenAPI `servers` block). Auth: header `x-cg-pro-api-key`, or query `x_cg_pro_api_key` (every page's `securitySchemes`). Timestamps are epoch **seconds** only where the page says so (OHLCV pages, and `last_trade_timestamp`, which is a string). All other timestamps below are ISO 8601 strings, per the response examples. Prices, volumes, amounts and balances in responses are JSON **strings**, per the examples and schemas. OHLCV lists, counts and decimals are numbers. Per-call credit cost is **not documented** on any of the pages. Plan tiers below are from each page's banner and the [endpoint overview](https://docs.coingecko.com/reference/endpoint-overview.md). No page says how long dead or delisted pools keep their data, except where noted per endpoint. The repo's own dead-pool test is in [Observed while building](#observed-while-building).

Each section names the code that calls it. These eighteen endpoints are every path the typed client in `src/ingest/coingecko.ts` sends. `scripts/probe.ts` sends any path for one-off checks, so it is not listed. Facts under [Observed while building](#observed-while-building) come from the repo, not from the docs pages.

---

## 1. Pool OHLCV

Docs: https://docs.coingecko.com/reference/pool-ohlcv-contract-address.md, Analyst tier: all paid plans (unmarked in endpoint overview); history depth is plan-gated (below).
Called by: `poolOhlcv` and `poolOhlcvBetween`, from `src/server/market.ts` (hourly candles over a run's period, then 60 minute or 240 fifteen-second candles inside one hour), `scripts/demo-data.ts` and `scripts/day1/dead-pools.ts`. The client sends `limit=1000` and `currency=token` unless the caller overrides them. The server asks for `currency=usd`.

`GET /onchain/networks/{network}/pools/{pool_address}/ohlcv/{timeframe}`

| Param | In | Type | Req | Default | Allowed / limits |
|---|---|---|---|---|---|
| `network` | path | string | yes | | network ID, `solana` |
| `pool_address` | path | string | yes | | pool contract address |
| `timeframe` | path | string | yes | `day` | `day` \| `hour` \| `minute` \| `second` |
| `aggregate` | query | string | no | `1` | day: `1`; hour: `1`,`4`,`12`; minute: `1`,`5`,`15`; second: `1`,`15`,`30` |
| `before_timestamp` | query | integer | no | | epoch seconds; returns candles up to and including the candle containing it; that candle may include trades after it |
| `limit` | query | integer | no | `100` | max `1000` |
| `currency` | query | string | no | `usd` | `usd` \| `token` (quote token) |
| `token` | query | string | no | `base` | `base` \| `quote` \| a token address (inverts the chart) |
| `include_empty_intervals` | query | boolean | no | `false` | fills gaps: OHLC = previous close, volume = 0 |

Response: `data{id, type:"ohlcv_request_response", attributes{ohlcv_list: number[][]}}`, `meta{base{name, symbol, coingecko_coin_id (string, nullable), address}, quote{same 4 fields}}`.
- `ohlcv_list` element order: `[timestamp, open, high, low, close, volume]`, all numbers.
- Timestamp: epoch seconds. Prices/volume: USD with default `currency=usd`, or quote-token-denominated with `currency=token` (page: "Return OHLCV in USD or quote token"; per-field units not split further).
- Nullable: `meta.base.coingecko_coin_id`, `meta.quote.coingecko_coin_id`.

Pagination: no cursor. Page back in time with `before_timestamp` = oldest `ohlcv_list` timestamp of the previous call minus 1 (page's stated recipe).
History/retention: max **6-month range per call**; Basic plan: past 6 months; **Analyst and above: September 2021 to present** ("depending on pool tracking start"). How far back minute and second candles go is not documented; see [Observed while building](#observed-while-building). Dead-pool retention: not documented. DEX/network support: all GeckoTerminal networks (refers to `/onchain/networks`); no per-DEX restriction documented.

## 2. Token OHLCV

Docs: https://docs.coingecko.com/reference/token-ohlcv-token-address.md, **Analyst+** (Analyst, Lite, Pro, Enterprise).
Called by: `tokenOhlcv`, from `scripts/day1/dead-pools.ts` only. The live server does not call it.

`GET /onchain/networks/{network}/tokens/{token_address}/ohlcv/{timeframe}`

| Param | In | Type | Req | Default | Allowed / limits |
|---|---|---|---|---|---|
| `network` | path | string | yes | | `solana` |
| `token_address` | path | string | yes | | token contract address |
| `timeframe` | path | string | yes | `day` | `day` \| `hour` \| `minute` \| `second` |
| `aggregate` | query | string | no | `1` | same per-timeframe values as pool OHLCV |
| `before_timestamp` | query | integer | no | | epoch seconds, same semantics as pool OHLCV |
| `limit` | query | integer | no | `100` | max `1000` |
| `currency` | query | string | no | `usd` | `usd` \| `token` |
| `include_empty_intervals` | query | boolean | no | `false` | |
| `include_inactive_source` | query | boolean | no | `false` | include data from inactive pools, using the most recent swap |

Response: identical shape to Pool OHLCV (`data.attributes.ohlcv_list`, `meta.base`/`meta.quote` with nullable `coingecko_coin_id`). No `token` invert param on this endpoint.
Source pool: data comes from the token's **most liquid pool**; use Top Pools by Token Address to see which pool is used.
Pagination/history: same `before_timestamp` paging recipe; Analyst+ sees September 2021 to present ("depending on pool tracking start"); max 6-month window per call. Dead-pool retention beyond `include_inactive_source`: not documented. Earliest date for Basic: not documented (endpoint itself is Analyst+).

## 3. Trades within Time Range by Pool Address

Docs: https://docs.coingecko.com/reference/pool-trades-contract-address-range.md, **Analyst+**. Exact path is `trades/range` (not `trades/time_range`).
Called by: `tradesRange` and `allTrades`, from `src/server/run.ts` (the pool's trades near each fill, which set its price impact), `scripts/demo-data.ts` (the bundled launch's first hours, for its depth) and `scripts/day1/`. The client sends `from` and `to` as `YYYY-MM-DDTHH:MM` in UTC and `per_page=300`.

`GET /onchain/networks/{network}/pools/{pool_address}/trades/range`

| Param | In | Type | Req | Default | Allowed / limits |
|---|---|---|---|---|---|
| `network` | path | string | yes | | `solana` |
| `pool_address` | path | string | yes | | |
| `from` | query | string | **yes** | | ISO date `YYYY-MM-DD`, `YYYY-MM-DDTHH:MM`, or UNIX timestamp; page recommends ISO |
| `to` | query | string | **yes** | | same formats; **window `from`→`to` ≤ 30 days**, both ends inclusive, neither later than current server time |
| `trade_volume_in_usd_greater_than` | query | number | no | `0` | |
| `token` | query | string | no | `base` | `base` \| `quote` \| token address |
| `include_anomalous` | query | boolean | no | `false` | |
| `cursor` | query | string | no | | pass `meta.next_cursor` back unchanged |
| `per_page` | query | integer | no | `100` | valid `1...300` |

Response: `data[]` (type `"trade"`), `meta{next_cursor}`. One trade row `attributes` (all present, all required in schema):
- `block_number`: integer
- `tx_hash`: string; `tx_from_address`: string
- `from_token_address`, `to_token_address`: string
- `from_token_amount`, `to_token_amount`: string (token units)
- `price_from_in_currency_token`, `price_to_in_currency_token`: string, price in the pool's currency token; the example shows the quote token pricing as `1.0` (USDT/WETH pool), i.e. quote-token denominated [from the example]
- `price_from_in_usd`, `price_to_in_usd`: string (USD)
- `block_timestamp`: string, ISO 8601 Z (e.g. `2026-09-07T23:50:47Z`), **not** epoch
- `kind`: string, `buy` \| `sell`
- `volume_in_usd`: string (USD)
- `is_anomalous`: boolean

Fee, gas, and total-amount fields: **not documented**, the schema has no such fields. Nullable row fields: none declared.
Pagination: cursor on `meta.next_cursor` (string, `null` on last page) → pass as `cursor`. History depth: earliest covered trades not documented; see [Observed while building](#observed-while-building) for what the repo found. Max 30-day window per call. Network/DEX support: not restricted on this page.

## 4. Liquidity Events by Pool Address

Docs: https://docs.coingecko.com/reference/pool-liquidity-events-contract-address.md, **Analyst+**. Exact path is `liquidity_events` (not `liquidity_time_range`).
Called by: `liquidityEvents` and `allLiquidityEvents`, from `scripts/day1/dead-pools.ts` and `scripts/day1/reserve-rebuild.ts` only. The client sends `per_page=50`. The live server does not call it.

`GET /onchain/networks/{network}/pools/{pool_address}/liquidity_events`

| Param | In | Type | Req | Default | Allowed / limits |
|---|---|---|---|---|---|
| `network` | path | string | yes | | **`solana` only** (see below) |
| `pool_address` | path | string | yes | | |
| `kind` | query | string | no | both | `add` \| `remove` |
| `volume_in_usd_greater_than` | query | number | no | | must be a positive number |
| `cursor` | query | string | no | | invalid/expired cursor → `400`; restart without `cursor` |
| `per_page` | query | integer | no | `20` | valid `1...50` |

Response: `data[]` (type `"liquidity_event"`), `meta{next_cursor}` (string, nullable, required). One event row `attributes`:
- `block_number`: integer; `tx_hash`: string; `tx_from_address`: string
- `block_timestamp`: string, ISO 8601 Z
- `kind`: string enum `add` \| `remove`, carries the direction; `base_token_amount`/`quote_token_amount` are **always positive**
- `base_token_address`: string; `base_token_amount`: string (base-token units)
- `quote_token_address`: string; `quote_token_amount`: string (quote-token units)
- `base_token_price_in_usd`, `quote_token_price_in_usd`: string (USD at event time)
- `volume_in_usd`: string = **combined USD value of both tokens** in the event

History depth: **event history available from May 2026 onwards**. Supported networks/DEXes: **Solana only, PumpSwap and Meteora DAMM v2**; pools on any other network or DEX return `400`; a supported-DEX pool with no events returns `200` with empty `data`. Earliest date for other networks: not applicable. Dead-pool retention: not documented.

## 5. Specific Pool Data by Pool Address

Docs: https://docs.coingecko.com/reference/pool-address.md, all paid plans incl. Basic (unmarked in endpoint overview).
Called by: `poolComposition`, always with `include_composition=true`. `poolDetail` in `src/ingest/pool.ts` wraps it for `src/server/run.ts` (the run's pool name, creation time, fee and reserve) and `scripts/demo-data.ts`. `scripts/day1/` calls it directly.

`GET /onchain/networks/{network}/pools/{address}` (path param is named `address` in the OpenAPI)

| Param | In | Type | Req | Default | Allowed / limits |
|---|---|---|---|---|---|
| `network` | path | string | yes | | `solana` |
| `address` | path | string | yes | | pool address |
| `include` | query | string | no | | csv of `base_token`, `quote_token`, `dex` → top-level `included[]` |
| `include_volume_breakdown` | query | boolean | no | `false` | adds the three volume-breakdown objects |
| `include_composition` | query | boolean | no | `false` | surfaces base/quote balance and liquidity value |

Response: `data{id, type:"pool", attributes, relationships}` + `included[]` when `include` is set.
Core `attributes` (required set): `base_token_price_usd`, `base_token_price_native_currency`, `quote_token_price_usd`, `quote_token_price_native_currency`, `base_token_price_quote_token`, `quote_token_price_base_token` (all string; native-currency field = network native currency, SOL for `solana` [from the example, where the SOL quote shows `quote_token_price_native_currency: '1.0'`]); `address`, `name` (with fee tier), `pool_name` (without fee tier), `pool_fee_percentage` (nullable string), `pool_created_at` (ISO string), `fdv_usd` (nullable), `market_cap_usd` (**null for unverified tokens**), `price_change_percentage{m5,m15,m30,h1,h6,h24}` (strings), `transactions{m5…h24 → {buys, sells, buyers, sellers}}` (integers), `volume_usd{m5…h24}` (strings), `reserve_in_usd` (string), `locked_liquidity_percentage` (nullable string, **updated daily**), optional `launchpad_details` for bonding-curve pools: `{graduation_percentage: number, completed: boolean, completed_at: string|null, migrated_destination_pool_address: string|null}`.
**Composition fields** (with `include_composition=true`, per the page Notes; they sit at the top level of `attributes`, not in a nested object):
- `base_token_balance`, string, "Base token balance in pool"
- `base_token_liquidity_usd`, string, "Base token liquidity in USD"
- `quote_token_balance`, string, "Quote token balance in pool"
- `quote_token_liquidity_usd`, string, "Quote token liquidity in USD"

Volume-breakdown fields (with `include_volume_breakdown=true`; the page binds them only via the param description "Include volume breakdown"): `net_buy_volume_usd`, `buy_volume_usd`, `sell_volume_usd`, each `{m5,m15,m30,h1,h6,h24}` of strings.
`relationships`: `base_token.data{id,type:"token"}`, `quote_token.data{…}`, `dex.data{id,type:"dex"}`. `included[]` item: `{id, type, attributes{address, name, symbol, decimals, image_url, coingecko_coin_id}}`.
Unknown addresses "not found in GeckoTerminal will be ignored" (page Note). Dead-pool retention: not documented. Pagination: none (single object).

## 6. Megafilter for Pools

Docs: https://docs.coingecko.com/reference/pools-megafilter.md, **Analyst+**.
Called by: `megafilter`, from `src/server/cohort.ts` (one page of Solana pools with under $1,000 in them today and at least as old as a period's start, sorted by `pool_created_at_desc`), and `listPoolsByCreation` and `allPoolsInWindow`, from `scripts/day1/`. The hourly recorder that fed the stress test lives in tag `full-v1`. The scripts send `networks=solana`, `dexes=pumpswap`, `pool_created_hour_min`, `pool_created_hour_max`, optional `reserve_in_usd_min` and `reserve_in_usd_max`, `sort=pool_created_at_desc` and `page`; the cohort sends `networks=solana`, `pool_created_hour_min`, `reserve_in_usd_max` and `sort`.

`GET /onchain/pools/megafilter`, up to **20 pools per page**; `dexes` usable only with a single `networks` value.

| Param | In | Type | Req | Default | Allowed / limits |
|---|---|---|---|---|---|
| `networks` | query | string | no | | csv of network IDs, e.g. `solana` |
| `dexes` | query | string | no | | csv of DEX IDs; only when one `networks` value |
| `quote_token_addresses` | query | string | no | | csv, **max 50 addresses** |
| `quote_token_preset` | query | string | no | | enum: `rwa_stock` |
| `include` | query | string | no | | csv of `base_token`, `quote_token`, `dex`, `network` |
| `page` | query | integer | no | `1` | |
| `sort` | query | string | no | `h6_trending` | see list below |
| `fdv_usd_min` / `fdv_usd_max` | query | number | no | | |
| `reserve_in_usd_min` / `reserve_in_usd_max` | query | number | no | | |
| `h24_volume_usd_min` / `h24_volume_usd_max` | query | number | no | | |
| `pool_created_hour_min` / `pool_created_hour_max` | query | number | no | | **creation window: pool age in hours** (units: hours, not timestamps) |
| `tx_count_min` / `tx_count_max` | query | integer | no | | |
| `tx_count_duration` | query | string | no | `24h` | `5m` \| `1h` \| `6h` \| `24h` |
| `buys_min` / `buys_max`, `buys_duration` | query | int / string | no | dur `24h` | duration enum as above |
| `sells_min` / `sells_max`, `sells_duration` | query | int / string | no | dur `24h` | duration enum as above |
| `price_change_percentage_min` / `_max`, `price_change_percentage_duration` | query | number / string | no | dur `24h` | duration enum as above |
| `buy_tax_percentage_min` / `_max`, `sell_tax_percentage_min` / `_max` | query | number | no | | |
| `holder_count_min` / `_max` | query | integer | no | | |
| `top_10_holders_percentage_min` / `_max` | query | number | no | | |
| `checks` | query | string | no | | csv of `no_honeypot`, `good_gt_score`, `on_coingecko`, `has_social` |
| `include_unknown_honeypot_tokens` | query | boolean | no | `false` | only with `checks` containing `no_honeypot`; **not supported for Solana** |

`sort` values (full enum): `m5_trending`, `h1_trending`, `h6_trending`, `h24_trending`, `h24_tx_count_desc`, `h24_tx_count_asc`, `h24_volume_usd_desc`, `h24_volume_usd_asc`, `m5_price_change_percentage_asc`, `h1_price_change_percentage_asc`, `h6_price_change_percentage_asc`, `h24_price_change_percentage_asc`, `m5_price_change_percentage_desc`, `h1_price_change_percentage_desc`, `h6_price_change_percentage_desc`, `h24_price_change_percentage_desc`, `fdv_usd_asc`, `fdv_usd_desc`, `reserve_in_usd_asc`, `reserve_in_usd_desc`, `price_asc`, `price_desc`, `pool_created_at_desc`.

Response row shape (shared `Pool` schema): `data[]` items `{id, type:"pool", attributes, relationships}` with `relationships{base_token, quote_token, network, dex}` each `data{id,type}`; optional top-level `included[]` of token/dex/network objects (`attributes{address, name, symbol, decimals, image_url (nullable), coingecko_coin_id (nullable), coingecko_asset_platform_id}`). `attributes` carries the shared pool fields listed in section 7 (`reserve_in_usd` nullable here; `token_price_usd` appears in the shared schema but is documented as "present when querying pools by token address"). `market_cap_usd` null for unverified tokens. Pagination: `page` only; no cursor documented. History: not a historical endpoint; DEX/network support: all networks, any DEX filter combination within one network.

## 7. Search Pools & Tokens

Docs: https://docs.coingecko.com/reference/search-pools.md, all paid plans incl. Basic (unmarked in endpoint overview); **pages beyond 10 need Analyst+**.
Called by: `searchPools`, from `src/server/tokens.ts` (the token picker, for a typed symbol or name) and `scripts/demo-data.ts`. The client sends `network=solana` and `query`, with a leading `$` stripped, and reads page 1 only.

`GET /onchain/search/pools`

| Param | In | Type | Req | Default | Allowed / limits |
|---|---|---|---|---|---|
| `query` | query | string | no | | pool address, token name, token symbol, or token contract address |
| `network` | query | string | no | | network ID, `solana` |
| `include` | query | string | no | | csv of `base_token`, `quote_token`, `dex` → top-level `included[]` |
| `page` | query | integer | no | `1` | pages beyond 10 need Analyst+ |

Response: `data[]` of `{id, type:"pool", attributes, relationships}` + `included[]` when `include` is set. This is the shared pool row that sections 6 and 8 also return. Required `attributes`:
- `base_token_price_usd`, `quote_token_price_usd`: string
- `base_token_price_native_currency`, `quote_token_price_native_currency`, `base_token_price_quote_token`, `quote_token_price_base_token`: nullable string
- `address`, `name` (with fee tier, e.g. `WETH / USDC 0.05%`), `pool_created_at` (ISO string)
- `fdv_usd`, `market_cap_usd`: nullable string; market cap is null for unverified tokens
- `price_change_percentage{m5,m15,m30,h1,h6,h24}`: strings
- `transactions{m5…h24 → {buys, sells, buyers, sellers}}`: integers
- `volume_usd{m5…h24}`: strings
- `reserve_in_usd`: nullable string

No `pool_fee_percentage`, `pool_name` or composition fields. `relationships`: `base_token`, `quote_token`, `network`, `dex`, each `data{id, type}`. Ids carry a network prefix, `solana_<address>` on Solana [from the example's `eth_0x…` ids and the client's parser]. `included[]` item: `{id, type, attributes{address, name, symbol, decimals, image_url (nullable), coingecko_coin_id (nullable), coingecko_asset_platform_id}}`.
The client reads `address`, `name`, `pool_created_at`, `reserve_in_usd`, `volume_usd.h24`, `base_token_price_usd` and the `base_token` and `dex` relationships. It sends no `include`, so the base token's symbol is absent and the picker reads it from section 10.
Pagination: `page`, up to **20 pools per page**. History: not a historical endpoint.

## 8. Top Pools by Token Address

Docs: https://docs.coingecko.com/reference/top-pools-contract-address.md, all paid plans incl. Basic (unmarked in endpoint overview); **pages beyond 10 need Analyst+**.
Called by: `tokenPools`, from `src/server/tokens.ts` (each candidate token's deepest pool, through `deepestPool`, which the survivorship check also uses for each peer), `src/server/market.ts` (the deepest wSOL pool, whose candles price SOL-sized rules) and `scripts/demo-data.ts`. The client sends no query params, so it reads page 1 in the default sort.

`GET /onchain/networks/{network}/tokens/{token_address}/pools`

| Param | In | Type | Req | Default | Allowed / limits |
|---|---|---|---|---|---|
| `network` | path | string | yes | | `solana` |
| `token_address` | path | string | yes | | token contract address |
| `include` | query | string | no | | csv of `base_token`, `quote_token`, `dex` → top-level `included[]` |
| `include_inactive_source` | query | boolean | no | `false` | include tokens from inactive pools, using the most recent swap |
| `page` | query | integer | no | `1` | pages beyond 10 need Analyst+ |
| `sort` | query | string | no | `h24_volume_usd_liquidity_desc` | `h24_volume_usd_liquidity_desc` \| `h24_tx_count_desc` \| `h24_volume_usd_desc` |
| `include_gt_community_data` | query | boolean | no | `false` | adds sentiment votes and the suspicious-report count |

Response: `data[]` of the shared pool row in section 7, plus `token_price_usd` (string, "Price of the queried token in USD"). With `include_gt_community_data=true` each row adds `sentiment_vote_positive_percentage`, `sentiment_vote_negative_percentage` (numbers) and `community_sus_report` (integer). `relationships`: `base_token`, `quote_token`, `network`, `dex`. `included[]` as in section 7.
Ranking: liquidity (`reserve_in_usd`) combined with 24-hour volume (`volume_usd`), per the page. The client keeps only rows whose `base_token` is the queried token, since a pool where it is the quote prices the other token, and re-sorts them by `reserve_in_usd` (`src/server/tokens.ts`, `src/server/market.ts`).
Pagination: `page`, up to **20 pools per page**. History: not a historical endpoint.

## 9. Token Data by Token Address

Docs: https://docs.coingecko.com/reference/token-data-contract-address.md, all paid plans incl. Basic (unmarked in endpoint overview).
Called by: `tokenDetail`, from `src/server/tokens.ts` (a pasted mint address), `src/server/run.ts` (the run's token symbol, name, image, price, market cap and supply) and `scripts/demo-data.ts`. The client sends no query params.

`GET /onchain/networks/{network}/tokens/{address}` (path param is named `address` in the OpenAPI)

| Param | In | Type | Req | Default | Allowed / limits |
|---|---|---|---|---|---|
| `network` | path | string | yes | | `solana` |
| `address` | path | string | yes | | token contract address |
| `include` | query | string | no | | enum: `top_pools` → pool rows in `included[]` |
| `include_composition` | query | boolean | no | `false` | pool balances and liquidity in `included[]`; needs `include=top_pools` |
| `include_inactive_source` | query | boolean | no | `false` | token data from inactive pools, using the most recent swap |

Response: `data{id, type:"token", attributes, relationships{top_pools{data[]{id, type:"pool"}}}}`, plus `included[]` pool rows with `include=top_pools`. `attributes` (required unless marked optional):
- `address`, `name`, `symbol`: string
- `decimals`: integer [from the example]
- `image_url`, `coingecko_coin_id`: nullable string
- `total_supply`, `normalized_total_supply`: string; the normalized figure is in whole tokens [from the example, `999846202.569505` next to `999846202569505.0` at 6 decimals]
- `price_usd`, `fdv_usd`, `market_cap_usd`: nullable string; market cap is null for unverified tokens and may exceed FDV for a verified token on several networks
- `total_reserve_in_usd`: string, the reserve of the requested token's side only, across all its pools
- `volume_usd{h24}`: string
- optional `last_trade_timestamp`: string, "Last trade timestamp in UNIX", seconds [from the example]
- optional `launchpad_details` for bonding-curve tokens: `{graduation_percentage: number, completed: boolean, completed_at: string|null, migrated_destination_pool_address: string|null}`

The page says the token's top pool is "the top most liquid pool per token, ranked by liquidity (`reserve_in_usd`) and 24-hour volume (`volume_usd`)". The client reads `address`, `name`, `symbol`, `image_url`, `coingecko_coin_id`, `price_usd`, `market_cap_usd`, `normalized_total_supply` and `relationships.top_pools` when present. It treats a `404` as an unknown token (`src/server/tokens.ts`). Which status the API gives for an unknown address is not recorded in the repo. Pagination: none (single object).

## 10. Tokens Data by Token Addresses

Docs: https://docs.coingecko.com/reference/tokens-data-contract-addresses.md, all paid plans incl. Basic (unmarked in endpoint overview).
Called by: `tokenDetails` and `allTokenDetails`, from `src/server/tokens.ts` (every base token a search returned) and `src/server/cohort.ts` (every cohort member's symbol, name and image). The client sends no query params.

`GET /onchain/networks/{network}/tokens/multi/{addresses}`

| Param | In | Type | Req | Default | Allowed / limits |
|---|---|---|---|---|---|
| `network` | path | string | yes | | `solana` |
| `addresses` | path | string | yes | | csv of token contract addresses; **max 50 on Analyst+** |
| `include` | query | string | no | | enum: `top_pools` → pool rows in `included[]` |
| `include_composition` | query | boolean | no | `false` | needs `include=top_pools` |
| `include_inactive_source` | query | boolean | no | `false` | tokens from inactive pools, using the most recent swap |

Response: `data[]` of the token object in section 9, plus `included[]` pool rows with `include=top_pools`. Addresses "not found in GeckoTerminal will be ignored" (page Note), so `data` can be shorter than the request. Row order: not documented. The client maps rows by `address` and drops a row that does not parse rather than failing the batch.
Limits: the Pro page allows **50 addresses per request on Analyst+**. The [Demo page](https://docs.coingecko.com/demo/reference/tokens-data-contract-addresses.md) allows 30. The client sends at most 30 per request (`TOKENS_PER_MULTI` in `src/ingest/coingecko.ts`) and splits longer lists. Pagination: none.

## 11. Multiple Pools Data by Pool Addresses

Docs: https://docs.coingecko.com/reference/pools-addresses.md, all paid plans incl. Basic (unmarked in endpoint overview).
Called by: `poolsMulti`, from `src/server/cohort.ts` (the cohort members' fees and reserves). The stress test read each launch's end reserve here, and it lives in tag `full-v1`. The client sends no query params.

`GET /onchain/networks/{network}/pools/multi/{addresses}`

| Param | In | Type | Req | Default | Allowed / limits |
|---|---|---|---|---|---|
| `network` | path | string | yes | | `solana` |
| `addresses` | path | string | yes | | csv of pool addresses; **max 50 on Analyst+** |
| `include` | query | string | no | | csv of `base_token`, `quote_token`, `dex` → top-level `included[]` |
| `include_volume_breakdown` | query | boolean | no | `false` | adds the three volume-breakdown objects |
| `include_composition` | query | boolean | no | `false` | surfaces base/quote balance and liquidity value |

Response: `data[]` of the pool object in section 5, with the same required set (`pool_name`, nullable `pool_fee_percentage`, nullable `locked_liquidity_percentage` updated daily), the same composition and volume-breakdown fields behind their flags, and optional `launchpad_details`. `reserve_in_usd` is not marked nullable in this schema. The client accepts null anyway. `relationships`: `base_token`, `quote_token`, `dex`. Addresses "not found in GeckoTerminal will be ignored" (page Note). Row order: not documented. The client maps rows by `address`.
Limits: the Pro page allows **50 addresses per request on Analyst+**. The [Demo page](https://docs.coingecko.com/demo/reference/pools-addresses.md) allows 30. The client sends at most 30 per request (`POOLS_PER_MULTI` in `src/ingest/coingecko.ts`) and splits longer lists. Pagination: none.

## 12. Token Info by Token Address

Docs: https://docs.coingecko.com/reference/token-info-contract-address.md, all paid plans (unmarked in endpoint overview).
Called by: `tokenInfo`, from `src/server/cohort.ts`: the trader's token's categories, which a dead candidate has to share one of, and each live peer's, for the exclusions that always apply. The client sends no query params, reads `categories` only, and reuses a cached answer for as long as it is kept.

`GET /onchain/networks/{network}/tokens/{address}/info`

| Param | In | Type | Req | Default | Allowed / limits |
|---|---|---|---|---|---|
| `network` | path | string | yes | `solana` | network ID |
| `address` | path | string | yes | | token contract address |

Response: `data{id: "solana_<address>", type: "token", attributes{address, name, symbol, decimals, image_url, categories: string[], gt_category_ids, ...}}`. `categories` are GeckoTerminal's names, such as "Dog" or "Animal", not CoinGecko's coin categories, which sections 13 and 14 give. The client reads a missing or null list as none. Pagination: none.

## 13. Coin Data by Token Address

Docs: https://docs.coingecko.com/reference/coins-contract-address.md, all paid plans (unmarked in endpoint overview).
Called by: `coinByContract`, from `src/server/cohort.ts`: the coin CoinGecko lists the trader's mint as, and its CoinGecko categories, which the cohort is chosen by. The client sends no query params and reuses a cached answer for a day.

`GET /coins/{id}/contract/{contract_address}` (the client sends `id=solana`)

| Param | In | Type | Req | Default | Allowed / limits |
|---|---|---|---|---|---|
| `id` | path | string | yes | `ethereum` | asset platform ID |
| `contract_address` | path | string | yes | | token contract address |

Response: one coin object: `id` (the coin id, such as `dogwifcoin`), `symbol`, `name`, `asset_platform_id`, `platforms` (asset platform to contract), `detail_platforms`, `categories` (names, such as "Solana Meme"), `image{thumb, small, large}`, `description`, `links`, `market_cap_rank` and more, all required; `community_data` and `developer_data` are no longer returned (page note, since 28 Aug 2026). The client reads `id`, `symbol`, `name`, `image.large` and `categories`, and treats a `404` as a mint CoinGecko lists no coin for. Observed on 3 Dec 2026: WIF's answer was 97,785 bytes, `id: dogwifcoin`, with the categories `Solana Ecosystem, Meme, Dog-Themed, Solana Meme, GMCI Meme Index, GMCI Index, Unichain Ecosystem`. Pagination: none.

## 14. Coins Categories List

Docs: https://docs.coingecko.com/reference/coins-categories-list.md, all paid plans (unmarked in endpoint overview).
Called by: `coinCategories`, from `src/server/cohort.ts`: the id of each of the trader's coin categories, since an id does not follow from its name ("Solana Meme" is `solana-meme-coins`, "Meme" is `meme-token`). Reused from the cache for a day.

`GET /coins/categories/list`: no params.

Response: an array of `{category_id, name}`, both required. Observed on 3 Dec 2026: 859 categories, three of their names starting with "Solana" (`Solana Ecosystem`, `Solana Meme`, `Solana Token-2022`). The page says these are not GeckoTerminal's categories, which section 12 gives. Pagination: none.

## 15. Coins List with Market Data

Docs: https://docs.coingecko.com/reference/coins-markets.md, all paid plans (unmarked in endpoint overview).
Called by: `categoryMembers`, from `src/server/cohort.ts`: the members of the chosen category, largest first. The client sends `vs_currency=usd`, `category=<id>`, `per_page=100` and `page`: page 1, then page 2 while the last was full and fewer Solana members were found than wanted. A cached page is reused for a day.

`GET /coins/markets`

| Param | In | Type | Req | Default | Allowed / limits |
|---|---|---|---|---|---|
| `vs_currency` | query | string | yes | `usd` | target currency of the market data |
| `category` | query | string | no | | a category id from section 14 |
| `ids`, `names`, `symbols` | query | string | no | | coin filters; priority `category` > `ids` > `names` > `symbols` |
| `order` | query | string | no | `market_cap_desc` | also `market_cap_asc`, `volume_desc`, `volume_asc`, `id_asc`, `id_desc` |
| `per_page` | query | integer | no | `100` | 1...250 |
| `page` | query | integer | no | `1` | |

Response: an array of market rows with `id`, `symbol`, `name`, `image`, `current_price`, `market_cap`, `market_cap_rank`, `fully_diluted_valuation`, `total_volume`, `price_change_percentage_24h`, supplies, `ath`, `atl`, `roi` (nullable) and `last_updated`. The client reads `id`, `symbol`, `name` and `image`. Only the coins CoinGecko tracks today are listed, so a coin that died is not in it. Observed on 3 Dec 2026: page 1 of `solana-meme-coins` held 100 rows in 81,025 bytes, every one with a Solana contract, led by `pudgy-penguins`, `official-trump`, `bonk` and `dogwifcoin`. Pagination: `page`.

## 16. Coins List

Docs: https://docs.coingecko.com/reference/coins-list.md, all paid plans (unmarked in endpoint overview).
Called by: `solanaCoins`, from `src/server/cohort.ts`: each member's Solana contract, by coin id. The client sends `include_platform=true` and reuses a cached answer for a day.

`GET /coins/list`

| Param | In | Type | Req | Default | Allowed / limits |
|---|---|---|---|---|---|
| `include_platform` | query | boolean | no | `false` | adds each coin's contracts by platform |
| `status` | query | string | no | `active` | `active` or `inactive`; the default leaves out the coins CoinGecko no longer lists |

Response: an array of `{id, symbol, name, platforms}`, the first three required; `platforms` maps asset platform ID to contract address or null. The client keeps a coin's `solana` address when it is a base58 one, so a coin on another chain only is left out. Observed on 3 Dec 2026: 21,084 coins, 7,026 with a Solana contract, no contract under two coin ids, and every Solana address valid base58. Pagination: none.

## 17. Trades by Wallet Address

Docs: https://docs.coingecko.com/reference/wallet-trades.md, **Analyst+**. Covers `solana` since 1 Dec 2026 (changelog).
Called by: `walletTrades`, from `readWallet` in `src/server/copy.ts`, which reads a wallet for **Copy a wallet**: one call over the window, then forward chunks oldest first when that page is not the last, at most 12 calls a lookup with the one that names the tokens. `recentSwaps` in the same file makes one call with `token` set for each human wallet of a top-trader list (section 18), to read that wallet's last 30 days of the token.

`GET /onchain/networks/{network}/wallets/{address}/trades`

| Param | In | Type | Req | Default | Allowed / limits |
|---|---|---|---|---|---|
| `address` | path | string | yes | | the wallet that signed the swaps |
| `from`, `to` | query | string | no | last 7 days | `YYYY-MM-DD`, `YYYY-MM-DDTHH:MM` or unix seconds; both or neither, at most 30 days apart |
| `token` | query | string | no | | only swaps that touch this token |
| `per_page` | query | integer | no | `100` | `1` to `300`; the client sends `300` |
| `cursor` | query | string | no | | `meta.next_cursor` of the page before; null on the last page |
| `include_anomalous` | query | boolean | no | `false` | |

Response: `data[]{id, attributes{block_timestamp, tx_hash, tx_from_address, kind, pool_address, pool_dex, from_token_address, to_token_address, from_token_amount, to_token_amount, volume_in_usd, ...}}`, `meta{next_cursor}`. Newest first.
- A route through several pools comes back as one row per pool with the same `tx_hash`. Observed for `CgeUtd1oycfGZHGgYetT7uB1S1mjRNjN2RJHozRNmVVr` on 4 Dec 2026: 900 rows, 863 transactions, 30 with more than one row. Most were one pair split across two pools.
- The pump.fun bonding curve shows as `pool_dex: "pump-fun"`.

## 18. Top Token Traders by Token Address

Docs: https://docs.coingecko.com/reference/top-token-traders-token-address.md, **Analyst+**, in **beta**.
Called by: `tokenTopTraders`, from `topTraders` in `src/server/copy.ts`, which reads it for **Copy a wallet**. A trader with no address picks a token and starts from one of its most profitable wallets. One call a lookup, and the page is reused from the cache for a day, since the ranking moves with prices. `topTraders` then reads the last 30 days of the ten most profitable wallets that do not look automated and did buy (section 17 with `token` set), one call each, and each page is reused for the hour its window ends in. The client sends `traders=50`, `sort=realized_pnl_usd_desc` and `include_address_label=true`.

`GET /onchain/networks/{network_id}/tokens/{token_address}/top_traders`

| Param | In | Type | Req | Default | Allowed / limits |
|---|---|---|---|---|---|
| `network_id` | path | string | yes | `solana` | network ID |
| `token_address` | path | string | yes | | token contract address |
| `traders` | query | string | no | `10` | number of wallets, up to 50, or `max` |
| `sort` | query | string | no | `realized_pnl_usd_desc` | `realized_pnl_usd_desc` \| `unrealized_pnl_usd_desc` \| `total_buy_usd_desc` \| `total_sell_usd_desc` \| `token_balance_desc` |
| `include_address_label` | query | boolean | no | `false` | adds `name`, `label` and `type` to each wallet |

Response: `data{id: "solana_<address>", type: "top_trader", attributes{traders[]}}`. One wallet row, in the sort's order:
- `address`: string, the wallet that signed the swaps
- `name`, `label`, `type`: nullable string, the address label and its kind, only with `include_address_label=true`
- `realized_pnl_usd`: string. `unrealized_pnl_usd`: string, null on most rows
- `average_buy_price_usd`, `average_sell_price_usd`: string
- `total_buy_count`, `total_sell_count`: integer. `total_buy_token_amount`, `total_sell_token_amount`: string
- `total_buy_usd`, `total_sell_usd`: string
- `token_balance`: string, null when the wallet holds none
- `explorer_url`: string

The counts and the profit cover the wallet's whole record on the token, not a window. The client keeps `address`, `name` or else `label`, `realized_pnl_usd` and the two counts, and leaves out a row that does not parse. Pagination: none.
Limits: only tokens created after 1 September 2023. Stablecoins and wrapped native tokens, such as wSOL, are not supported. A token outside these answers `404` ([Observed while building](#observed-while-building)).

---

## Observed while building

These come from the repo's own runs and code, not from the docs pages. Each cites the file that records it.

- **Minute and 15-second depth.** On 2 Dec 2026 pool OHLCV returned WIF minute candles back to May 2024 and 15-second candles back to May 2025 ([product.md](product.md), Prices). Only WIF is recorded, so other pools may differ.
- **Trades start in April 2025.** Three PumpSwap pools created 12, 17 and 20 months earlier returned trades from their first hour. The oldest, created 10 Apr 2025, had its first trade 12 minutes after creation ([data-tests.md §2](data-tests.md#2-trade-history-reaches-back-to-pumpswaps-launch)). `src/server/run.ts` treats April 2025 as the start of trade data and prices older fills on liquidity.
- **No future window.** `trades/range` refuses a range that ends in the future (`src/ingest/launches.ts`), so callers cap `to` at the current time (`src/server/run.ts`). The page says the same of server time. The status code is not recorded in the repo.
- **Newest first.** `trades/range` returns the newest trades first. A page holds at most 300, so the first page of a long window never reaches its oldest trade (`allTrades` in `src/ingest/coingecko.ts`, `scripts/day1/trade-depth.ts`).
- **Unknown query params are ignored.** A camelCase `beforeTimestamp` was dropped without an error, and bounded candle calls returned the newest candles ([data-tests.md](data-tests.md), opening section). `src/ingest/coingecko.test.ts` fails if a camelCase name comes back.
- **Dead pools keep their data.** Seven PumpSwap pools under $100 of reserve, 60 days old, all returned hourly candles and trades. Token OHLCV without `include_inactive_source` returned `404` on 2 of 5 of them ([data-tests.md §1](data-tests.md#1-dead-pools-keep-their-data-and-megafilter-thins-out-as-windows-age)).
- **`pool_fee_percentage` is null on every Solana pool checked.** It was null on all 256 cached pools on 5 Dec 2026, across every DEX. A run reads the fee from the pool's own program on Solana instead (`src/server/fees.ts`), keeps it on its result, and charges 25 bps with a warning only when that read fails or the program is one the reader does not know yet.
- **The composition is not the curve.** The `include_composition` balances sit 0.9% to 15% off the ratio the pool prices at, and the gap varies by pool. So the balances cannot stand in for the constant-product reserves ([data-tests.md §3](data-tests.md#3-the-composition-is-not-the-curve-so-the-exact-tier-stays-off)).
- **Search is cut to name matches.** A search answer holds only the pools whose names match the query, so a token's deepest pool can be missing from it. The picker reads each token's own pool list (section 8) for that reason (`tokenPools` in `src/ingest/coingecko.ts`, `src/server/tokens.ts`).
- **Megafilter filters.** Observed on 3 Dec 2026: `fdv_usd_min`, `fdv_usd_max` and `reserve_in_usd_max` are honoured together with `pool_created_hour_min`; `quote_token_addresses` returned no rows; `checks=on_coingecko` and `holder_count_min` did not filter as documented.
- **A stale pool can hold the most reserve.** DOG on Solana has a `DOG / SOL` pool with $96k in it and no volume, above its live $22k pool, so a sort on reserve alone picks a pool with no trading (`tokenPools` in `src/ingest/coingecko.ts`, `deepestPool` in `src/server/tokens.ts`).
- **Top traders answer 404 for a token out of range.** On 4 Dec 2026 BONK, created in December 2021, and wSOL both answered `404` with `{"status":{"error_code":404,"error_message":"Not found"}}`. WIF, POPCAT, JUP, PUMP, BOME, TSLAX and a three-day-old token each answered 50 wallets, most realized profit first, none at a loss (`topTraders` in `src/server/copy.ts`).
- **Top trader labels are empty.** `name`, `label` and `type` were null on all 350 wallets those seven tokens returned, with `include_address_label=true`. `unrealized_pnl_usd` and `token_balance` were null on most rows, though the page lists neither as nullable.
- **A few hundred trades separates people from programs.** Of the 301 distinct wallets in the 350 rows, 128 also appear with tens of thousands of trades on another token. One of them shows as few as 2,521 trades on a token, and every wallet between 1,000 and 2,500 trades made at least 3.5 trades a day since its token launched. **Copy a wallet** therefore tags a wallet with more than 1,000 trades on the token as automated (`AUTOMATED_TRADES` in `src/core/api.ts`), and marks one with more than 2,500 as too many to copy in full (`TOO_MANY_TRADES`), since no address known to trade by program shows fewer on a single token. A copy's read holds about 3,600 swap rows of every token the wallet traded, so a program that spreads its trades over many tokens escapes a mark set at that count. On PUMP, `9PHm2cYU…GVeaq` shows 2,700 trades, and its read over 30 days was cut after three days.
- **A token's winners are often dormant.** None of the eleven wallets WIF's list shows with fewer than 1,000 trades and at least one buy had a single swap in the 30 days to 4 Dec 2026, so a copy of each one reads nothing. The list therefore reads the last 30 days of its ten most profitable human wallets (`recentSwaps` in `src/server/copy.ts`, section 17 with `token` set), puts the ones with a buy to copy first, and says on each row what it found. The `token` parameter is honoured. On 4 Dec 2026 the call returned the 15 XTEN rows of a wallet whose list row counts 15 trades, and nothing else.

---

Open questions (not documented on the cited pages, and not settled by the repo):
- Per-endpoint credit cost, and whether error responses are billed. The client counts one credit per HTTP call, retries and error statuses included (`src/ingest/client.ts`). No page confirms that count.
- How far back minute and second candles go for pools other than WIF.
- Whether `trades/range` history depth differs by plan. Only the Analyst plan was tested.
- Dead-pool retention past about 60 days. The repo shows data kept at 60 days, and the pages say only "depending on pool tracking start" (OHLCV) and `include_inactive_source` (token pages).

---

## Calls the survivorship check adds

`src/server/cohort.ts` reads the trader's coin by contract (section 13), then CoinGecko's categories (section 14) and the chosen category's members (section 15), then the coins list (section 16), each reused from the cache for a day. The category is the most specific of the trader's coin categories with at least 15 members: a Solana kind such as Solana Meme, then a theme such as Dog-Themed, then Meme, then an ecosystem or an index. It reads the trader's token's info (section 12) and each peer's, which the exclusions that always apply hang on, and each peer's own pool list (section 8) through the picker's `deepestPool`. It reads one megafilter page (section 6), for pools at least as old as the period's start with `reserve_in_usd_max=1000` and sorted by creation, which is where dead pools are looked for. Then it reads multiple pools data (section 11) for the candidates' fees and reserves, tokens data by addresses (section 10) for their symbols, one page of an empty candidate's first day of hourly candles before its whole period, and the trades of each member's first quarter hour at the period's start, then its first hour, to fit the depth its row prices on. Observed on 3 Dec 2026 on WIF over 90 days: 10 peers from Solana Meme and 18 near-empty pools cost 80 credits on a cold cache and none on a warm one, in 22 seconds. A pool with under $1,000 in reserve may still trade, on Meteora DAMM v2 and CLMM pools, so death is dated from the pool's candles, not its reserve.
