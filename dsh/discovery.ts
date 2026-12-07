import type { Context } from "@deepseek-ai/cordis";
import { defineTool, type ToolRegistrationOptions } from "@deepseek-ai/dsh-tools";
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
  "get_technical_analysis",
  "get_news",
]);

// Returns the per-tool registration option; stock tools stay hidden per agent until searched.
export function createToolDiscovery(ctx: Context): (tool: {name: string; description: string}, keywords: readonly string[]) => ToolRegistrationOptions | undefined {
  if (typeof ctx.tools.resolve !== "function" || ctx.tools.get(SEARCH)) return () => undefined;
  const names = new Map<string, string>();
  const keywordMap = new Map<string, readonly string[]>();
  const aliasIndex = new Map<string, Set<string>>();
  const loaded = new WeakMap<object, Set<string>>();
  const indexKeywords = (name: string, keywords: readonly string[]) => {
    for (const raw of keywords) {
      const alias = raw.trim().toLowerCase();
      if (alias.length < 2) continue;
      let tools = aliasIndex.get(alias);
      if (!tools) aliasIndex.set(alias, tools = new Set());
      tools.add(name);
    }
  };
  const ptc = new WeakSet<object>();
  // Search restricted away, or a PTC SDK presentation: expose the full catalog and reset loading.
  const active = (agent: object) => {
    if (ctx.tools.get(SEARCH, agent as never) && !ptc.has(agent)) return true;
    loaded.delete(agent);
    return false;
  };
  ctx.tools.register(defineTool({
    name: SEARCH,
    description: "搜索并加载股票分析工具。重要：本工具只把工具加载到下一次模型请求；不要在同一个 assistant step（同一批 tool call）里同时调用本工具和目标股票工具，目标工具在当步仍会返回 unknown tool。必须先用本工具单独搜索，等结果返回后，在下一步再按原名调用。当前只有 7 个常驻核心工具（get_quote/get_kline/get_market_indices/get_market_stats/get_market_review/get_technical_analysis/get_news）始终可用；其余股票工具在每次 dsh 重启、插件重载或恢复旧会话后都需要重新搜索加载，不要凭记忆直接调用未出现在当前工具列表中的股票工具。query 规则：把用户问题规范化为中文功能词；英文缩写/行话（PE、PB、ROE、MACD、13F、Form 4、ETF、PCF 等）保留英文；股票代码和工具名原样保留，不要翻译。可一次搜索多个工具名（limit 最多 20）。不会执行分析或扩大权限。",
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
      const candidates = [...names]
        .filter(([name]) => ctx.tools.get(name, agent))
        .map(([name, description]) => {
          const keywords = keywordMap.get(name) ?? [];
          const keywordText = keywords.join(" ").toLowerCase();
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
      for (const [alias, tools] of aliasIndex) {
        if (!needle.includes(alias)) continue;
        for (const name of tools) {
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
        .sort((a, b) => b.score - a.score || a.tool.name.length - b.tool.name.length || a.tool.name.localeCompare(b.tool.name))
        .slice(0, limit);
      const set = loaded.get(agent) ?? new Set<string>();
      for (const {tool} of matches) set.add(tool.name);
      loaded.set(agent, set);
      return JSON.stringify({
        loaded: matches.map(({tool}) => tool),
        note: "Loaded tools become callable only in the NEXT model request. Do not call them in the same assistant step as this search; wait for this result, then issue the target tool call in the next step.",
      });
    },
  }));

  // Always-visible prompt rule: the tool list is authoritative, and loading only
  // applies to the next request. Tool descriptions alone were not enough because a
  // model can call a remembered deferred tool without ever searching.
  const getService = (ctx as {get?: (name: string) => unknown}).get;
  const prompt = (typeof getService === "function" ? getService.call(ctx, "systemPrompt") : undefined) as
    | {section?: (section: {name: string; order: number; text: string}) => () => void}
    | undefined;
  const registerSection = prompt?.section;
  if (prompt && typeof registerSection === "function") {
    ctx.effect(() => registerSection.call(prompt, {
      name: "stock-tool-discovery",
      order: 4800,
      text: "股票工具使用规则：当前工具列表是权威的；按需发现模式下只有 7 个核心工具（get_quote/get_kline/get_market_indices/get_market_stats/get_market_review/get_technical_analysis/get_news）常驻。如果某个股票工具不在当前工具列表中，必须先调用 stock_tool_search 加载，不要凭记忆调用。stock_tool_search 只对下一次模型请求生效：不要在同一 assistant step 里同时调用搜索和目标工具；先单独搜索，等结果返回后在下一步再调用。dsh 重启、插件重载或恢复旧会话后，之前加载的工具可能失效，必须重新搜索。",
    }));
  }

  // `when` runs before assembly in a step, so PTC detection applies from the next step.
  ctx.on("system-prompt/assemble", async (_assembly, context, next) => {
    const result = await next();
    if (context.scope) {
      if (result.sections.some(section => section.name === "tools:sdk")) ptc.add(context.scope);
      else ptc.delete(context.scope);
    }
    return result;
  });

  return ({name, description}, keywords) => {
    names.set(name, description);
    keywordMap.set(name, keywords);
    indexKeywords(name, keywords);
    if (CORE_TOOLS.has(name)) return undefined;
    return {when: ({agent}) => !active(agent) || (loaded.get(agent)?.has(name) ?? false)};
  };
}
