import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePython } from "../scripts/venv-python.mjs";
import { Readable } from "node:stream";
import { execFileSync, spawn } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  createDashboardHandler,
  dashboardQuoteSymbol,
  installedPlugin,
  isNewerVersion,
  normalizeWatchlist,
  readWatchlist,
  updateWatchlist,
  symbolRegion,
  writeWatchlist,
  type RunPy,
} from "../dsh/dashboard.js";
import { configFile, dataDir, watchlistFile as watchlistPath } from "../dsh/paths.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");
const sourceWeb = join(repoRoot, "dsh", "web");
const temp = mkdtempSync(join(tmpdir(), "stock-dashboard-test-"));
// The handler serves built assets; tests stay build-free with a stand-in for the compiled app.js.
const webDir = join(temp, "web");
mkdirSync(webDir);
for (const file of ["index.html", "style.css"]) copyFileSync(join(sourceWeb, file), join(webDir, file));
writeFileSync(join(webDir, "app.js"), "/* compiled from app.ts */\n");
const realNow = Date.now;
let now = realNow();
Date.now = () => now;
const MINUTE = 60_000;

function mockResponse() {
  let status = 0;
  let headers: Record<string, unknown> = {};
  let body = "";
  const res = {
    writeHead(code: number, value?: Record<string, unknown>) {
      status = code;
      headers = value ?? {};
      return this;
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) body += String(chunk);
      return this;
    },
  } as ServerResponse;
  return { res, status: () => status, headers: () => headers, body: () => body, json: () => JSON.parse(body) };
}

function get(url: string) {
  return { method: "GET", url, headers: { host: "127.0.0.1" } } as IncomingMessage;
}

function post(url: string, value: unknown, origin = "http://127.0.0.1") {
  const req = Readable.from([Buffer.from(JSON.stringify(value))]) as IncomingMessage;
  req.method = "POST";
  req.url = url;
  req.headers = { host: "127.0.0.1", origin, "content-type": "application/json" };
  return req;
}

function put(url: string, value: unknown, origin = "http://127.0.0.1") {
  const req = Readable.from([Buffer.from(JSON.stringify(value))]) as IncomingMessage;
  req.method = "PUT";
  req.url = url;
  req.headers = { host: "127.0.0.1", origin, "content-type": "application/json" };
  return req;
}

async function call(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>, req: IncomingMessage) {
  const out = mockResponse();
  await handler(req, out.res);
  return out;
}

/** Deterministic Python stand-in that records every call and the peak concurrency. */
function fakePython(options: { phase?: string; fail?: (script: string, args: string[]) => boolean } = {}) {
  const calls: string[] = [];
  const timeouts = new Map<string, number | undefined>();
  let active = 0;
  let maxActive = 0;
  const runPy: RunPy = async (script, args, timeoutMs) => {
    const key = `${script}:${args.join(" ")}`;
    calls.push(key);
    timeouts.set(key, timeoutMs);
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise(resolve => setTimeout(resolve, 2));
    active--;
    if (options.fail?.(script, args)) throw new Error("secret stderr\n  at /private/provider.py");
    if (args[0] === "quotes") {
      return JSON.stringify(args[1].split(",").map(symbol => options.fail?.(script, ["quote", symbol])
        ? { error: "secret stderr at /private/provider.py" }
        : { symbol, name: `Name ${symbol}`, price: 100, change_pct: 1.2, high: 101, low: 99 }));
    }
    if (args[0] === "klines") {
      return JSON.stringify(args[1].split(",").map(symbol => options.fail?.(script, ["kline", symbol])
        ? { error: "secret stderr at /private/provider.py" }
        : [{ date: "2026-01-01", close: 10, open: 9 }, { date: "2026-01-02", close: 11 }, { date: "2026-01-03", close: "bad" }]));
    }
    if (script === "trading_calendar.py") return JSON.stringify({ market: args[1], phase: options.phase ?? "post_market", phase_label: "盘后" });
    if (script === "index_chart.py") return JSON.stringify({
      symbol: args[0], market: "A", currency: "CNY", volume_unit: "手", turnover_unit: "元",
      source: "tencent", delayed: false, as_of: "2026-01-03 15:00", prev_close: 99,
      intraday: { date: "2026-01-03", points: [{ t: "09:30", price: 100 }, { t: "09:31", price: 101 }], prev_close: 99, source: "tencent", delayed: false, volume: 123 },
      history: [
        { date: "2026-01-01", open: 98, high: 101, low: 97, close: 100, volume: 1, turnover: 1000 },
        { date: "2026-01-02", open: 100, high: 102, low: 99, close: 101, volume: 2, turnover: 2000 },
        { date: "2026-01-03", open: 101, high: 102, low: 99, close: 101, volume: 3, turnover: 3000 },
      ],
    });
    if (args[0] === "quote") return JSON.stringify({ symbol: args[1], name: `Name ${args[1]}`, price: 100, change_pct: 1.2, high: 101, low: 99 });
    if (args[0] === "market_indices") return JSON.stringify([{ code: "^HSI", name: "恒生指数", price: 20000, change_pct: -0.5 }]);
    if (args[0] === "kline") return JSON.stringify([{ date: "2026-01-01", close: 10, open: 9 }, { date: "2026-01-02", close: 11 }, { date: "2026-01-03", close: "bad" }]);
    if (args[0] === "sector_rankings") return JSON.stringify({ top: [{ name: "元件", change_pct: 5 }], bottom: [{ name: "白酒", change_pct: -3 }] });
    if (args[0] === "market_stats") return JSON.stringify({ up_count: 2, down_count: 1, flat_count: 1 });
    throw new Error(`unexpected call: ${key}`);
  };
  return { runPy, calls, timeouts, maxActive: () => maxActive };
}

/** How many batched `command` processes asked for `symbol`. */
function quoted(calls: string[], symbol: string, command = "quotes"): number {
  const prefix = `stock_data.py:${command} `;
  return calls.filter(call => call.startsWith(prefix) && call.slice(prefix.length).split(" ")[0].split(",").includes(symbol)).length;
}

try {
  // ---------- watchlist storage ----------
  assert.deepEqual(normalizeWatchlist([" aapl ", "AAPL", "00700.hk", "sh600519"]), ["AAPL", "00700.HK", "sh600519"]);
  // One A-share under bare and exchange-prefixed spellings is one row and one quota slot.
  assert.deepEqual(normalizeWatchlist(["600519", "sh600519", "SH600519", "bj920001", "920001"]), ["600519", "bj920001"]);
  assert.throws(() => normalizeWatchlist("AAPL"), /数组/);
  assert.throws(() => normalizeWatchlist(["AAPL;rm"]), /代码/);
  assert.throws(() => normalizeWatchlist(Array.from({ length: 31 }, (_, i) => `S${i}`)), /30/);
  assert.equal(dashboardQuoteSymbol("002444"), "sz002444");
  assert.equal(dashboardQuoteSymbol("520500"), "sh520500");
  assert.equal(dashboardQuoteSymbol("920001"), "bj920001");
  assert.equal(dashboardQuoteSymbol("sh600519"), "sh600519");
  assert.equal(dashboardQuoteSymbol("AAPL"), "AAPL");
  assert.deepEqual(
    ["600519", "sh000001", "00700.HK", "7203.T", "005930.KS", "035720.KQ", "2330.TW", "AAPL", "BRK-B"].map(symbolRegion),
    ["cn", "cn", "hk", "jp", "kr", "kr", "tw", "us", "us"],
  );

  const watchlistFile = join(temp, "nested", "watchlist.json");
  writeWatchlist(watchlistFile, ["aapl", "00700.hk"]);
  assert.deepEqual(readWatchlist(watchlistFile), ["AAPL", "00700.HK"]);
  const parityFile = join(temp, "parity", "watchlist.json");
  mkdirSync(dirname(parityFile), { recursive: true });
  writeFileSync(parityFile, JSON.stringify({ symbols: ["600519", "sh600519", "700.hk", "00700.HK", "0700.HK", "10700.HK"] }), "utf8");
  const pythonWatchlist = JSON.parse(execFileSync(resolvePython(repoRoot), [join(repoRoot, "tools", "watchlist.py"), "list"], {
    encoding: "utf8",
    env: { ...process.env, STOCK_WATCHLIST_FILE: parityFile },
  }));
  assert.deepEqual(pythonWatchlist.symbols, readWatchlist(parityFile), "Python and dashboard preserve the same first spelling");
  assert.deepEqual(pythonWatchlist.symbols, ["600519", "700.HK", "10700.HK"]);
  assert.deepEqual(await updateWatchlist(parityFile, "remove", ["00700.HK"]), ["600519", "10700.HK"]);
  const oversized = JSON.stringify({ symbols: Array.from({ length: 31 }, (_, i) => `S${i}`) });
  writeFileSync(parityFile, oversized);
  assert.throws(() => readWatchlist(parityFile), /最多保存 30/);
  assert.throws(() => writeWatchlist(parityFile, ["AAPL"]), /最多保存 30/);
  assert.equal(readFileSync(parityFile, "utf8"), oversized);
  writeFileSync(watchlistFile, "{broken", "utf8");
  assert.throws(() => readWatchlist(watchlistFile), /损坏/);
  {
    const handler = createDashboardHandler({ runPy: async () => "{}", watchlistFile, webDir });
    const out = await call(handler, post("/stock-analysis/api/watchlist", { op: "add", symbols: ["AAPL"] }));
    assert.equal(out.status(), 500);
    assert.equal(readFileSync(watchlistFile, "utf8"), "{broken", "failed POST must preserve the original bytes");
    const snap = await call(handler, get("/stock-analysis/api/snapshot"));
    assert.equal(snap.status(), 500, "a corrupt watchlist is reported, never treated as empty");
  }

  // ---------- config editor API ----------
  {
    const envFile = join(temp, "config", "stock-analysis.env");
    const handler = createDashboardHandler({ runPy: async () => "{}", watchlistFile, envFile, webDir });

    const missing = await call(handler, get("/stock-analysis/api/config"));
    assert.equal(missing.status(), 200);
    assert.equal(missing.json().path, envFile);
    assert.equal(missing.json().exists, false);
    assert.ok(missing.json().content.includes("SEC_USER_AGENT"), "missing file shows the template");
    assert.equal(missing.json().mtimeMs, null);

    const content = "SEC_USER_AGENT=StockAnalysisPlugin test@example.com\nTUSHARE_TOKEN=tushare-token\n";
    const created = await call(handler, put("/stock-analysis/api/config", { content, expectedMtimeMs: null }));
    assert.equal(created.status(), 200);
    assert.equal(readFileSync(envFile, "utf8"), content);
    if (process.platform !== "win32") {
      assert.equal(statSync(envFile).mode & 0o777, 0o600);
      assert.equal(created.json().mode, "600");
    }

    const loaded = await call(handler, get("/stock-analysis/api/config"));
    assert.equal(loaded.json().exists, true);
    assert.equal(loaded.json().content, content);
    const firstMtime = loaded.json().mtimeMs as number;

    // External edit: the next save with the old mtime must not overwrite it.
    utimesSync(envFile, new Date(), new Date(Date.now() + 2000));
    const conflict = await call(handler, put("/stock-analysis/api/config", { content: "A=1\n", expectedMtimeMs: firstMtime }));
    assert.equal(conflict.status(), 409);
    assert.equal(readFileSync(envFile, "utf8"), content, "conflict must preserve the external edit");

    // Syntax errors are rejected with the offending line.
    const invalid = await call(handler, put("/stock-analysis/api/config", { content: "not a pair\n", expectedMtimeMs: conflict.json().mtimeMs }));
    assert.equal(invalid.status(), 400);
    assert.equal(invalid.json().issues[0].line, 1);
    assert.equal(readFileSync(envFile, "utf8"), content);

    const badProfile = await call(handler, put("/stock-analysis/api/config", { content: "DATA_SOURCE_PROFILE=turbo\n", expectedMtimeMs: conflict.json().mtimeMs }));
    assert.equal(badProfile.status(), 400);
    assert.match(badProfile.json().issues[0].message, /lean 或 full/);

    const warned = await call(handler, put("/stock-analysis/api/config", { content: "UNKNOWN_KEY=1\nTAVILY_API_KEY=a\nTAVILY_API_KEY=b\n", expectedMtimeMs: conflict.json().mtimeMs }));
    assert.equal(warned.status(), 200);
    assert.ok(warned.json().warnings.some((w: string) => w.includes("未知键 UNKNOWN_KEY")));
    assert.ok(warned.json().warnings.some((w: string) => w.includes("后者生效")));
    assert.equal(readFileSync(envFile, "utf8"), "UNKNOWN_KEY=1\nTAVILY_API_KEY=a\nTAVILY_API_KEY=b\n");

    const blocked = await call(handler, put("/stock-analysis/api/config", { content: "A=1\n" }, "http://evil.example"));
    assert.equal(blocked.status(), 403);
  }

  // ---------- path resolver matches the Python side ----------
  {
    const previousHome = process.env.DSH_HOME;
    const previousConfig = process.env.STOCK_ANALYSIS_ENV_FILE;
    const previousWatchlist = process.env.STOCK_WATCHLIST_FILE;
    try {
      process.env.DSH_HOME = join(temp, "paths-home");
      delete process.env.STOCK_ANALYSIS_ENV_FILE;
      delete process.env.STOCK_WATCHLIST_FILE;
      assert.equal(dataDir(), join(temp, "paths-home", "stock-analysis"));
      assert.equal(configFile(), join(temp, "paths-home", "stock-analysis.env"));
      assert.equal(watchlistPath(), join(temp, "paths-home", "stock-analysis", "watchlist.json"));
      process.env.STOCK_ANALYSIS_ENV_FILE = join(temp, "custom.env");
      process.env.STOCK_WATCHLIST_FILE = join(temp, "custom-watchlist.json");
      assert.equal(configFile(), join(temp, "custom.env"));
      assert.equal(watchlistPath(), join(temp, "custom-watchlist.json"));
    } finally {
      if (previousHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previousHome;
      if (previousConfig === undefined) delete process.env.STOCK_ANALYSIS_ENV_FILE;
      else process.env.STOCK_ANALYSIS_ENV_FILE = previousConfig;
      if (previousWatchlist === undefined) delete process.env.STOCK_WATCHLIST_FILE;
      else process.env.STOCK_WATCHLIST_FILE = previousWatchlist;
    }
  }

  // ---------- snapshot is served from memory and never waits for Python ----------
  {
    const file = join(temp, "never", "watchlist.json");
    writeWatchlist(file, ["002444"]);
    let started = 0;
    const signals: (AbortSignal | undefined)[] = [];
    const hang: RunPy = (_script, _args, _timeoutMs, signal) => {
      started++;
      signals.push(signal);
      return new Promise<string>((_resolve, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    };
    const handler = createDashboardHandler({ runPy: hang, watchlistFile: file, webDir });
    let done = false;
    const pending = call(handler, get("/stock-analysis/api/snapshot?region=cn")).then(out => { done = true; return out; });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert(done, "snapshot must answer while every provider hangs");
    const snap = (await pending).json();
    assert.deepEqual(snap.watchlist.map((item: { symbol: string }) => item.symbol), ["002444"]);
    assert.equal(snap.watchlist[0].quote, null);
    assert.equal(snap.watchlist[0].quoteLoading, true);
    assert(snap.pending > 0, "the snapshot reports queued background work");
    handler.dispose();
    await new Promise(resolve => setTimeout(resolve, 5));
    const afterDispose = started;
    await handler.tick();
    assert.equal(started, afterDispose, "a disposed dashboard starts no new Python work");
    const after = (await call(handler, get("/stock-analysis/api/snapshot?region=cn"))).json();
    assert(signals.length > 0 && signals.every(signal => signal?.aborted), "dispose aborts running Python children");
    assert.equal(after.pending, 0, "dispose settles queued and running jobs");
  }

  // ---------- warm-up fetches the fixed job set within the worker budget ----------
  const file = join(temp, "api", "watchlist.json");
  writeWatchlist(file, ["600519", "AAPL", "00700.HK"]);
  const py = fakePython();
  const handler = createDashboardHandler({ runPy: py.runPy, watchlistFile: file, webDir });
  {
    await handler.tick();
    await handler.settle();
    assert(py.maxActive() <= 4, `python concurrency ${py.maxActive()} exceeded four`);
    const quoteBatches = py.calls.filter(call => call.startsWith("stock_data.py:quotes "));
    assert.equal(quoteBatches.length, 3, "one quote process per active watchlist region (cn, us, hk)");
    const cnQuoteBatch = quoteBatches.find(call => call.includes("600519"));
    assert(cnQuoteBatch && cnQuoteBatch.includes("sh000001") && !cnQuoteBatch.includes("AAPL"), "CN stock and indices share one batch separate from overseas symbols");
    for (const symbol of ["sh600519", "AAPL", "00700.HK", "sh000001"]) assert.equal(quoted(py.calls, symbol), 1, `missing quote ${symbol}`);
    assert(quoteBatches.every(call => py.timeouts.get(call) === 40_000), "the batch outlives the CLI's own 30 s per-row deadline");
    for (const expected of [
      "stock_data.py:market_indices --region hk",
      "index_chart.py:^HSI --days 120",
      "stock_data.py:sector_rankings --top 5 --direction both --board-type industry",
      "stock_data.py:market_stats",
      "trading_calendar.py:phase JP",
    ]) assert(py.calls.includes(expected), `missing ${expected}`);
    assert.equal(py.calls.filter(call => call.startsWith("trading_calendar.py:phase ")).length, 6, "each market phase runs in its own isolated process");
    assert(!py.calls.includes("stock_data.py:market_indices --region cn"), "A-share indices use direct quotes");
    assert.equal(py.timeouts.get("stock_data.py:market_stats"), 130_000);
    const klines = py.calls.filter(call => call.startsWith("stock_data.py:klines "));
    assert.equal(klines.length, 3, "one trend process per region");
    for (const symbol of ["600519", "AAPL", "00700.HK"]) assert.equal(quoted(py.calls, symbol, "klines"), 1, `missing trend ${symbol}`);
    assert(klines.every(call => call.endsWith(" --count 120") && py.timeouts.get(call) === 40_000), "trend batches keep the 120-day budget");

    const out = await call(handler, get("/stock-analysis/api/snapshot?region=hk&script=evil.py&argv=bad"));
    assert.equal(out.status(), 200);
    assert.equal(out.headers()["cache-control"], "no-store");
    const snap = out.json();
    assert.deepEqual(snap.watchlist.map((item: { symbol: string; region: string }) => [item.symbol, item.region]), [["600519", "cn"], ["AAPL", "us"], ["00700.HK", "hk"]]);
    assert.equal(snap.watchlist[0].quote.symbol, "600519", "quotes keep the saved watchlist code");
    assert.deepEqual(snap.watchlist[0].trend, [{ date: "2026-01-01", close: 10 }, { date: "2026-01-02", close: 11 }], "trends are compact and drop invalid rows");
    assert.equal(snap.market.region, "hk");
    assert.deepEqual(snap.market.indices.map((row: { code: string }) => row.code), ["^HSI", "^HSTECH"]);
    assert.equal(snap.market.indices[0].quote.price, 20000);
    assert.equal(snap.market.indices[1].quote, null, "missing provider rows stay empty rather than invented");
    assert.equal(snap.market.indices.length, 2, "only the top indices are charted");
    assert.equal(snap.market.indices[0].chart.history.length, 3);
    assert.equal(snap.market.indices[0].chart.intraday.points.length, 2, "today's intraday series is included");
    assert.equal(snap.ribbon[0].code, "sh000001");
    assert.equal(snap.ribbon[0].quote.price, 100);
    assert.equal(snap.stats.value.up_count, 2);
    assert.equal(snap.sectors.value.bottom[0].name, "白酒");
    assert.equal(snap.phases.cn.phase, "post_market");
    assert(!py.calls.some(call => /evil|bad/.test(call)), "query parameters cannot select commands");
  }

  // ---------- freshness follows trading phase and viewers ----------
  {
    const before = py.calls.length;
    await handler.tick();
    await handler.settle();
    assert.equal(py.calls.length, before, "fresh values are not refetched");

    now += 6 * MINUTE;
    await handler.tick();
    await handler.settle();
    const phaseOnly = py.calls.slice(before);
    assert(phaseOnly.length > 0 && phaseOnly.every(call => call.startsWith("trading_calendar.py")), "outside trading hours only the phase refreshes within 30 minutes");

    now += 30 * MINUTE;
    const mark = py.calls.length;
    await handler.tick();
    await handler.settle();
    assert.equal(quoted(py.calls.slice(mark), "sh600519"), 1, "closed-market quotes refresh every 30 minutes");
  }
  {
    const tradingFile = join(temp, "trading", "watchlist.json");
    writeWatchlist(tradingFile, ["600519"]);
    const trading = fakePython({ phase: "afternoon" });
    const live = createDashboardHandler({ runPy: trading.runPy, watchlistFile: tradingFile, webDir });
    await live.tick();
    await live.settle();
    const quoteCalls = () => quoted(trading.calls, "sh600519");
    now += 40_000;
    await live.tick();
    await live.settle();
    assert.equal(quoteCalls(), 1, "without a viewer, trading quotes wait five minutes");
    await call(live, get("/stock-analysis/api/snapshot"));
    await live.settle();
    assert.equal(quoteCalls(), 2, "an open page tightens trading quotes to 30 seconds");
    now += 5 * MINUTE;
    await live.tick();
    await live.settle();
    assert.equal(quoteCalls(), 3);
  }

  {
    const holidayFile = join(temp, "holiday", "watchlist.json");
    writeWatchlist(holidayFile, ["600519"]);
    const holiday = fakePython({ phase: "closed" });
    const idle = createDashboardHandler({ runPy: holiday.runPy, watchlistFile: holidayFile, webDir });
    await idle.tick();
    await idle.settle();
    const quoteCalls = () => quoted(holiday.calls, "sh600519");
    now += 61 * MINUTE;
    await idle.tick();
    await idle.settle();
    assert.equal(quoteCalls(), 1, "non-trading days do not refresh hourly");
    now += 60 * MINUTE;
    await idle.tick();
    await idle.settle();
    assert.equal(quoteCalls(), 2, "non-trading days refresh every two hours");
  }

  // ---------- failures keep the last value, are sanitized and back off ----------
  {
    const failFile = join(temp, "fail", "watchlist.json");
    writeWatchlist(failFile, ["AAPL"]);
    let failing = false;
    const flaky = fakePython({ fail: (_script, args) => failing && (args[0] === "quote" || args[0] === "kline") && args[1] === "AAPL" });
    const failHandler = createDashboardHandler({ runPy: flaky.runPy, watchlistFile: failFile, webDir });
    await failHandler.tick();
    await failHandler.settle();
    failing = true;
    await call(failHandler, post("/stock-analysis/api/refresh", {}));
    await failHandler.settle();
    const snap = (await call(failHandler, get("/stock-analysis/api/snapshot"))).json();
    const item = snap.watchlist[0];
    assert.equal(item.quote.price, 100, "a failed refresh keeps the last good quote");
    assert.equal(item.quoteError, "报价暂不可用");
    assert(snap.market.indices.every((row: { updatedAt?: string | null }) => typeof row.updatedAt === "string"), "index rows carry their update time");
    assert(!JSON.stringify(snap).includes("secret") && !JSON.stringify(snap).includes("/private"), "provider errors are sanitized");
    const attempts = () => quoted(flaky.calls, "AAPL");
    const afterFailure = attempts();
    now += 30_000;
    await failHandler.tick();
    await failHandler.settle();
    assert.equal(attempts(), afterFailure, "a failure is not retried within a minute");
    now += MINUTE;
    await failHandler.tick();
    await failHandler.settle();
    assert.equal(attempts(), afterFailure + 1, "the first retry happens after a minute");
    now += MINUTE + 1000;
    await failHandler.tick();
    await failHandler.settle();
    assert.equal(attempts(), afterFailure + 1, "repeated failures back off exponentially");
  }
  {
    const batchFile = join(temp, "batch-fail", "watchlist.json");
    writeWatchlist(batchFile, ["600519", "AAPL"]);
    const broken = fakePython({ fail: (_script, args) => args[0] === "quotes" });
    const batchHandler = createDashboardHandler({ runPy: broken.runPy, watchlistFile: batchFile, webDir });
    await batchHandler.tick();
    await batchHandler.settle();
    const snap = (await call(batchHandler, get("/stock-analysis/api/snapshot"))).json();
    assert.deepEqual(snap.watchlist.map((row: { quoteError: string }) => row.quoteError), ["数据暂不可用", "数据暂不可用"], "a failed batch fails each quote");
    assert.equal(snap.ribbon[0].error, "数据暂不可用");
    await batchHandler.dispose();
  }

  // ---------- manual refresh ----------
  {
    const mark = py.calls.length;
    const wrong = await call(handler, get("/stock-analysis/api/refresh"));
    assert.equal(wrong.status(), 405);
    const out = await call(handler, post("/stock-analysis/api/refresh", {}));
    assert.equal(out.status(), 202);
    await handler.settle();
    assert(quoted(py.calls.slice(mark), "AAPL") > 0, "refresh refetches fresh entries");
    const crossSite = await call(handler, post("/stock-analysis/api/refresh", {}, "https://evil.example"));
    assert.equal(crossSite.status(), 403);
  }

  // ---------- watchlist edits ----------
  {
    const out = await call(handler, post("/stock-analysis/api/watchlist", { op: "add", symbols: ["7203.T", "aapl"] }));
    assert.equal(out.status(), 200);
    assert.deepEqual(out.json().symbols, ["600519", "AAPL", "00700.HK", "7203.T"]);
    await handler.settle();
    assert(quoted(py.calls, "7203.T") > 0, "new symbols are fetched right away");
    const dup = await call(handler, post("/stock-analysis/api/watchlist", { op: "add", symbols: ["sh600519"] }));
    assert.deepEqual(dup.json().symbols, ["600519", "AAPL", "00700.HK", "7203.T"], "prefixed spelling of a saved A-share is not added twice");
    const removed = await call(handler, post("/stock-analysis/api/watchlist", { op: "remove", symbols: ["sh600519"] }));
    assert.deepEqual(removed.json().symbols, ["AAPL", "00700.HK", "7203.T"]);
    const listed = await call(handler, get("/stock-analysis/api/watchlist"));
    assert.deepEqual(listed.json().symbols, ["AAPL", "00700.HK", "7203.T"]);
    for (const body of [{ op: "add", symbols: ["BAD;CODE"] }, null, { op: "rename", symbols: ["AAPL"] }, { symbols: ["AAPL"] }]) {
      const bad = await call(handler, post("/stock-analysis/api/watchlist", body));
      assert.equal(bad.status(), 400);
    }
    assert.equal(readWatchlist(file).length, 3, "invalid writes cannot change state");

    const mergeFile = join(temp, "merge", "watchlist.json");
    writeWatchlist(mergeFile, ["600519"]);
    const merge = createDashboardHandler({ runPy: py.runPy, watchlistFile: mergeFile, webDir });
    await Promise.all([
      call(merge, post("/stock-analysis/api/watchlist", { op: "add", symbols: ["AAPL"] })),
      call(merge, post("/stock-analysis/api/watchlist", { op: "add", symbols: ["MSFT"] })),
    ]);
    assert.deepEqual(readWatchlist(mergeFile), ["600519", "AAPL", "MSFT"], "incremental adds cannot erase another tab's update");
    await merge.settle();

    const indexFile = join(temp, "index-watchlist", "watchlist.json");
    writeWatchlist(indexFile, ["sh000001"]);
    const indexPy = fakePython();
    const indexDashboard = createDashboardHandler({ runPy: indexPy.runPy, watchlistFile: indexFile, webDir });
    await indexDashboard.tick();
    await indexDashboard.settle();
    assert.equal(quoted(indexPy.calls, "sh000001"), 1);
    assert.equal(indexPy.calls.filter(key => key === "index_chart.py:sh000001 --days 120").length, 1);
    await indexDashboard.dispose();

    const crossFile = join(temp, "cross-process", "watchlist.json");
    writeWatchlist(crossFile, []);
    const moduleUrl = new URL("../dsh/dashboard.ts", import.meta.url).href;
    async function writer(prefix: string): Promise<void> {
      const source = `import { updateWatchlist } from ${JSON.stringify(moduleUrl)};
        const start = Date.now() + 200;
        while (Date.now() < start) await new Promise(resolve => setTimeout(resolve, 5));
        for (let i = 0; i < 10; i++) await updateWatchlist(process.env.WATCHLIST_TEST_FILE, "add", [process.env.WATCHLIST_PREFIX + i]);`;
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", source], {
          env: { ...process.env, WATCHLIST_TEST_FILE: crossFile, WATCHLIST_PREFIX: prefix },
          stdio: ["ignore", "ignore", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", chunk => { stderr += String(chunk); });
        child.on("error", reject);
        child.on("exit", code => code === 0 ? resolve() : reject(new Error(stderr || `writer exited ${code}`)));
      });
    }
    await Promise.all([writer("A"), writer("B")]);
    assert.equal(readWatchlist(crossFile).length, 20, "two processes cannot erase each other's additions");
  }

  // ---------- request validation and same-origin guard ----------
  {
    const bad = await call(handler, get("/stock-analysis/api/snapshot?region=bad"));
    assert.equal(bad.status(), 400);
    assert.match(bad.json().error, /市场/);
    assert.equal((await call(handler, get("/stock-analysis/api/market?region=cn"))).status(), 404, "retired routes are gone");

    const evil = get("/stock-analysis/api/snapshot");
    evil.headers.host = "evil.example";
    evil.headers.origin = "https://evil.example";
    assert.equal((await call(handler, evil)).status(), 403, "an evil Host cannot pass the same-origin check");
    const crossSite = get("/stock-analysis/api/snapshot");
    crossSite.headers["sec-fetch-site"] = "cross-site";
    assert.equal((await call(handler, crossSite)).status(), 403);
    const ipv6 = get("/stock-analysis/api/snapshot");
    ipv6.headers.host = "[::1]:49488";
    assert.equal((await call(handler, ipv6)).status(), 200, "IPv6 loopback remains supported");
    const crossWrite = await call(handler, post("/stock-analysis/api/watchlist", { op: "add", symbols: ["MSFT"] }, "https://evil.example"));
    assert.equal(crossWrite.status(), 403);
    assert(!readWatchlist(file).includes("MSFT"), "cross-origin write cannot change state");
  }

  // ---------- static assets ----------
  {
    const page = await call(handler, get("/stock-analysis/"));
    assert.equal(page.status(), 200);
    assert.match(page.body(), /股票仪表盘/);
    assert.match(page.headers()["content-type"] as string, /text\/html/);
    assert(typeof page.headers().etag === "string", "static assets emit an ETag");
    const cachedReq = get("/stock-analysis/");
    cachedReq.headers["if-none-match"] = page.headers().etag as string;
    const notModified = await call(handler, cachedReq);
    assert.equal(notModified.status(), 304, "matching If-None-Match returns 304 without body");
    assert.equal(notModified.body(), "");
    assert.match(page.body(), /<script src="\.\/app\.js"/, "the page loads the compiled bundle");
    assert.match(page.body(), /id="settings"/, "the page exposes the settings button");
    assert.doesNotMatch(page.body(), /id="pulse"/, "the old text breadth line is gone");
    assert.match(page.body(), /id="settings-modal"/, "the page exposes the settings editor");
    assert.match((await call(handler, get("/stock-analysis/app.js"))).headers()["content-type"] as string, /javascript/);
    for (const asset of ["app.js", "style.css"]) assert.equal((await call(handler, get(`/stock-analysis/${asset}`))).status(), 200);
    assert.equal((await call(handler, get("/stock-analysis/../package.json"))).status(), 404);
    const appSource = readFileSync(join(sourceWeb, "app.ts"), "utf8");
    assert(appSource.includes("./api/snapshot"), "the page reads one memory snapshot");
    assert(appSource.includes("api/config"), "the settings editor reads/writes the config file");
    assert(appSource.includes("chart-list") && appSource.includes("indexChartSvg"), "the page renders per-index charts");
    assert(!/api\/(?:market|index-trend|watchlist\/quote)/.test(appSource), "the page does not call retired per-symbol routes");
  }
  await handler.settle();

  // ---------- name/pinyin fuzzy search endpoint ----------
  {
    const searchFile = join(temp, "search", "watchlist.json");
    writeWatchlist(searchFile, []);
    const searchHandler = createDashboardHandler({
      runPy: async (script, args) => {
        if (script === "name_resolver.py" && args[0] == "resolve") {
          return JSON.stringify([
            { code: "600519", name: "贵州茅台", score: 1.0 },
            { code: "00700.HK", name: "腾讯控股", score: 0.9 },
          ]);
        }
        return "{}";
      },
      watchlistFile: searchFile,
      webDir,
    });
    const emptyRes = await call(searchHandler, get("/stock-analysis/api/search?q="));
    assert.equal(emptyRes.status(), 200);
    assert.deepEqual(emptyRes.json().results, []);
    const hitRes = await call(searchHandler, get("/stock-analysis/api/search?q=%E8%8C%85%E5%8F%B0"));
    assert.equal(hitRes.status(), 200);
    assert.deepEqual(hitRes.json().results, [
      { symbol: "600519", name: "贵州茅台", region: "cn", score: 1 },
      { symbol: "00700.HK", name: "腾讯控股", region: "hk", score: 0.9 },
    ]);
    const tooLong = await call(searchHandler, get(`/stock-analysis/api/search?q=${"a".repeat(65)}`));
    assert.equal(tooLong.status(), 400);
    searchHandler.dispose();
  }

  // ---------- resident warmer lifecycle ----------
  {
    const warmFile = join(temp, "warm", "watchlist.json");
    writeWatchlist(warmFile, ["600519"]);
    const warm = fakePython();
    const resident = createDashboardHandler({ runPy: warm.runPy, watchlistFile: warmFile, webDir, warm: true });
    await new Promise(resolve => setTimeout(resolve, 5));
    assert(warm.calls.length > 0, "the warmer starts without waiting for a page");
    resident.dispose();
    await resident.settle();
  }

  // ---------- per-market phase isolation and priority scheduling ----------
  {
    const phaseFile = join(temp, "phase-isolated", "watchlist.json");
    writeWatchlist(phaseFile, ["600519"]);
    const py = fakePython({
      fail: (script, args) => script === "trading_calendar.py" && args[0] === "phase" && args[1] === "CN",
    });
    const isolated = createDashboardHandler({ runPy: py.runPy, watchlistFile: phaseFile, webDir });
    await isolated.tick();
    const snap = (await call(isolated, get("/stock-analysis/api/snapshot"))).json();
    assert.equal(snap.phases.cn, null, "failing CN phase stays isolated");
    assert.equal(snap.phases.us.phase, "post_market", "unaffected US phase still succeeds independently");
    assert.equal(snap.phases.hk.phase, "post_market", "unaffected HK phase still succeeds independently");
    assert(py.maxActive() <= 4, "preserves the 4-process worker limit");
    // Priority-0 phases (6) and priority-1 CN quotes must all start before priority-2 overseas indices.
    const firstQuoteIdx = py.calls.findIndex(c => c.startsWith("stock_data.py:quotes "));
    const firstIndexIdx = py.calls.findIndex(c => c.startsWith("stock_data.py:market_indices "));
    assert(firstQuoteIdx >= 0 && firstIndexIdx > firstQuoteIdx, `expected quotes (${firstQuoteIdx}) before indices (${firstIndexIdx})`);
    isolated.dispose();
  }

  // ---------- package manifest ----------
  const pkg = JSON.parse(readFileSync(join(repoRoot, "dsh", "package.json"), "utf8"));
  assert.equal(pkg.exports["./client"], "./dist/client.js");
  assert.equal(pkg.dsh.client.platform, "web");
  assert(pkg.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-sidebar"));
  assert(pkg.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-layout"));
  const release = readFileSync(join(repoRoot, ".github", "workflows", "custom-release.yml"), "utf8");
  assert(release.includes("dsh/dist/client.js"), "custom release verifies the compiled browser module id");
  assert(release.includes("Verify custom package identity"), "custom release checks the fork package identity");
  const clientSource = readFileSync(join(repoRoot, "dsh", "client.ts"), "utf8");
  assert(clientSource.includes(`id: "${pkg.name}"`), "the browser bundle registers the fork package id");

  // ---------- version/update hint ----------
  assert.equal(isNewerVersion("0.2.13", "0.2.12"), true);
  assert.equal(isNewerVersion("0.2.12", "0.2.12"), false);
  assert.equal(isNewerVersion("0.2.9", "0.2.12"), false);
  assert.equal(isNewerVersion("next", "0.2.12"), false);
  const installed = installedPlugin(join(repoRoot, "dsh"));
  assert(installed, "installedPlugin reads dsh/package.json");
  assert.equal(installed.name, pkg.name);
  assert.equal(installed.latest, undefined, "source checkout does not query npm");

  {
    const versionFile = join(temp, "version", "watchlist.json");
    writeWatchlist(versionFile, []);
    const knownUpdates: Array<string | null> = [];
    const plugin = {
      name: pkg.name,
      version: "0.2.11",
      latest: async (knownUpdate: string | null) => {
        knownUpdates.push(knownUpdate);
        if (knownUpdates.length === 3) return null;
        return knownUpdates.length < 3 ? "0.2.12" : "0.2.13";
      },
    };
    const versioned = createDashboardHandler({ runPy: async () => "{}", watchlistFile: versionFile, webDir, plugin });
    const snapshotVersion = async () => (await call(versioned, get("/stock-analysis/api/snapshot"))).json().plugin;
    assert.deepEqual(await snapshotVersion(), { name: pkg.name, version: "0.2.11", latest: null });
    assert.equal((await snapshotVersion()).latest, "0.2.12");
    now += 60 * MINUTE - 1;
    await snapshotVersion();
    assert.equal(knownUpdates.length, 1, "reuse a successful check for one hour");
    now++;
    await Promise.all([snapshotVersion(), snapshotVersion()]);
    assert.equal(knownUpdates.length, 2, "overlapping polls share the version check after expiry");
    await call(versioned, post("/stock-analysis/api/refresh", {}));
    assert.equal(knownUpdates.length, 3, "manual refresh checks even with a fresh cached result");
    now += 29_999;
    assert.equal((await snapshotVersion()).latest, "0.2.12", "keep the last result when the registry fails");
    assert.equal(knownUpdates.length, 3, "wait 30 seconds before retrying");
    now++;
    await snapshotVersion();
    assert.equal((await snapshotVersion()).latest, "0.2.13");
    assert.deepEqual(knownUpdates, [null, "0.2.12", "0.2.12", "0.2.12"]);
    versioned.dispose();
    const unversioned = createDashboardHandler({ runPy: async () => "{}", watchlistFile: versionFile, webDir });
    assert.equal((await call(unversioned, get("/stock-analysis/api/snapshot"))).json().plugin, null);
    unversioned.dispose();
    for (const name of [pkg.name, "dsh-stock-analysis"]) {
      const installedDir = join(temp, "node_modules", name);
      mkdirSync(join(installedDir, "dist"), { recursive: true });
      writeFileSync(join(installedDir, "package.json"), JSON.stringify({ name, version: "0.2.11" }));
      const found = installedPlugin(join(installedDir, "dist"));
      assert.equal(found?.name, name);
      assert.equal(typeof found?.latest, "function", `${name} registry installs check for updates`);
    }
    const realFetch = globalThis.fetch;
    const configuredRegistry = process.env.npm_config_registry;
    const registries: string[] = [];
    try {
      delete process.env.npm_config_registry;
      let official = Response.json({ version: "unknown" });
      let mirrorVersion = "0.2.13";
      globalThis.fetch = async input => {
        registries.push(String(input));
        return new URL(String(input)).hostname === "registry.npmjs.org"
          ? official.clone()
          : Response.json({ version: mirrorVersion });
      };
      const testInstalled = installedPlugin(join(temp, "node_modules", pkg.name, "dist"));
      assert(testInstalled?.latest);
      const encoded = pkg.name.replace("/", "%2f");
      assert.equal(await testInstalled.latest(null), "0.2.13");
      assert.deepEqual(registries, [
        `https://registry.npmjs.org/${encoded}/latest`,
        `https://registry.npmmirror.com/${encoded}/latest`,
      ]);
      official = new Response(null, { status: 503 });
      mirrorVersion = "0.2.11";
      assert.equal(await testInstalled.latest(null), null, "a mirror at the installed version is inconclusive");
      mirrorVersion = "0.2.12";
      assert.equal(await testInstalled.latest("0.2.13"), null, "a lagging mirror cannot replace a known update");
      mirrorVersion = "0.2.13";
      assert.equal(await testInstalled.latest("0.2.13"), "0.2.13", "a mirror can confirm a known update");
      official = Response.json({ version: "0.2.11" });
      assert.equal(await testInstalled.latest("0.2.13"), "0.2.11", "the primary registry can roll back latest");
      registries.length = 0;
      process.env.npm_config_registry = "https://registry.example/";
      assert.equal(await testInstalled.latest(null), "0.2.13");
      assert.deepEqual(registries, [`https://registry.example/${encoded}/latest`]);
    } finally {
      globalThis.fetch = realFetch;
      if (configuredRegistry === undefined) delete process.env.npm_config_registry;
      else process.env.npm_config_registry = configuredRegistry;
    }
    assert.equal(installedPlugin(join(temp, "nothing")), undefined);
  }

  // ---------- persistent Python worker pool ----------
  {
    const { PythonWorkerPool } = await import("../dsh/worker-pool.js");
    const { resolvePython } = await import("../scripts/venv-python.mjs");
    const { copyFileSync, mkdirSync, writeFileSync } = await import("node:fs");
    const poolDir = join(temp, "worker-pool-tools");
    mkdirSync(poolDir, { recursive: true });
    copyFileSync(join(repoRoot, "tools", "_worker.py"), join(poolDir, "_worker.py"));
    copyFileSync(join(repoRoot, "tools", "_subproc.py"), join(poolDir, "_subproc.py"));
    copyFileSync(join(repoRoot, "tools", "_credentials.py"), join(poolDir, "_credentials.py"));
    copyFileSync(join(repoRoot, "tools", "_paths.py"), join(poolDir, "_paths.py"));
    writeFileSync(join(poolDir, "cli_budgets.json"), "{}\n");
    writeFileSync(
      join(poolDir, "probe.py"),
      [
        "import json, os, sys, time",
        "def main():",
        "    mode = sys.argv[1]",
        "    if mode == 'sleep':",
        "        time.sleep(30)",
        "    if mode == 'crash':",
        "        os._exit(2)",
        "    print(json.dumps({'mode': mode, 'pid': os.getpid()}))",
      ].join("\n") + "\n",
    );
    const fallbacks: string[] = [];
    const pool = new PythonWorkerPool({
      pythonBin: () => resolvePython(repoRoot),
      toolsDir: poolDir,
      fallback: async (script, args) => {
        fallbacks.push(`${script}:${args[0]}`);
        return JSON.stringify({ fallback: true });
      },
      maxIdle: 2,
    });
    try {
      // 1. Warm reuse: consecutive calls share the same worker PID
      const r1 = JSON.parse(await pool.run("probe.py", ["ok1"], 10_000));
      const r2 = JSON.parse(await pool.run("probe.py", ["ok2"], 10_000));
      assert.equal(r1.mode, "ok1");
      assert.equal(r2.mode, "ok2");
      assert.equal(r1.pid, r2.pid, "consecutive pooled calls reuse the same warm worker");

      // 2. quotes and klines bypass the pool via fallback and evict idle workers to stay within maxIdle budget
      const singleBudgetPool = new PythonWorkerPool({
        pythonBin: () => resolvePython(repoRoot),
        toolsDir: poolDir,
        fallback: async (script, args) => {
          fallbacks.push(`${script}:${args[0]}`);
          return JSON.stringify({ fallback: true });
        },
        maxIdle: 1,
      });
      try {
        const before = JSON.parse(await singleBudgetPool.run("probe.py", ["ok1"], 10_000));
        const q = JSON.parse(await singleBudgetPool.run("stock_data.py", ["quotes", "600519"], 10_000));
        const k = JSON.parse(await singleBudgetPool.run("stock_data.py", ["klines", "600519"], 10_000));
        const after = JSON.parse(await singleBudgetPool.run("probe.py", ["ok2"], 10_000));
        assert.equal(q.fallback, true);
        assert.equal(k.fallback, true);
        assert.notEqual(after.pid, before.pid, "fallback execution evicted the idle worker to stay within maxIdle=1");
        assert.deepEqual(fallbacks, ["stock_data.py:quotes", "stock_data.py:klines"]);
      } finally {
        singleBudgetPool.dispose();
      }

      // 3. Mid-flight timeout kills worker and next call recovers on a fresh PID
      const timedOut = JSON.parse(await pool.run("probe.py", ["sleep"], 150));
      assert.ok(typeof timedOut.error === "string");
      const r3 = JSON.parse(await pool.run("probe.py", ["after_timeout"], 10_000));
      assert.equal(r3.mode, "after_timeout");
      assert.notEqual(r3.pid, r1.pid, "timed-out worker is discarded and replaced");

      // 4. Mid-flight AbortSignal cancels and cleans up worker
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 80);
      const midAbort = JSON.parse(await pool.run("probe.py", ["sleep"], 10_000, ac.signal));
      assert.ok(typeof midAbort.error === "string");

      // 5. Worker crash (EOF/exit 2) recovers cleanly on next call
      const crashed = JSON.parse(await pool.run("probe.py", ["crash"], 10_000));
      assert.ok(typeof crashed.error === "string");
      const r4 = JSON.parse(await pool.run("probe.py", ["after_crash"], 10_000));
      assert.equal(r4.mode, "after_crash");

      // 6. Pre-aborted signal rejects cleanly without spawning
      const preAbort = new AbortController();
      preAbort.abort();
      const preRes = JSON.parse(await pool.run("probe.py", ["ok"], 10_000, preAbort.signal));
      assert.ok(typeof preRes.error === "string");
    } finally {
      pool.dispose();
    }
  }

  console.log("dsh dashboard: snapshot, warmer freshness, failures, watchlist, security, assets, worker pool, and package manifest passed");
} finally {
  Date.now = realNow;
  rmSync(temp, { recursive: true, force: true });
}
