# CoinGecko Onchain API reference for GeckoStrategy

Base URL `https://pro-api.coingecko.com/api/v3` (stated in every page's embedded OpenAPI `servers` block). Auth: header `x-cg-pro-api-key`, or query `x_cg_pro_api_key` (every page's `securitySchemes`). Timestamps are epoch **seconds** only where the page says so (OHLCV pages); all other timestamps below are ISO 8601 strings, per the response examples. All numeric prices/volumes/amounts in responses are JSON **strings**, per the examples and schemas. Per-call credit cost is **not documented** on any of the nine pages. Plan tiers below are from each page's banner and the [endpoint overview](https://docs.coingecko.com/reference/endpoint-overview.md). Nothing on any page addresses dead/delisted pools retaining data, except where noted per endpoint.

---

## 1. Pool OHLCV

Docs: https://docs.coingecko.com/reference/pool-ohlcv-contract-address.md, Analyst tier: all paid plans (unmarked in endpoint overview); history depth is plan-gated (below).

`GET /onchain/networks/{network}/pools/{pool_address}/ohlcv/{timeframe}`

| Param | In | Type | Req | Default | Allowed / limits |
|---|---|---|---|---|---|
| `network` | path | string | yes |, | network ID, `solana` |
| `pool_address` | path | string | yes |, | pool contract address |
| `timeframe` | path | string | yes | `day` | `day` \| `hour` \| `minute` \| `second` |
| `aggregate` | query | string | no | `1` | day: `1`; hour: `1`,`4`,`12`; minute: `1`,`5`,`15`; second: `1`,`15`,`30` |
| `before_timestamp` | query | integer | no |, | epoch seconds; returns candles up to and including the candle containing it; that candle may include trades after it |
| `limit` | query | integer | no | `100` | max `1000` |
| `currency` | query | string | no | `usd` | `usd` \| `token` (quote token) |
| `token` | query | string | no | `base` | `base` \| `quote` \| a token address (inverts the chart) |
| `include_empty_intervals` | query | boolean | no | `false` | fills gaps: OHLC = previous close, volume = 0 |

Response: `data{id, type:"ohlcv_request_response", attributes{ohlcv_list: number[][]}}`, `meta{base{name, symbol, coingecko_coin_id (string, nullable), address}, quote{same 4 fields}}`.
- `ohlcv_list` element order: `[timestamp, open, high, low, close, volume]`, all numbers.
- Timestamp: epoch seconds. Prices/volume: USD with default `currency=usd`, or quote-token-denominated with `currency=token` (page: "Return OHLCV in USD or quote token"; per-field units not split further).
- Nullable: `meta.base.coingecko_coin_id`, `meta.quote.coingecko_coin_id`.

Pagination: no cursor. Page back in time with `before_timestamp` = oldest `ohlcv_list` timestamp of the previous call minus 1 (page's stated recipe).
History/retention: max **6-month range per call**; Basic plan: past 6 months; **Analyst and above: September 2021 to present** ("depending on pool tracking start"). Dead-pool retention: not documented. DEX/network support: all GeckoTerminal networks (refers to `/onchain/networks`); no per-DEX restriction documented.

## 2. Token OHLCV

Docs: https://docs.coingecko.com/reference/token-ohlcv-token-address.md, **Analyst+** (Analyst, Lite, Pro, Enterprise).

`GET /onchain/networks/{network}/tokens/{token_address}/ohlcv/{timeframe}`

| Param | In | Type | Req | Default | Allowed / limits |
|---|---|---|---|---|---|
| `network` | path | string | yes |, | `solana` |
| `token_address` | path | string | yes |, | token contract address |
| `timeframe` | path | string | yes | `day` | `day` \| `hour` \| `minute` \| `second` |
| `aggregate` | query | string | no | `1` | same per-timeframe values as pool OHLCV |
| `before_timestamp` | query | integer | no |, | epoch seconds, same semantics as pool OHLCV |
| `limit` | query | integer | no | `100` | max `1000` |
| `currency` | query | string | no | `usd` | `usd` \| `token` |
| `include_empty_intervals` | query | boolean | no | `false` |, |
| `include_inactive_source` | query | boolean | no | `false` | include data from inactive pools, using the most recent swap |

Response: identical shape to Pool OHLCV (`data.attributes.ohlcv_list`, `meta.base`/`meta.quote` with nullable `coingecko_coin_id`). No `token` invert param on this endpoint.
Source pool: data comes from the token's **most liquid pool**; use Top Pools by Token Address to see which pool is used.
Pagination/history: same `before_timestamp` paging recipe; Analyst+ sees September 2021 to present ("depending on pool tracking start"); max 6-month window per call. Dead-pool retention beyond `include_inactive_source`: not documented. Earliest date for Basic: not documented (endpoint itself is Analyst+).

## 3. Trades within Time Range by Pool Address

Docs: https://docs.coingecko.com/reference/pool-trades-contract-address-range.md, **Analyst+**. Exact path is `trades/range` (not `trades/time_range`).

`GET /onchain/networks/{network}/pools/{pool_address}/trades/range`

| Param | In | Type | Req | Default | Allowed / limits |
|---|---|---|---|---|---|
| `network` | path | string | yes |, | `solana` |
| `pool_address` | path | string | yes |, |, |
| `from` | query | string | **yes** |, | ISO date `YYYY-MM-DD`, `YYYY-MM-DDTHH:MM`, or UNIX timestamp; page recommends ISO |
| `to` | query | string | **yes** |, | same formats; **window `from`→`to` ≤ 30 days**, both ends inclusive, neither later than current server time |
| `trade_volume_in_usd_greater_than` | query | number | no | `0` |, |
| `token` | query | string | no | `base` | `base` \| `quote` \| token address |
| `include_anomalous` | query | boolean | no | `false` |, |
| `cursor` | query | string | no |, | pass `meta.next_cursor` back unchanged |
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
Pagination: cursor on `meta.next_cursor` (string, `null` on last page) → pass as `cursor`. History depth: earliest covered trades not documented; max 30-day window per call. Network/DEX support: not restricted on this page.

## 4. Liquidity Events by Pool Address

Docs: https://docs.coingecko.com/reference/pool-liquidity-events-contract-address.md, **Analyst+**. Exact path is `liquidity_events` (not `liquidity_time_range`).

`GET /onchain/networks/{network}/pools/{pool_address}/liquidity_events`

| Param | In | Type | Req | Default | Allowed / limits |
|---|---|---|---|---|---|
| `network` | path | string | yes |, | **`solana` only** (see below) |
| `pool_address` | path | string | yes |, |, |
| `kind` | query | string | no | both | `add` \| `remove` |
| `volume_in_usd_greater_than` | query | number | no |, | must be a positive number |
| `cursor` | query | string | no |, | invalid/expired cursor → `400`; restart without `cursor` |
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

`GET /onchain/networks/{network}/pools/{address}` (path param is named `address` in the OpenAPI)

| Param | In | Type | Req | Default | Allowed / limits |
|---|---|---|---|---|---|
| `network` | path | string | yes |, | `solana` |
| `address` | path | string | yes |, | pool address |
| `include` | query | string | no |, | csv of `base_token`, `quote_token`, `dex` → top-level `included[]` |
| `include_volume_breakdown` | query | boolean | no | `false` | adds the three volume-breakdown objects |
| `include_composition` | query | boolean | no | `false` | surfaces base/quote balance and liquidity value |

Response: `data{id, type:"pool", attributes, relationships}` + `included[]` when `include` is set.
Core `attributes` (required set): `base_token_price_usd`, `base_token_price_native_currency`, `quote_token_price_usd`, `quote_token_price_native_currency`, `base_token_price_quote_token`, `quote_token_price_base_token` (all string; native-currency field = network native currency, SOL for `solana` [from the example, where the SOL quote shows `quote_token_price_native_currency: '1.0']`); `address`, `name` (with fee tier), `pool_name` (without fee tier), `pool_fee_percentage` (nullable string), `pool_created_at` (ISO string), `fdv_usd` (nullable), `market_cap_usd` (**null for unverified tokens**), `price_change_percentage{m5,m15,m30,h1,h6,h24}` (strings), `transactions{m5…h24 → {buys, sells, buyers, sellers}}` (integers), `volume_usd{m5…h24}` (strings), `reserve_in_usd` (string), `locked_liquidity_percentage` (nullable string, **updated daily**), optional `launchpad_details` for bonding-curve pools: `{graduation_percentage: number, completed: boolean, completed_at: string|null, migrated_destination_pool_address: string|null}`.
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

`GET /onchain/pools/megafilter`, up to **20 pools per page**; `dexes` usable only with a single `networks` value.

| Param | In | Type | Req | Default | Allowed / limits |
|---|---|---|---|---|---|
| `networks` | query | string | no |, | csv of network IDs, e.g. `solana` |
| `dexes` | query | string | no |, | csv of DEX IDs; only when one `networks` value |
| `quote_token_addresses` | query | string | no |, | csv, **max 50 addresses** |
| `quote_token_preset` | query | string | no |, | enum: `rwa_stock` |
| `include` | query | string | no |, | csv of `base_token`, `quote_token`, `dex`, `network` |
| `page` | query | integer | no | `1` |, |
| `sort` | query | string | no | `h6_trending` | see list below |
| `fdv_usd_min` / `fdv_usd_max` | query | number | no |, |, |
| `reserve_in_usd_min` / `reserve_in_usd_max` | query | number | no |, |, |
| `h24_volume_usd_min` / `h24_volume_usd_max` | query | number | no |, |, |
| `pool_created_hour_min` / `pool_created_hour_max` | query | number | no |, | **creation window: pool age in hours** (units: hours, not timestamps) |
| `tx_count_min` / `tx_count_max` | query | integer | no |, |, |
| `tx_count_duration` | query | string | no | `24h` | `5m` \| `1h` \| `6h` \| `24h` |
| `buys_min` / `buys_max`, `buys_duration` | query | int / string | no | dur `24h` | duration enum as above |
| `sells_min` / `sells_max`, `sells_duration` | query | int / string | no | dur `24h` | duration enum as above |
| `price_change_percentage_min` / `_max`, `price_change_percentage_duration` | query | number / string | no | dur `24h` | duration enum as above |
| `buy_tax_percentage_min` / `_max`, `sell_tax_percentage_min` / `_max` | query | number | no |, |, |
| `holder_count_min` / `_max` | query | integer | no |, |, |
| `top_10_holders_percentage_min` / `_max` | query | number | no |, |, |
| `checks` | query | string | no |, | csv of `no_honeypot`, `good_gt_score`, `on_coingecko`, `has_social` |
| `include_unknown_honeypot_tokens` | query | boolean | no | `false` | only with `checks` containing `no_honeypot`; **not supported for Solana** |

`sort` values (full enum): `m5_trending`, `h1_trending`, `h6_trending`, `h24_trending`, `h24_tx_count_desc`, `h24_tx_count_asc`, `h24_volume_usd_desc`, `h24_volume_usd_asc`, `m5_price_change_percentage_asc`, `h1_price_change_percentage_asc`, `h6_price_change_percentage_asc`, `h24_price_change_percentage_asc`, `m5_price_change_percentage_desc`, `h1_price_change_percentage_desc`, `h6_price_change_percentage_desc`, `h24_price_change_percentage_desc`, `fdv_usd_asc`, `fdv_usd_desc`, `reserve_in_usd_asc`, `reserve_in_usd_desc`, `price_asc`, `price_desc`, `pool_created_at_desc`.

Response row shape (shared `Pool` schema): `data[]` items `{id, type:"pool", attributes, relationships}` with `relationships{base_token, quote_token, network, dex}` each `data{id,type}`; optional top-level `included[]` of token/dex/network objects (`attributes{address, name, symbol, decimals, image_url (nullable), coingecko_coin_id (nullable), coingecko_asset_platform_id}`). `attributes` carries the same pool fields as endpoint 7 below (`reserve_in_usd` nullable here; `token_price_usd` appears in the shared schema but is documented as "present when querying pools by token address"). `market_cap_usd` null for unverified tokens. Pagination: `page` only; no cursor documented. History: not a historical endpoint; DEX/network support: all networks, any DEX filter combination within one network.

## 7. New Pools by Network

Docs: https://docs.coingecko.com/reference/latest-pools-network.md, all paid plans; **pagination beyond 10 pages requires Analyst+**.

`GET /onchain/networks/{network}/new_pools`

| Param | In | Type | Req | Default | Allowed / limits |
|---|---|---|---|---|---|
| `network` | path | string | yes |, | `solana` |
| `include` | query | string | no |, | csv of `base_token`, `quote_token`, `dex` |
| `page` | query | integer | no | `1` | pages beyond 10 need Analyst+ |
| `include_gt_community_data` | query | boolean | no | `false` | adds sentiment votes + suspicious-report data |

Response: `data[]` of `{id, type:"pool", attributes, relationships}` (relationships: `base_token`, `quote_token`, `dex`). `attributes`: `base_token_price_usd`, `base_token_price_native_currency` (nullable), `quote_token_price_usd`, `quote_token_price_native_currency` (nullable), `base_token_price_quote_token` (nullable), `quote_token_price_base_token` (nullable), `address`, `name`, `pool_created_at` (ISO string), `fdv_usd` (nullable), `market_cap_usd` (nullable), `price_change_percentage{m5…h24}` (strings), `transactions{m5…h24 → {buys, sells, buyers, sellers}}` (integers), `volume_usd{m5…h24}` (strings), `reserve_in_usd` (nullable string; example shows a negative value), plus with `include_gt_community_data=true`: `sentiment_vote_positive_percentage` (number), `sentiment_vote_negative_percentage` (number), `community_sus_report` (integer). `included[]`: token objects `{address, name, symbol, decimals, image_url (nullable), coingecko_coin_id (nullable)}` and dex objects `{name}`.
Coverage: **pools created within the past 48 hours only**; up to **20 pools per page**. Pagination: `page` param; no cursor field documented on this page. Dead-pool retention: not documented.

## 8. Trades by Wallet Address

Docs: https://docs.coingecko.com/reference/wallet-trades.md, **Analyst+**.

`GET /onchain/networks/{network}/wallets/{address}/trades` (path param named `address`)

| Param | In | Type | Req | Default | Allowed / limits |
|---|---|---|---|---|---|
| `network` | path | string | yes |, | `solana` |
| `address` | path | string | yes |, | wallet address |
| `token` | query | string | no |, | token contract address; only trades involving it |
| `from` | query | string | no |, | with `to` only; ISO `YYYY-MM-DD`, `YYYY-MM-DDTHH:MM`, or UNIX timestamp |
| `to` | query | string | no |, | **must be provided together with `from`**; window ≤ 30 days; omit both → most recent 7 days; providing only one → `400` |
| `include_anomalous` | query | boolean | no | `false` |, |
| `cursor` | query | string | no |, | invalid/expired cursor → `400`; restart without `cursor` |
| `per_page` | query | integer | no | `100` | valid `1...300` |

Response: `data[]` (type `"trade"`), `meta{next_cursor}` (string, nullable, required in schema). Row `attributes`:
- `pool_address` (string), `pool_dex` (DEX id string), `block_number` (integer), `block_timestamp` (string, date-time, ISO)
- `tx_hash`, `tx_from_address` (strings)
- `kind`: `buy` \| `sell`
- `from_token_address`, `to_token_address`, `from_token_amount`, `to_token_amount` (strings; amounts in token units)
- `price_from_in_usd`, `price_to_in_usd` (USD), `price_from_in_currency_token`, `price_to_in_currency_token` (pool currency token), `volume_in_usd` (USD), all strings
- `is_anomalous` (boolean)

Fee/gas/total fields: **not documented**. Nullable row fields: none declared. Pagination: cursor on `meta.next_cursor` → `cursor` param. Default lookback 7 days, max window 30 days per call. Earliest covered history: not documented.

## 9. PnL by Wallet Address

Docs: https://docs.coingecko.com/reference/wallet-pnl.md, **Analyst+**.

`GET /onchain/wallets/{address}/pnl`

| Param | In | Type | Req | Default | Allowed / limits |
|---|---|---|---|---|---|
| `address` | path | string | yes |, | wallet address |
| `networks` | query | string | **yes** |, | csv of network IDs; **all networks in one request must share the same VM family**, else `400` (`solana` alone is valid) |
| `sort` | query | string | no | `realized_pnl_usd_desc` | `realized_pnl_usd_desc` \| `unrealized_pnl_usd_desc` \| `total_buy_usd_desc` \| `total_sell_usd_desc` |
| `page` | query | integer | no | `1` |, |
| `per_page` | query | integer | no | `100` | valid `1...300` |

Response: `data{id (wallet address), type:"wallet_pnl", attributes}`, no `meta`; page-based pagination only. `attributes`:
- `wallet_address`: string
- `total_realized_pnl_usd`: string (USD, all-time, requested networks only)
- `total_unrealized_pnl_usd`: string (USD, same scope)
- `total_tokens`: integer (tokens traded across requested networks)
- `networks[]`: `{network: string, realized_pnl_usd: string, unrealized_pnl_usd: string, tokens: integer}`, only networks where the wallet traded
- `token_stats[]`, one per token: `network` (string), `address` (token contract), `name`, `symbol` (strings), `decimals` (integer), `realized_pnl_usd` (string), `unrealized_pnl_usd` (**string, nullable**, null with no open position, per example), `average_buy_price_usd`, `average_sell_price_usd` (strings, USD), `total_buy_count`, `total_sell_count` (integers), `total_buy_token_amount`, `total_sell_token_amount` (strings, token units), `total_buy_usd`, `total_sell_usd` (strings, USD)

Lookback: all-time PnL; no time-range parameters documented. Timestamps: none in the response.

---

Open questions (all "not documented" on the cited pages): per-endpoint credit costs; earliest trade/wallet-trade history dates; dead/delisted-pool data retention beyond OHLCV's "pool tracking start" and token-OHLCV's `include_inactive_source`; whether `trades/range` history depth differs by plan.