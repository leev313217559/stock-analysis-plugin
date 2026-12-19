import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { AgentToolRegistry } from "@deepseek-ai/dsh-tools/pipeline";
import { defineTool, type ToolDefinition } from "@deepseek-ai/dsh-tools";
import type {} from "@deepseek-ai/dsh-system-prompt";

const SEARCH = "stock_tool_search";

// High-frequency tools stay eager so a model mistake (searching the wrong name)
// cannot turn a common quote/index request into "unknown tool". Everything else
// remains search-gated.
export const CORE_TOOLS = new Set([
  "get_quote",
  "get_kline",
  "get_market_indices",
  "get_market_stats",
  "get_market_review",
  "get_sector_rankings",
  "get_limit_up_pool",
  "get_macro_anchors",
  "detect_market_regime",
  "get_capital_flow",
  "get_technical_analysis",
  "get_news",
]);

export function registerStockTools(
  ctx: Context,
  tools: ToolDefinition[],
  enabled: boolean,
  keywords: ReadonlyMap<string, readonly string[]> = new Map(),
) {
  if (enabled && typeof ctx.tools.include === "function" && typeof ctx.tools.getAll === "function") {
    return registerAgentTools(ctx, tools, keywords);
  }
  if (enabled && "resolve" in ctx.tools && typeof ctx.tools.resolve === "function" && !ctx.tools.get(SEARCH)) {
    return registerLegacyTools(ctx, tools, keywords);
  }
  for (const tool of tools) ctx.tools.register(tool);
}

// During startup and teardown the host may have no root registry selected.
function lookup(ctx: Context, name: string, agent?: Agent) {
  try {
    return ctx.tools.get(name, agent);
  } catch (error) {
    if (error instanceof Error && error.name === "ToolRegistryUnavailableError") return undefined;
    throw error;
  }
}

async function registerAgentTools(
  ctx: Context,
  tools: ToolDefinition[],
  keywords: ReadonlyMap<string, readonly string[]>,
) {
  if (lookup(ctx, SEARCH)) {
    for (const tool of tools) ctx.tools.register(tool);
    return;
  }
  // Older dsh releases do not export the registry class.
  const { AgentToolRegistry } = await import("@deepseek-ai/dsh-tools/pipeline");
  const registry = new AgentToolRegistry();
  const deferred = tools.filter(tool => !CORE_TOOLS.has(tool.name));
  for (const tool of deferred) registry.register(tool);
  const allDeferred = deferred.map(tool => tool.name);
  for (const tool of tools) if (CORE_TOOLS.has(tool.name)) ctx.tools.register(tool);
  const loaded = installSearch(ctx, tools, registry, keywords);
  ctx.tools.include(registry);
  const agents = (ctx as {get?: (name: string) => unknown}).get?.("agents") as
    | {list?: () => Agent[]}
    | undefined;
  // A preset may allow stock tools but deny search. The host still enforces
  // its mask on the included registry. Reset discovery when search returns.
  const refresh = (agent: Agent) => {
    registry.set(agent, [...(loaded.get(agent) ?? [])].filter(name => allDeferred.includes(name)));
    if (!lookup(ctx, SEARCH, agent)) {
      loaded.delete(agent);
      registry.set(agent, allDeferred);
    }
  };
  const refreshAll = () => {
    for (const agent of agents?.list?.() ?? []) refresh(agent);
  };
  ctx.on("agent/created", ({agent}) => { refresh(agent); return undefined; });
  ctx.on("tools/change", refreshAll);
  ctx.on("agent/pre-step", async ({agent}, next) => { refresh(agent); return next(); });
  refreshAll();
}

function registerLegacyTools(
  ctx: Context,
  tools: ToolDefinition[],
  keywords: ReadonlyMap<string, readonly string[]>,
) {
  type LegacyOptions = {when: (context: {agent: Agent}) => boolean};
  const legacy: {register(tool: ToolDefinition, options: LegacyOptions): void} = ctx.tools;
  const loaded = installSearch(ctx, tools, undefined, keywords);
  const ptc = new WeakSet<object>();
  // `when` runs before assembly in a step, so PTC detection applies from the next step.
  ctx.on("system-prompt/assemble", async (_assembly, context, next) => {
    const result = await next();
    if (context.scope) {
      if (result.sections.some(section => section.name === "tools:sdk")) ptc.add(context.scope);
      else ptc.delete(context.scope);
    }
    return result;
  });

  const active = (agent: Agent, name: string) => {
    if (ctx.tools.get(SEARCH, agent) && !ptc.has(agent)) {
      return CORE_TOOLS.has(name) || (loaded.get(agent)?.has(name) ?? false);
    }
    loaded.delete(agent);
    return true;
  };
  for (const tool of tools) legacy.register(tool, {when: ({agent}) => active(agent, tool.name)});
}

function installSearch(
  ctx: Context,
  tools: ToolDefinition[],
  registry: AgentToolRegistry | undefined,
  keywords: ReadonlyMap<string, readonly string[]>,
) {
  const loaded = new WeakMap<Agent, Set<string>>();
  const deferredNames = new Set(tools.filter(tool => !CORE_TOOLS.has(tool.name)).map(tool => tool.name));
  const aliasIndex = new Map<string, Set<string>>();
  for (const [name, list] of keywords) {
    for (const raw of list) {
      const alias = raw.trim().toLowerCase();
      if (alias.length < 2) continue;
      let matches = aliasIndex.get(alias);
      if (!matches) aliasIndex.set(alias, matches = new Set());
      matches.add(name);
    }
  }
  const search = defineTool({
    name: SEARCH,
    description: "搜索并加载股票分析工具。重要：本工具只把工具加载到下一次模型请求；不要在同一个 assistant step（同一批 tool call）里同时调用本工具和目标股票工具，目标工具在当步仍会返回 unknown tool。必须先用本工具单独搜索，等结果返回后，在下一步再按原名调用。当前只有 12 个常驻核心工具（get_quote/get_kline/get_market_indices/get_market_stats/get_market_review/get_sector_rankings/get_limit_up_pool/get_macro_anchors/detect_market_regime/get_capital_flow/get_technical_analysis/get_news）始终可用；其余股票工具在每次 dsh 重启、插件重载或恢复旧会话后都需要重新搜索加载，不要凭记忆直接调用未出现在当前工具列表中的股票工具。query 规则：把用户问题规范化为中文功能词；英文缩写/行话（PE、PB、ROE、MACD、13F、Form 4、ETF、PCF 等）保留英文；股票代码和工具名原样保留，不要翻译。可一次搜索多个工具名（limit 最多 20）。不会执行分析或扩大权限。",
    parameters: {
      query: {type: "string", required: true, description: "工具名称或功能关键词"},
      limit: {type: "integer", description: "最多加载数量，默认5，范围1到20"},
    },
    output: {schema: {type: "string"}, render: (_args, value) => [{type: "text", text: value}]},
    async execute({query, limit = 5}, exec) {
      const needle = query.trim().toLowerCase();
      const tokens = needle.match(/[a-z0-9_]+|\p{Script=Han}/gu) ?? [];
      const bigrams = (needle.match(/\p{Script=Han}+/gu) ?? [])
        .flatMap(text => [...text].slice(0, -1).map((_, index) => text.slice(index, index + 2)));
      const terms = [...new Set([...tokens, ...bigrams])];
      if (!terms.length || !Number.isInteger(limit) || limit < 1 || limit > 20) {
        return JSON.stringify({error: "query must contain searchable text and limit must be an integer from 1 to 20"});
      }
      if (!exec.agent) return JSON.stringify({error: "Tool discovery is unavailable for this agent; use its directly exposed tools"});
      const agent = exec.agent;
      const candidates = tools
        .filter(({name}) => registry !== undefined || ctx.tools.get(name, agent))
        .map(({name, description}) => {
          const words = keywords.get(name) ?? [];
          const keywordText = words.join(" ").toLowerCase();
          return {
            tool: {name, description},
            keywordText,
            text: `${name} ${description} ${keywordText}`.toLowerCase(),
          };
        });
      // Generic stock terms should not outrank the specific capability being searched.
      const weights = terms.map(term => 1 / (1 + candidates.filter(({text}) => text.includes(term)).length));
      // Derived alias table: a query containing a shared keyword boosts every tool that
      // registered it; longer aliases (财报日历 vs 财报) win the tie.
      const aliasBoosts = new Map<string, number>();
      for (const [alias, matches] of aliasIndex) {
        if (!needle.includes(alias)) continue;
        for (const name of matches) {
          aliasBoosts.set(name, Math.max(aliasBoosts.get(name) ?? 0, 60 + alias.length * 2));
        }
      }
      const matches = candidates
        .map(({tool, keywordText, text}) => {
          const score = (tool.name === needle ? 1000 : 0)
            + (text.includes(needle) ? 10 : 0)
            + (keywordText.includes(needle) ? 40 : 0)
            + (aliasBoosts.get(tool.name) ?? 0)
            + terms.reduce((sum, term, index) => sum + weights[index]
              * (tool.name.includes(term) ? 4 : keywordText.includes(term) ? 2.5 : text.includes(term) ? 1 : 0), 0);
          return {tool, score};
        })
        .filter(match => match.score > 0)
        .sort((a, b) => b.score - a.score || a.tool.name.length - b.tool.name.length || a.tool.name.localeCompare(b.tool.name));
      const set = new Set(loaded.get(agent));
      const found = [];
      try {
        for (const {tool} of matches) {
          if (registry && !CORE_TOOLS.has(tool.name)) {
            // A hidden tool cannot be resolved. Probe one match synchronously
            // through the host's scoped restrictions before reporting it.
            registry.set(agent, [...[...set].filter(name => deferredNames.has(name)), tool.name]);
            if (ctx.tools.get(tool.name, agent) !== registry.get(tool.name)) continue;
          }
          set.add(tool.name);
          found.push(tool);
          if (found.length === limit) break;
        }
        loaded.set(agent, set);
      } finally {
        registry?.set(agent, [...(loaded.get(agent) ?? new Set())].filter(name => deferredNames.has(name)));
      }
      return JSON.stringify({
        loaded: found,
        note: "Loaded tools become callable only in the NEXT model request. Do not call them in the same assistant step as this search; wait for this result, then issue the target tool call in the next step.",
      });
    },
  });
  ctx.tools.register(search);
  return loaded;
}
