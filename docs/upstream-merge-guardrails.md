# Upstream merge guardrails (dsh-only fork)

This file is part of the project contract. **Read it before fetching or merging
anything from `upstream`.** It records the fork's intentional changes, why they
exist, and how to resolve conflicts without losing them.

If this file and an upstream README/AGENTS/doc disagree, this file and the
`dsh`-only fork policy win.

## 1. Non-negotiable fork invariants

1. **dsh is the only supported host.**
   `pi/`, `openclaw/`, `hermes/`, `mcp_host/`, `typings/openclaw/`,
   `scripts/tool-calls.mjs` and `tools/tool_schemas.json` must not be
   reintroduced. Also do not reintroduce their tests, docs, workflows, stubs or
   package entries.
2. **The dsh adapter owns its tool definitions.**
   Every model tool is an inline `defineTool(...)` / `pyTool(...)` block in
   `dsh/index.ts`, with its own `keywords`. Do not switch to upstream's shared
   `tool_schemas.json` + `tool-calls.mjs` indirection.
3. **Current tool count is 83 and skills count is 26.**
   The canonical names are in `tests/fixtures/dsh-tool-names.json`. The
   generated keyword inventory is `docs/tool-keywords.md`.
4. **The dashboard is a fork-specific UI, not upstream's dashboard.**
   It is A-share-breadth-only, has 120-day watchlist/index charts, intraday
   cards, a credentials editor, and a version/update hint. Do not replace it
   with upstream `dsh/web/` files. Do not add HK/US breadth or the upstream
   `#pulse` strip.
5. **The Python core keeps the fork's data-path, credentials and source policy.**
   `DSH_HOME` paths, the credential-file loader, `lean`/`full` source profiles,
   akshare rename shims, removed providers, and the healthcheck/canary contract
   are custom. Preserve them when merging upstream `tools/`.
6. **Only the dsh npm package is published.**
   Fork names are `@leev313217559/stock-analysis-plugin` (private root dev
   workspace) and `@leev313217559/dsh-stock-analysis` (published bundle).
   Do not restore root/PyPI/OpenClaw publishing. Only three workflows are
   maintained: `ci.yml`, `canary.yml`, `custom-release.yml`;
   `autofix.yml` and `publish.yml` are intentionally deleted.
7. **Never merge upstream wholesale.**
   `git merge upstream/main` or a blind `git checkout --theirs` on `dsh/`,
   `tests/`, `README.md`, `AGENTS.md`, `package.json`, `pyproject.toml` or
   `.github/workflows/` will destroy fork work. The only exception is a
   **tree-identical synthetic merge** used solely to record already-reviewed
   commits as ancestors (see "Recorded skips: synthetic merge").
8. **After every merge, the dsh-only shape must still be true.**
   Run the verification checklist in section 6 before pushing.

## 2. Customization inventory

### Chronology (why this fork looks the way it does)

| period / commit(s) | fork customization |
|---|---|
| `5f9b66c`, `0f7c220` | Renamed packages to `@leev313217559/*`; added the independent `custom-v*` tarball release; stopped depending on upstream CI for release builds. |
| `3519ee5`, `b90b694`, `a285b25`, `ceefdd3` | Added akshare 1.20.44+ rename shims, compatibility tests, and Python 3.10 aliases. |
| `02a70c2` | Made dsh-only e2e skip cleanly when LLM secrets are absent. |
| `4cf6683` | Added data-source healthcheck, scheduled canary, canary issue reporting and Dependabot. |
| `512fa85` | Added `lean`/`full` source profiles, contract fixtures and source audit. |
| `aa7094f`, `65c9285` | Removed baostock, TIAA/youzhiyouxing, extra search clients and some sentiment; then deliberately restored key-gated adanos and wired Xueqiu token. |
| `e2c0231`, `7d8938f`, `8428b35`, `ece5f64` | Added `$DSH_HOME` credential loading, unified data paths, the dashboard credentials editor and settings behavior. |
| `204d4bd`, `3a62116`, `6fbf9a5`, `fcb4c66`, `ab82b09` | Added inline tool keywords, the alias index, eager core tools, Chinese query normalization, keyword audit/export, docs and search-case fixtures. |
| `1a77d11`, `b108953`, `b09f787`, `c498880`, `a3b2c12`, `8a85fbc` | Reworked the dashboard: intraday cards, 120-day watchlist/index charts, compact layout, delay tooltip, docs/screenshots. |
| `98d2a9e`, `bba4ae7`, `ba73c4f` | Historical canary fixes (Shenzhen index fallback, unpriced breadth warning, fast snapshot); the fast-snapshot/index-fallback code was later superseded by upstream #91. |
| `6f3f5a4` | Removed all non-dsh hosts, host tests/docs/workflows and shared schema indirection; made the repo and packaging dsh-only. |
| `5a9bdea`, `cace5d3`, `3a1e84d`, `1427321`, `655ec48` | Ported upstream CDS, full-market-table removal, version hint, batch quotes; dropped legacy baostock again. These are fork integrations, not wholesale upstream merges. |
| upstream #94–#97 | Batch klines by region (keeping our 120-bar count), dsh rc.4 dependency bump and trade-only tab dot, TradingView HK/US snapshot fallback, Python <3.12 test skip. Baostock and host-only parts were not taken. |
| upstream #98–#100 | #98 fund/advisory watchlist: skipped (TIAA policy; fund NAV not needed). #99 UI polish: skipped; only the client effect/background cleanup was taken. #100 faster update checks: accepted (1 h cache, 30 s retry, npmmirror fallback). |
| upstream #103–#107 | #103 HK market-data/Stock Connect recovery: accepted. #105 upstream AGENTS reorganization: skipped (multi-host and would overwrite our dsh-only AGENTS). #107 workflow lint/release preflight: skipped (depends on deleted upstream workflows/packaging). |
| upstream #108 | Accepted core features: HK/US risk and sectors, macro anchors (new inline `get_macro_anchors`; tool count 76), portfolio/DCA backtest, signal/risk/SEC fixes. The dsh dashboard search API was kept; its upstream UI/layout changes were skipped to preserve our A-only/120-day dashboard. MCP/host adapter changes and TIAA fund helpers were not taken. |
| upstream #111 | Accepted: new inline `analyze_intraday_t0` (tool count 77) and its `intraday-support-t0` skill (22 total), opt-in `liquidity_a`/`liquidity_hk` groups on `get_macro_anchors`, report `macro_liquidity` schema/templates, and the shared `JsonArgumentParser`/`socket_timeout` refactor. Host adapters, `tool_schemas.json`, `tool-calls.mjs` and upstream dashboard/UI changes were not taken. |
| upstream #112 | Accepted: thread-local pooled HTTP (`http_get`/`http_post` with keep-alive and no response-cookie persistence), batched quotes/calendar, parallel hot-path I/O, dashboard static-asset ETag/304 and watchlist stat caching, per-region quote batches. Skipped: reintroduced Brave/Bocha/SerpAPI clients, old adanos `/sentiment/*` Bearer routes, upstream AGENTS/perf-skill guidance, and `sparkCache` UI caching that the fork does not have. |
| upstream #116–#127 | Accepted: sina/legu fallbacks for sector_flow and A-share market_stats, hardened market data/backtests, main/retail capital-flow split + score, DSH 0.3 `AgentToolRegistry` discovery (with legacy `when`), Python `tool_dispatch.json`/worker pooling and module splits. Skipped: reintroduced baostock/TIAA, upstream multi-host files/CI, removed search providers, and upstream web dashboard/module UI (fork dashboard kept; upstream web helper modules remain unused). |
| upstream #128–#135 | Accepted: dashboard worker pool (`dsh/worker-pool.ts`) wired into fork registration, Python backtest/stock_data/module splits, portfolio/quote/watchlist fixes, six new stateless research tools + four skills (83 tools/26 skills), analyst consensus/surprise/financial quality/reverse DCF, DSH client drag fixes, icon/locale metadata and report templates. Skipped: host files/CI, upstream web UI (fork app/index/style kept), upstream dependency refresh (`tools/requirements.txt` and root deps kept at fork versions), README rewrite, and upstream `*` peer policy is taken only in `dsh/package.json`. |

The inventory below describes the **current** state; the chronology is for
understanding why a later upstream change may conflict.

### Recorded skips: synthetic merge

Upstream `#98` (fund NAV/advisory portfolios), `#99` (dashboard UI polish,
section caching, undo), `#100` (faster update checks), `#105` (upstream AGENTS
rewrite) and `#107` (workflow lint/release preflight) are intentionally not
applied as commits. To stop GitHub showing the fork permanently "behind" and to
advance the merge base, `custom`/`main` contain **two synthetic merge commits**
whose trees are byte-identical to the preceding fork commit:

| synthetic merge | tree identical to | second parent | records |
|---|---|---|---|
| `6f3fb3c` | `8b80bee` | `988404d` | #98/#99/#100 |
| `dd2dafa` | `5b22042` | `af8c2dc` | #105/#107 (`d9baf3b` is an ancestor) |

Rules for these commits:

- They import **no** upstream files and change **no** code. The tree before and
  after each merge must be identical.
- They are history/merge-base markers, not permission to take the skipped
  commits wholesale.
- #98 is still skipped (TIAA/advisory policy; fund NAV not needed).
- #99 is still skipped except the client `ctx.effect`/iframe-background cleanup
  that was ported manually.
- #100's update-check logic was ported manually and is present in
  `dsh/dashboard.ts`.
- #105/#107 remain skipped; do not restore upstream `AGENTS.md`, `autofix.yml`
  or `publish.yml` because their commits are now ancestors.
- If these features are needed later, port them explicitly; do not "unskip"
  a synthetic merge or use it to justify restoring skipped code.

A future upstream merge should use the latest upstream tip already recorded in
this history (`fa993ea` as of 2026-12-19, or newer once merged) as the merge
base. It must still resolve conflicts by the rules below; the synthetic merges
only remove the misleading "behind N" state and the need to revisit the same
skipped commits.

### A. Host surface and repository shape

| Customization | Current files / behavior | Merge rule |
|---|---|---|
| dsh-only host surface | `pi/`, `openclaw/`, `hermes/`, `mcp_host/`, `typings/openclaw/`, `scripts/tool-calls.mjs`, `tools/tool_schemas.json` are intentionally absent | Keep deleted. Upstream re-adds them as modify/delete conflicts; resolve deletions. |
| Host tests/e2e/docs removed | Pi/OpenClaw/Hermes/MCP integration tests, host e2e, `docs/*-integration.md`, `docs/mcp.md`, host OpenClaw manifest references | Keep deleted; do not port their test fixtures. |
| Root package is a private dev workspace | `package.json`: `private: true`, no `main`/`pi`/`files`/`build:openclaw`, dsh-only scripts | Keep private and dsh-only; take only dependency/version facts from upstream. |
| Python packaging is tools-only | `pyproject.toml`: no hatch build, no `hermes`/`mcp_host` packages, no PyPI entry points | Keep tools-only metadata. Do not restore `build-system`/Hermes entry points. |
| dsh-only CI | `.github/workflows/ci.yml`: Python matrix + dsh/compat/e2e/build; no host matrix | Keep host jobs out. Preserve e2e secret-skip behavior. |
| dsh-only CI/release | Only `.github/workflows/ci.yml`, `canary.yml` and `custom-release.yml` are allowed. `autofix.yml` and `publish.yml` were deliberately deleted (never used; publish conflicts with `custom-v*` release). | Never restore `autofix.yml` or `publish.yml`; do not take upstream workflow files wholesale. |
| Fork documentation | `README.md`, `AGENTS.md`, `dsh/README.md`, `docs/source-profiles.md`, `docs/source-audit.md`, `docs/tool-keywords.md` are fork-oriented | Keep ours; port only factual upstream changes manually. |
| Fork screenshots | `docs/images/dsh-dashboard-*.png` are the fork's screenshots | Do not overwrite with upstream old screenshots. |

### B. dsh adapter, tools and discovery

| Customization | Current files / behavior | Merge rule |
|---|---|---|
| Inline tool definitions | `dsh/index.ts` has 83 inline tool blocks with `script`/`argv`, output renderers and `keywords`; no shared schema lookup | New upstream tools must be ported manually into inline blocks. Never replace `dsh/index.ts` with upstream's schema-driven adapter. |
| Inline keyword metadata | Each tool has `keywords`; discovery derives the alias index from them | Preserve keywords when porting a tool; update `docs/tool-keywords.md` via the export script. |
| Eager core tools | `dsh/discovery.ts` `CORE_TOOLS`: `get_quote`, `get_kline`, `get_market_indices`, `get_market_stats`, `get_market_review`, `get_sector_rankings`, `get_limit_up_pool`, `get_macro_anchors`, `detect_market_regime`, `get_capital_flow`, `get_technical_analysis`, `get_news` stay visible without search | Do not merge upstream's discovery wholesale; keep core-eager behavior. |
| DSH discovery API | `dsh/discovery.ts` supports 0.3 `AgentToolRegistry` (with `ctx.tools.include`/refresh) and the upstream 0.2.2 `when` fallback; root dev deps are 0.3.0-rc.2 | Keep both paths; do not restore removed `ToolRegistrationOptions`/`ctx.tools.resolve()`/`schemas()` hooks or narrow the upstream peer ranges. |
| Chinese-normalized discovery | `stock_tool_search` normalizes Chinese functional terms, keeps finance abbreviations/codes, uses weighted terms, bigrams and an alias table | Preserve. Upstream's simpler scoring/description must not overwrite it. |
| Tool count is coupled | `dsh/index.ts` (83) + `tests/fixtures/dsh-tool-names.json` (83) + `tests/test_dsh_discovery.ts` (83) + `scripts/export-tool-keywords.mjs` hardcoded 83 + README/AGENTS/dsh README counts | When upstream adds/removes a tool, update **all** of these in the same change. |
| Tool names without host manifest | `tests/fixtures/dsh-tool-names.json` replaces upstream's use of `openclaw/openclaw.plugin.json` | Keep the fixture; do not restore manifest reads in dsh tests. |
| Keyword tooling | `scripts/audit-tool-keywords.mjs`, `scripts/export-tool-keywords.mjs`, `scripts/lib/tool-keywords.mjs`, `docs/tool-keywords.md`, `tests/fixtures/tool-search-cases.json` | Keep; port data changes only. `export` must fail if the count/parser is wrong, not silently truncate. |
| dsh research presets | `dsh/research-role.ts`, `dsh/research.patch.yml`, `dsh/deepseek-search.patch.yml`; package ids use the fork package name | Preserve fork package ids in patch files. |

### C. Dashboard and browser UI

| Customization | Current files / behavior | Merge rule |
|---|---|---|
| A-share breadth only | `dsh/dashboard.ts` has a single `stats` slot; `dsh/web/index.html` has no `#pulse`; `CN_INDEX_SYMBOLS` is only `sh000001`, `sz399001`, `sz399006` | Do **not** merge upstream `STATS_MARKETS`/HK/US breadth, `#pulse`, or the 6-code CN index list. This is an explicit product decision. |
| 120-day charts | Watchlist trend is 120 days; index cards use `index_chart.py --days 120` with intraday, MA5/MA20/MA60, volume, OHLC and hover details | Preserve `tools/index_chart.py`, `chartJob`, chart SVG code and 120-day commands. Do not let upstream's 30-day chart replace them. |
| Dashboard layout | Flattened index section, compact session row, exact delay badge/tooltip, index tiles, A-share-only stats panel | Keep our `dsh/web/app.ts`, `style.css` and `index.html`; port only genuinely relevant upstream fixes manually. |
| Credentials editor | Dashboard settings modal + `/api/config`; reads/writes `$DSH_HOME/stock-analysis.env`; atomic write, mode 600, mtime conflict check, same-origin guard | Preserve endpoints, security checks and config template. Do not accept upstream path-only config changes. |
| Version/update hint | Footer shows installed package version; npm latest check caches success for 1 h, retries after 30 s, falls back to npmmirror; header pill opens the plugin page; fork GitHub URL | Was ported from upstream with fork adaptations (#90/#100). Keep the hint, retry/fallback and fork URL; merge upstream logic only if it does not regress. |
| Batch quotes/klines | `dsh/dashboard.ts` coalesces due quotes into one `stock_data.py quotes` process per region and trends into one `klines` process per region (120-bar count); per-symbol slots/backoff remain, and static assets/watchlist use stat+ETag caching | Upstream #93/#94/#112, already integrated with our UI. Keep per-region batches, both cache paths and our 120-bar count; do not revert to per-symbol `quote`/`kline` subprocesses. |
| Local-only security | Dashboard accepts only fixed routes/parameters; no arbitrary Python/script execution; same-origin checks | Do not add generic proxy/script endpoints while merging dashboard changes. |

### D. Python data layer, credentials and paths

| Customization | Current files / behavior | Merge rule |
|---|---|---|
| `DSH_HOME` layout | `tools/_paths.py`, `dsh/paths.ts`: config `$DSH_HOME/stock-analysis.env`; state `$DSH_HOME/stock-analysis/`; per-file env overrides for tests | Preserve; upstream's `Path.home()`/`~/.stock-analysis` defaults must not return. |
| Credential file loader | `tools/_credentials.py`; loaded by `utf8_stdio()` in every CLI; `KEY=VALUE`, comments, quotes, real env wins; never log values | Preserve loader and startup call. Do not replace with host-specific credential code. |
| Unified state paths | `tools/_cache.py`, `watchlist.py`, `signal_tracker.py`, `market_review.py` use `_paths.data_dir()` | Preserve `$DSH_HOME` resolution and env overrides. |
| Source profiles | `tools/sources.py`: `DATA_SOURCE_PROFILE=lean` default, `full` for upstream chains; `_yf_failover` applies profile; tests default to `full` | Preserve `LEAN`, `LABEL_CAPABILITIES`, `select`/`select_for_label` and the `_yf_failover` hook. Do not flatten chains. |
| Python tool dispatch | Upstream #127 adds `tools/tool_dispatch.json`, `_inproc.py`, `_worker.py`, `_stock_codes.py`, `_risk_form4.py`; large tools call the in-process worker/dispatch path | Keep these upstream modules and dispatch data; merge fork policy (paths/credentials/source profiles) into them rather than reverting to per-tool ad-hoc dispatch. |
| Provider policy | Removed: baostock, TIAA/youzhiyouxing, Brave/Bocha/SerpAPI search clients. Kept key-gated: adanos, Xueqiu, tushare, longbridge, finnhub, alphavantage, lixinger; baidu hot-stock backstop; efinance fund-flow backstop | Do not re-add removed providers while merging. Adanos stays key-gated; Xueqiu uses `XUEQIU_TOKEN`. |
| akshare compatibility | `_ak_any` in `stock_data.py`, `index_hist_csindex`/`index_value_csindex` in `value_data.py`, renamed calendar/spot APIs; `tests/conftest.py` aliases old CSI names for Python 3.10; `tests/test_akshare_api_compat.py` guards | Keep shims and compat test. Upstream may use a single name; resolve both names. |
| A-share market-stats degradation | Upstream #116 `_market_stats_a` keeps breadth with per-field warnings when push2 turnover/movers fail, and falls back to legu when eastmoney breadth is unavailable. The fork's old Tencent turnover fallback was dropped in favor of upstream. | Keep the upstream partial-success/warnings behavior; do not reintroduce `_a_turnover_tencent`. |
| Removed legacy K-line fallback | `tools/stock_data.py` chain is akshare → tushare → efinance → tencent (no baostock); `tools/requirements.txt` has no baostock | Keep baostock out. The old canary/fast-snapshot workarounds were superseded by upstream #91; do not restore them. |
| Contract fixtures | `tests/fixtures/contracts/` + `tests/test_output_contracts.py` assert normalized CLI shapes offline | Preserve fixtures/test; update deliberately only when a contract intentionally changes. |
| Search/sentiment | `tools/search_intel.py`: Tavily + SearXNG; adanos X-API-Key endpoints; Xueqiu token-gated | Preserve provider set/routes; don't restore removed search clients. |

### E. Reliability, CI and healthcheck

| Customization | Current files / behavior | Merge rule |
|---|---|---|
| Production healthcheck | `scripts/healthcheck.py` runs real CLI checks; transient/rate-limit/HTML gateway warnings; hard failures exit nonzero | Preserve check names, transient markers, JSON shape and exit semantics. |
| Scheduled canary | `.github/workflows/canary.yml`: weekdays, hard-failure issue open/update, recovery close, artifact; `tests/test_healthcheck.py` | Keep workflow; port upstream fixes only after adapting to current check names/fields. |
| Dependabot | `.github/dependabot.yml` for pip/npm/GitHub Actions | Keep. |
| Fork-friendly e2e | `ci.yml` e2e jobs skip when LLM secrets absent; no host matrix; `e2e-host` only dsh | Keep skip behavior. |
| Baostock-free CI | CI installs `tools/requirements.txt` only; baostock is not there | Never add a test that needs an optional dependency not in requirements. This caused a red CI on commit 1427321. |
| Canary diagnostics | Healthcheck should not fail on unpriced breadth rows; old `fast snapshot`/Shenzhen fallback fixes are historical, superseded by the #91 server-side stats refactor | Do not blindly restore old snapshot helpers; validate against current `market_stats`. |

### F. Packaging and release

| Customization | Current files / behavior | Merge rule |
|---|---|---|
| Fork package names | `@leev313217559/stock-analysis-plugin` (private root), `@leev313217559/dsh-stock-analysis` (published dsh bundle) | Keep names, repository URL and patch ids. |
| Custom tarball release | `.github/workflows/custom-release.yml`, tags `custom-v*`, manual version input; builds/stages/packs dsh payload | Keep workflow; do not replace with upstream release. |
| Payload staging | `dsh/` gets `tools/`, `skills/`, `schemas/`, `templates/`, `strategies/`, `scripts/` copied (symlinks in dev; copies in release) | Preserve staging and verification; dsh package must include tools/scripts. |
| dsh manifest | `dsh/package.json` `dsh.bundle.patch`, `files`, exports, peer deps | Keep fork name and payload list. |
| Version sync | `scripts/sync-version.sh` updates pyproject + root + `dsh` only; `scripts/setup-python.mjs`/`venv-python.mjs` have no OpenClaw logic | Do not restore OpenClaw/PyPI version handling. |
| Release guards | `custom-release.yml` checks the fork package id, `dist/index.js`, patch files, web assets, LICENSE and the packed payload | Preserve checks; adapt only paths if packaging changes. |

### G. Tests, fixtures and docs to keep

These are fork-specific and must not be dropped when taking upstream test changes:

- `tests/fixtures/dsh-tool-names.json` (83 names)
- `tests/fixtures/tool-search-cases.json`
- `tests/fixtures/contracts/` + `tests/test_output_contracts.py`
- `tests/test_akshare_api_compat.py`
- `tests/test_credentials.py`, `tests/test_paths.py`
- `tests/test_source_profiles.py`, `tests/test_healthcheck.py`
- `tests/test_index_chart.py`
- `tests/test_dsh_dashboard.ts`, `tests/test_dsh_discovery.ts`, `tests/test_dsh_integration.ts`, `tests/test_dsh_web_poll.ts`
- `docs/source-audit.md`, `docs/source-profiles.md`, `docs/tool-keywords.md`
- `tests/conftest.py`: `DATA_SOURCE_PROFILE=full`, `STOCK_ANALYSIS_ENV_FILE=/dev/null`, Python 3.10 CSI aliases, SEC test throttle stub

## 3. Historical decisions and superseded code

These were intentional at the time but are **not** current code; do not
reintroduce them just because an old branch/commit mentions them:

- **Fast efinance market-stats snapshot / Shenzhen index fallback** (commits
  `ba73c4f`, `98d2a9e`): superseded by upstream #91's server-side filtered
  stats and index queries. The canary now validates the current
  `market_stats`/`index_chart` paths. The later `_market_stats_a` partial
  fallback (Tencent turnover + optional movers) is a separate robustness fix;
  keep it, but do not reintroduce the old full-table snapshot path.
- **Unpriced breadth rows as canary warning** (`bba4ae7`): keep the *policy*
  (warn, don't hard-fail), but the old breadth implementation is not current.
- **Adanos removal**: it was removed then deliberately restored (`65c9285`).
  Current policy is key-gated adanos; do not remove it again without an explicit
  decision.
- **baostock removal**: was removed, accidentally reintroduced by upstream #91,
  removed again in `655ec48`. Keep it removed.
- **TIAA / youzhiyouxing**: removed from code and tests; do not restore the old
  portfolio metadata path.
- **Upstream #90 (dashboard version/update)**: we keep only the version/update
  hint; upstream's HK/US breadth and layout changes are intentionally not
  merged (A-only product decision).
- **Upstream #91 (full-market table removal)**: accepted core refactor; do not
  restore full-market snapshots.
- **Upstream #92 (CDS/asymmetric risk)**: accepted; `get_cds_index` is now an
  inline dsh tool (75th), with keywords/tests. `get_macro_anchors` is the 76th.
- **Upstream #93/#94 (batch quotes, klines and caches)**: accepted and
  integrated with our dashboard; keep the 120-bar count. Do not revert to
  per-symbol quote/kline subprocesses.
- **Upstream #96 (TradingView HK/US fallback)**: accepted; keep the provider
  helper refactor and source-profile behavior.
- **Upstream #98 (fund NAV/advisory watchlist)**: skipped. Fund NAV is not
  needed, and the advisory portfolio/TIAA path violates the removed-provider
  policy. Do not re-add it without an explicit product decision.
- **Upstream #99 (dashboard UI polish)**: not merged. It reintroduces `#pulse`
  and HK/US breadth and rewrites our layout. Only the client `ctx.effect`
  cleanup/iframe background fix was taken.
- **Upstream #100 (faster update checks)**: accepted; keep the 1 h success
  cache, 30 s retry and npmmirror fallback.
- **Upstream #103 (HK market data / Stock Connect)**: accepted; keep the
  Tencent HK fallback, TradingView HK breadth and official Stock Connect lists.
- **Upstream #105 (AGENTS rewrite)**: skipped. It is written for the four-host
  upstream and would replace the dsh-only AGENTS/guardrails.
- **Upstream #107 (workflow lint/preflight)**: skipped. It depends on the
  deleted upstream `autofix.yml`/`publish.yml` and host packaging scripts.
- **Upstream #108 (macro/risk/portfolio + dsh UX)**: core data, risk, macro,
  portfolio/DCA backtest and the new `get_macro_anchors` tool were accepted.
  The dsh search API was kept, but the upstream dashboard UI/layout was not
  merged. MCP/host adapters and TIAA advisory helpers were skipped.
- **Upstream #111 (macro liquidity + intraday T0)**: accepted the
  `analyze_intraday_t0` tool, `intraday-support-t0` skill, opt-in
  `liquidity_a`/`liquidity_hk` macro groups, report `macro_liquidity` schema/
  templates and the shared parser/timeout helper. Host adapters and shared
  schema indirection were not restored. The tool only observes caller-supplied
  minute bars; it never places orders.
- **Upstream #112 (perf/IO refactor)**: accepted pooled HTTP sessions,
  batched quotes/calendar, parallel hot-path I/O, dashboard asset/watchlist
  caching and per-region quote batches. Do not restore the Brave/Bocha/SerpAPI
  clients or the old adanos `/sentiment/*` Bearer routes it reintroduced; do
  not assume upstream `sparkCache`/section caching exists in this fork.
- **Upstream #116–#127 (data, capital flow, dispatch, DSH 0.3)**: take the
  upstream market-data fallbacks/warnings, capital-flow split/score, Python
  dispatch/worker modules and DSH `AgentToolRegistry` lifecycle. Keep the fork
  removals of baostock/TIAA and its inline/keyword discovery with 12 eager core
  tools; keep the fork dashboard and ignore upstream web module refactors.

## 4. Upstream merge procedure

### 4.1 Inspect before touching the worktree

```bash
git fetch upstream --prune
git log --oneline --date=short upstream/main -10
git log --oneline upstream/main..custom
git diff --stat custom...upstream/main
```

Identify whether each upstream file is:

- **core Python/data** — merge, then re-apply custom shims;
- **dsh adapter/tool/dashboard** — manual port only;
- **host-only** — discard/deleted;
- **docs/CI/package** — keep fork version and port only facts.

### 4.2 Work on a temporary branch

```bash
git switch -c merge/upstream-<short-sha> custom
git merge --no-commit --no-ff <upstream-sha>
```

Do not use `git pull upstream main` directly on `custom` and do not push the
temporary branch after merging.

### 4.3 Resolve by category

- **Host-only conflicts (`pi/`, `openclaw/`, `hermes/`, `mcp_host/`,
  `typings/openclaw/`, host docs/tests, `tools/tool_schemas.json`,
  `scripts/tool-calls.mjs`)**: keep deleted:
  ```bash
  git rm -r --ignore-unmatch pi openclaw hermes mcp_host typings/openclaw \
    tools/tool_schemas.json scripts/tool-calls.mjs
  ```
- **`dsh/index.ts`**: never `--theirs`. Start from our file and port new tool
  blocks (name, description, parameters, keywords, script/argv). Update the
  canonical fixture, tool count, audit/export count, README counts.
- **`dsh/discovery.ts`**: keep eager `CORE_TOOLS`, alias index and Chinese
  normalization; do not take upstream's simpler scoring wholesale.
- **`dsh/dashboard.ts`, `dsh/web/app.ts`, `dsh/web/index.html`,
  `dsh/web/style.css`**: keep ours; cherry-pick only small relevant fixes
  (e.g., batch quotes, bug fixes) and preserve A-only breadth/120-day charts/
  settings/version hint.
- **`tools/*.py`**: merge upstream logic, then verify custom shims remain:
  `_ak_any`, CSI wrappers, `sources.select`, `_yf_failover` profile, no
  baostock/TIAA, `_paths`/`_credentials` imports, `_subproc` credential load.
- **`tests/`**: keep custom tests/fixtures; update counts; do not delete
  custom regression tests just because upstream lacks them.
- **`README.md`, `AGENTS.md`, `dsh/README.md`, docs**: keep fork structure;
  take only factual upstream changes that are still true for dsh-only.
- **`package.json`, `pyproject.toml`, `.github/workflows/`**: keep dsh-only
  versions; port dependency versions only. Upstream re-adds `autofix.yml` and
  `publish.yml`: keep them deleted. Only `ci.yml`, `canary.yml` and
  `custom-release.yml` may exist.
- **`dsh/package.json`, patch files, `scripts/sync-version.sh`**: keep fork
  package ids and payload rules.

### 4.4 Forbidden shortcuts

- Do not `git checkout --theirs` on `dsh/`, `tests/test_dsh_*`,
  `tests/fixtures/`, `README.md`, `AGENTS.md`, `package.json`, `pyproject.toml`
  or `.github/workflows/`.
- Do not accept an upstream commit merely because its CI passed: upstream CI
  does not test this fork's dashboard/product requirements.
- Do not “clean up” custom files by replacing them with upstream copies.
- Do not add optional runtime dependencies without adding them to
  `tools/requirements.txt` and a CI test.

## 5. What to do when upstream adds a tool

1. Add an inline `pyTool`/`renderTool` block in `dsh/index.ts`.
2. Add Chinese + English `keywords` (>= 8; >= 12 for high-frequency tools).
3. Add `script`/`argv`; never shell-interpolate.
4. Add the name to `tests/fixtures/dsh-tool-names.json`.
5. If needed, add `tools/capabilities.py` matrix entry and `get_cds_index`-style
   market support.
6. Update:
   - `tests/test_dsh_discovery.ts` (`83` → new count)
   - `scripts/export-tool-keywords.mjs` hardcoded expected count
   - `README.md`, `AGENTS.md`, `dsh/README.md` counts
7. Run `npm run export:keywords` and `npm run audit:keywords`.
8. Add a tool-search case to `tests/fixtures/tool-search-cases.json` when the
   tool has user-facing synonyms.
9. Add/update tests (dsh integration, Python if applicable) and dashboard
   tool docs.

## 6. Post-merge verification checklist

Run from the repository root:

```bash
npm ci --ignore-scripts
npx tsc --noEmit
npm run build:dsh
npm run audit:keywords
npm run export:keywords
.venv/bin/python -m ruff check tools/ skills/ tests/
.venv/bin/python -m ruff format --check tools/ skills/ tests/
.venv/bin/python -m pytest -q

npx tsx tests/test_dsh_integration.ts
npx tsx tests/test_dsh_discovery.ts
npx tsx tests/test_dsh_dashboard.ts
npx tsx tests/test_dsh_web_poll.ts
npx tsx tests/test_json_input.ts
npx tsx tests/test_process_tree.ts
npx tsx tests/e2e/test_dsh_e2e.ts
```

Then verify the fork shape:

```bash
# must print exactly ci.yml, canary.yml, custom-release.yml
find .github/workflows -maxdepth 1 -type f -printf '%f\n' | sort

# must print nothing
ls pi openclaw hermes mcp_host 2>/dev/null || true
test ! -e tools/tool_schemas.json
test ! -e scripts/tool-calls.mjs
grep -RIn --exclude-dir=.git --exclude-dir=node_modules \
  --exclude-dir=.venv -E 'tool_schemas|tool-calls|openclaw|hermes/|mcp_host' \
  dsh tests tools scripts | head
```

Verify the dsh package staging/tarball includes the Python payload and built UI
before merging to `custom`/`main`:

```bash
tmp=$(mktemp -d)
cp -R dsh "$tmp/dsh"
for d in tools skills schemas templates strategies scripts; do
  rm -rf "$tmp/dsh/$d"
  cp -R "$d" "$tmp/dsh/$d"
done
rm -f "$tmp/dsh/scripts/sync-version.sh"
cp LICENSE "$tmp/dsh/LICENSE"
(cd "$tmp/dsh" && npm pack)
tar -tzf "$tmp/dsh"/*.tgz | grep -E \
  'package/(dist/index.js|dist/client.js|dist/web/index.html|scripts/setup-python.mjs|tools/stock_data.py)'
rm -rf "$tmp"
```

Only after these pass:

```bash
git switch custom
git merge --ff-only merge/upstream-<sha>
git switch main
git merge --ff-only custom
git push origin custom main
git branch -d merge/upstream-<sha>
```

## 7. Merge review questions

Before declaring an upstream merge complete, answer yes to each:

- Does the change preserve dsh-only (no host files, tests, docs or workflows)?
- Does it preserve inline dsh tool definitions and keywords?
- Does the dashboard still show A-only breadth and 120-day/intraday charts?
- Do credentials still load from `$DSH_HOME/stock-analysis.env` in every CLI?
- Do `lean`/`full` profiles and the removed-provider policy still hold?
- Are custom tests/fixtures still present and updated for any new tool?
- Is the dsh package still the only published artifact?
- Did CI test a clean environment (no optional packages such as baostock)?
- Does `git diff` contain only intended files, not upstream host/README/UI noise?
