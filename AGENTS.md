# AGENTS.md

A dsh-only stock analysis plugin: one Python CLI core, one dsh adapter, and a local dashboard.

## Architecture

- `tools/*.py` — the single source of truth for stock data and calculations. Every tool prints JSON on stdout.
- `dsh/index.ts` — dsh Cordis plugin. Registers 83 tools via `defineTool`; each tool carries inline `keywords` for discovery and dispatches to a `tools/*.py` CLI with argv, never a shell.
- `dsh/discovery.ts` — on-demand `stock_tool_search`; core tools stay eager, aliases are derived from inline keywords.
- `dsh/dashboard.ts` + `dsh/web/` — local-only dashboard server and browser UI.
- `skills/*/SKILL.md` — 26 methodology/workflow skills registered by the dsh adapter.
- `mcp_host/`, `pi/`, `openclaw/`, `hermes/` are intentionally absent in this fork; do not reintroduce them.

## Commands

```bash
npm ci --ignore-scripts
npm run build:dsh
npx tsc --noEmit
.venv/bin/python -m ruff check tools/ skills/ tests/
.venv/bin/python -m ruff format --check tools/ skills/ tests/
.venv/bin/python -m pytest -q
npm run audit:keywords
npm run export:keywords
```

dsh tests:

```bash
npx tsx tests/test_dsh_integration.ts
npx tsx tests/test_dsh_discovery.ts
npx tsx tests/test_dsh_dashboard.ts
npx tsx tests/test_dsh_web_poll.ts
npx tsx tests/test_process_tree.ts
npx tsx tests/e2e/test_dsh_e2e.ts
```

## Tool changes

A model tool is one inline definition in `dsh/index.ts`:

- add its name, description, `keywords` and parameters in the same block
- add the `script`/`argv` mapping
- update `README.md` / `dsh/README.md` if user-facing
- run the dsh integration and discovery tests
- `keywords` is required by TypeScript; the generated `docs/tool-keywords.md` is read-only

## Security

- Credentials load from `$DSH_HOME/stock-analysis.env` with mode 600; never hardcode or log keys.
- Tool stdout is JSON and may reach the model: keep secrets and stack traces out.
- Dashboard APIs are local-only and same-origin checked; do not add arbitrary Python/script execution routes.
- New dependencies go into `tools/requirements.txt`; keep them minimal and pinned where possible.

## Releases

The only published package is `dsh/`. Build with `npm run build:dsh`, verify `npm pack --dry-run` in `dsh/`, then publish via the release workflow.

## Fork policy and upstream merges (MANDATORY)

This fork intentionally supports dsh only. **Before fetching, merging or
cherry-picking upstream, read `docs/upstream-merge-guardrails.md`.** It is the
authoritative inventory of fork customizations and the conflict-resolution
rules. Never merge upstream wholesale.

Hard rules:

- Keep the host surface dsh-only. Never reintroduce `pi/`, `openclaw/`,
  `hermes/`, `mcp_host/`, `typings/openclaw/`, `scripts/tool-calls.mjs`,
  `tools/tool_schemas.json`, or their tests/docs/workflows.
- Keep tool definitions **inline** in `dsh/index.ts` (currently 83 tools) with
  inline `keywords`. Do not adopt upstream's shared schema indirection.
- Keep `dsh/discovery.ts` compatible with DSH 0.3 `AgentToolRegistry` and the
  upstream 0.2.2 `when` fallback; do not restore removed `resolve()`/`schemas()`
  discovery hooks or narrow the upstream peer range.
- Keep the fork dashboard, not upstream's: A-share breadth only, no HK/US
  breadth or `#pulse`; 120-day watchlist/index charts + intraday/MA/volume/
  OHLC; settings editor; version hint; batch quotes/klines. Do not replace
  `dsh/web/*` or `dsh/dashboard.ts` wholesale.
- Keep Python paths/credentials: `$DSH_HOME/stock-analysis.env`,
  `$DSH_HOME/stock-analysis/`, `_credentials.py` loaded by every CLI,
  `tools/sources.py` lean/full profiles, akshare rename shims, and the
  removed-provider policy (no baostock/TIAA/youzhiyouxing; no
  Brave/Bocha/SerpAPI; adanos/Xueqiu stay key-gated).
- Keep packaging dsh-only: root package private, only
  `@leev313217559/dsh-stock-analysis` published, custom `custom-v*` release.
- Keep exactly three workflows: `ci.yml`, `canary.yml`, `custom-release.yml`.
  `autofix.yml` and `publish.yml` were deliberately deleted; never restore them
  or merge upstream workflow files wholesale.
- Keep custom tests and fixtures. If upstream adds a tool, update
  `tests/fixtures/dsh-tool-names.json`, `tests/test_dsh_discovery.ts`,
  `scripts/export-tool-keywords.mjs`, `docs/tool-keywords.md`, README/AGENTS
  counts, and tool-search cases together.
- After a merge run the full verification in the guardrails doc: Python tests,
  tsc, dsh tests, build, keyword audit, staged tarball, and a check that no
  upstream host files returned.

## Fork operating context

Things that are easy to undo by accident. File-level conflict rules stay in
`docs/upstream-merge-guardrails.md`.

### Install and runtime

- Local install is a **directory link**:
  `~/.dsh/profiles/desktop/package.json` →
  `link:/Users/liwei/Documents/gitrepo/stock-analysis-plugin/dsh`.
  The repo path is load-bearing: `dsh/{tools,skills,schemas,templates,strategies,scripts}`
  and `.venv` are symlinks listed in `.git/info/exclude`. Do not move or rename
  the repo; do not `git clean -xdf` (`dist/` and `.venv/` are ignored build
  state).
- The plugin supports DSH 0.3.0-rc.1+ via `AgentToolRegistry` (with the upstream
  0.2.2 `when` fallback); old `tools.resolve()`/`schemas()` discovery hooks are
  removed in 0.3. After editing `dsh/*.ts`
  or the dashboard, run `npm run build:dsh` and restart/reload dsh, otherwise
  the old bundle keeps running. Python tools are spawned per call, so
  `tools/*.py` changes apply immediately.
- The venv is built from pyenv 3.11 (`.venv/bin/python3` → pyenv 3.11.16). The
  macOS system `/usr/bin/python3` is 3.9 and once broke plugin postinstall;
  never build the venv with it.
- A clean checkout is `npm ci --ignore-scripts` in the repo root, followed by
  `node scripts/setup-python.mjs` if `.venv` is missing. dsh's pnpm install
  does not run third-party postinstalls; use the profile's `allowBuilds` or run
  the setup script manually.

### History and branches

- Only `custom` and `main` exist as local branches and they stay in sync (same
  commit at rest); do upstream merges on a temporary branch, then
  fast-forward both (never merge upstream directly on `custom`).
- Two **synthetic merges** (`6f3fb3c` recording `988404d`, `dd2dafa` recording
  `d9baf3b`/`af8c2dc`) have trees identical to their first parent. They exist
  only to move the merge base; never "unskip" them to restore
  #98/#99/#105/#107. As of 2026-12-19 the merge base is `99cf721` (#127).
- Package version has stayed `0.2.11` and is decoupled from upstream tags (which
  are up to `v0.2.19`); releases are manual `custom-v*` and set the version via
  `scripts/sync-version.sh`. Do not bump it casually in a merge.

### Merge traps already paid for

- Judge dependencies by `tools/requirements.txt`, not the local `.venv`:
  upstream #91 brought the legacy baostock fallback back, it survived the #93
  merge, and only clean CI caught it (the local venv happened to have
  baostock). Keep baostock out.
- Run `ruff check` **and** `ruff format --check`; a missed format once turned CI
  red.
- Upstream re-adds hosts/shared schema/workflows; keep them deleted. It also
  assumes 30-day charts, HK/US breadth, `#pulse`, and its own AGENTS/README;
  take only the relevant logic.
- Upstream #112 reintroduced the removed Brave/Bocha/SerpAPI clients and the old
  adanos `/sentiment/*` Bearer routes; keep Tavily/SearXNG, the `X-API-Key`
  `/{source}/stocks/v1/...` routes, and the `http_get`/`http_post` pooling.
  Do not assume upstream `sparkCache`/section caching exists in this fork.
- `e2e-llm`/`e2e-host` skip when LLM secrets are absent; `network` and
  `e2e-llm` are `continue-on-error`, so a red check there does not fail the
  run.
- After any merge, update the guardrails chronology. If upstream adds a tool,
  the count is coupled across fixture, discovery test, export script,
  `docs/tool-keywords.md`, README/AGENTS and search cases.

### Decisions that look like bugs

- A-share-only breadth, no `#pulse`, 120-day/intraday charts; the
  dashboard/watchlist does not show off-exchange fund NAV or advisory
  portfolios (#98 skipped) — fund NAV is query-only via `get_fund_quote`; no
  TIAA/youzhiyouxing; no visual strategy editor (YAML + backtest only); root
  package private, only the dsh bundle published.

### Security

- Never print keys or cookies; config stays mode 600. Requirements are unpinned
  and `postinstall` runs pip install (known supply-chain risk). Tushare is
  still plain `http://api.tushare.pro`; avoid configuring it until that is
  HTTPS.
