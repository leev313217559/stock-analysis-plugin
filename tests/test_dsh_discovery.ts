import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import SkillRegistry from "@deepseek-ai/dsh-skill";
import { SessionDataService } from "@deepseek-ai/dsh-session-data";
import SessionProjectionRegistry from "@deepseek-ai/dsh-session-projection";
import { createScope } from "@deepseek-ai/dsh-scope";
import SystemPrompt from "@deepseek-ai/dsh-system-prompt";
import ToolRuntime, { defineTool } from "@deepseek-ai/dsh-tools";
import * as NativeRegistry from "@deepseek-ai/dsh-tool-registry-native";
import { ToolCallId } from "@deepseek-ai/dsh-llm";
import * as stockPlugin from "../dsh/index.js";
import { CORE_TOOLS } from "../dsh/discovery.js";

const ctx = new Context();
await (ctx.plugin as unknown as (plugin: unknown) => Promise<unknown>)(SessionDataService);
await ctx.plugin(SessionProjectionRegistry);
await ctx.plugin(SystemPrompt);
await ctx.plugin(ToolRuntime);
await ctx.plugin(NativeRegistry);
await ctx.plugin(SkillRegistry);
const plugin = await ctx.plugin(stockPlugin);
const tools = ctx.get("tools") as typeof ctx.tools;
try {
  tools.register(defineTool({
    name: "other_plugin", description: "Unrelated tool", parameters: {},
    output: {schema: {type: "string"}, render: (_args, value) => [{type: "text", text: value}]},
    async execute() { return "other"; },
  }));
  const first = {};
  const second = {};
  let scopeOwner = ctx;
  await ctx.plugin({name: "discovery-test-scopes", inject: ["tools"], apply(inner: Context) { scopeOwner = inner; }});
  const firstScope = createScope(scopeOwner, first);
  const secondScope = createScope(scopeOwner, second);
  const names = async (scope: object) =>
    (await ctx.systemPrompt.assemble({scope: scope as never})).tools.map(tool => tool.name);
  const call = async (scope: object, name: string, args: object) => {
    const batch = await tools.execute({
      calls: [{type: "tool-call", id: ToolCallId(name), name, arguments: JSON.stringify(args)}],
      agent: scope as Agent, signal: new AbortController().signal,
    });
    return batch.results[0].result;
  };
  const preStep = async (scope: object) => {
    await ctx.waterfall(scope as never, "agent/pre-step", {
      agent: scope as Agent, messages: [], turn: 0, step: 0,
      signal: new AbortController().signal, modelSelection: {provider: "p", model: "m"} as never,
    }, async () => ({kind: "continue"} as never));
  };
  const search = async (scope: object, query: string, limit = 5) => {
    const result = await call(scope, "stock_tool_search", {query, limit});
    assert.equal(result.isError, false, JSON.stringify(result));
    return JSON.parse(String(result.value));
  };

  for (const name of ["get_quote", "get_kline", "get_market_indices", "get_market_stats", "get_market_review", "get_sector_rankings", "get_limit_up_pool", "get_macro_anchors", "detect_market_regime", "get_capital_flow", "get_technical_analysis", "get_news"]) {
    assert(CORE_TOOLS.has(name), `${name} must stay in the eager core set`);
  }
  const initial = await names(first);
  for (const name of ["other_plugin", "stock_tool_search", ...CORE_TOOLS]) {
    assert(initial.includes(name), `core tool ${name} should be eager`);
  }
  assert(!initial.includes("get_financials"), "non-core tools stay search-gated");
  const disabledAtStartup = (secondScope.ctx.get("tools") as typeof ctx.tools).restrict({deny: ["stock_tool_search"]});
  assert((await names(second)).includes("get_quote"), "unavailable search at startup keeps stock tools exposed");
  disabledAtStartup();
  assert((await names(second)).includes("get_quote"), "core tools stay eager after search is re-enabled");
  const found = await search(first, "get_quote", 1);
  assert.equal(found.loaded[0].name, "get_quote");
  assert.match(found.note, /NEXT model request/, "search result must warn that loading applies next step");
  assert.match(found.note, /same assistant step/, "search result must forbid same-step use");
  assert.equal((await search(first, "stock quote", 1)).loaded[0].name, "get_quote", "a general stock keyword must not bury the requested quote capability");
  assert((await search(first, "股票回测")).loaded.some((tool: {name: string}) => tool.name === "run_backtest"), "Chinese capability terms must outrank generic stock characters");
  assert.equal((await search(first, "股票回测", 1)).loaded[0].name, "run_backtest", "generic backtest query must prefer the canonical tool");
  const financialsLoaded = await search(first, "get_financials", 1);
  assert.equal(financialsLoaded.loaded[0].name, "get_financials");
  assert((await names(first)).includes("get_financials"));
  assert(!(await names(second)).includes("get_financials"), "loading must remain agent-local");

  (firstScope.ctx.get("tools") as typeof ctx.tools).restrict({deny: ["get_financials"]});
  const financials = await search(first, "财务");
  assert(!financials.loaded.some((tool: {name: string}) => tool.name === "get_financials"), "search cannot bypass permission restrictions");
  const chinese = await search(second, "财务");
  assert(chinese.loaded.some((tool: {name: string}) => tool.name === "get_financials"), "Chinese descriptions must be searchable");
  await search(second, "get_market_capabilities", 1);
  assert((await names(second)).includes("get_market_capabilities"));
  const capabilities = await call(second, "get_market_capabilities", {market: "HK"});
  assert.equal(capabilities.isError, false);
  assert.equal(JSON.parse(String(capabilities.value)).market, "HK", "a discovered tool must execute the real Python CLI");
  const keywordHits = [
    ["资金流", "get_capital_flow"],
    ["龙虎榜", "get_dragon_tiger"],
    ["研报", "search_comprehensive_intel"],
    ["财报", "get_financials"],
    ["13F", "get_us_holdings"],
    ["PE 估值", "get_valuation_history"],
    ["MACD 金叉", "get_technical_analysis"],
    ["Form 4 内部人", "get_insider_trades"],
    ["组合归因", "attribute_portfolio_return"],
    ["持仓穿透", "analyze_portfolio_lookthrough"],
    ["盈利修正", "analyze_earnings_revisions"],
    ["策略容量", "estimate_strategy_capacity"],
    ["相似走势", "find_similar_periods"],
    ["因子评估", "evaluate_factor"],
  ] as const;
  for (const [query, tool] of keywordHits) {
    const hit = await search(second, query, 5);
    assert(hit.loaded.some((item: {name: string}) => item.name === tool), `keyword ${query} should load ${tool}`);
  }
  const filingAlias = await search(second, "财报", 5);
  assert(filingAlias.loaded.some((item: {name: string}) => item.name === "get_financials"));
  assert(filingAlias.loaded.some((item: {name: string}) => item.name === "get_earnings_calendar"), "shared alias loads both tools");
  const recallCases = JSON.parse(readFileSync(new URL("./fixtures/tool-search-cases.json", import.meta.url), "utf8"));
  for (const {query, expect: expected} of recallCases) {
    const hit = await search(second, query, 8);
    for (const tool of expected) {
      assert(hit.loaded.some((item: {name: string}) => item.name === tool), `recall ${query} should load ${tool}`);
    }
  }
  assert.deepEqual((await search(first, "nonexistent_zzzzz")).loaded, []);
  assert.equal(typeof (await search(first, "get_quote", 0)).error, "string");

  const blockSearch = (firstScope.ctx.get("tools") as typeof ctx.tools).restrict({deny: ["stock_tool_search"]});
  await preStep(first);
  const fallback = await names(first);
  assert(fallback.includes("run_backtest"), "disabled search must restore the stock catalog");
  assert(!fallback.includes("get_financials"), "fallback must preserve permission restrictions");
  blockSearch();
  await preStep(first);
  assert(!(await names(first)).includes("get_financials"), "re-enabled discovery starts with an empty loaded set");
  await firstScope.dispose();
  await secondScope.dispose();
} finally {
  await plugin.dispose();
  await ctx.fiber.dispose();
}

const eager = new Context();
await (eager.plugin as unknown as (plugin: unknown) => Promise<unknown>)(SessionDataService);
await eager.plugin(SessionProjectionRegistry);
await eager.plugin(SystemPrompt);
await eager.plugin(ToolRuntime);
await eager.plugin(NativeRegistry);
await eager.plugin(SkillRegistry);
await eager.plugin(stockPlugin, {toolDiscovery: false});
const eagerTools = eager.get("tools") as typeof eager.tools;
try {
  assert.equal(eagerTools.getAll().length, 83);
  assert.equal(eagerTools.get("stock_tool_search"), undefined);
  assert.equal((await eager.systemPrompt.assemble({scope: {}})).tools.length, 83);
} finally { await eager.fiber.dispose(); }
console.log("dsh discovery: scoped loading, Chinese search, permissions, fallback, and real Python round-trip passed");
