import { withJsonInput } from "../scripts/json-input.mjs";
import { cliJson, failureMessage, withoutNulls } from "../scripts/cli-json.mjs";
import { commandTimeout } from "../scripts/cli-timeout.mjs";
import { execFileTree } from "../scripts/exec-process.mjs";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context } from "@deepseek-ai/cordis";
import { defineTool, type InferArgs, type ParameterSchemaSpec, type ToolDefinition } from "@deepseek-ai/dsh-tools";
// Type-only import: pulls in the `Context.skills` service augmentation.
import type {} from "@deepseek-ai/dsh-skill";
import { resolvePython, venvPythonPath } from "../scripts/venv-python.mjs";
import { registerStockTools } from "./discovery.js";
import { registerDashboard } from "./dashboard.js";
import { PythonWorkerPool } from "./worker-pool.js";

// Indirected so tests can replace the executor without touching node:child_process.
type Executor = (bin: string, argv: string[], timeoutMs?: number, signal?: AbortSignal) => Promise<string>;

export const __defaultExecutor: Executor = async (bin, argv, timeoutMs, signal) => {
  try {
    const stdout = await execFileTree(bin, argv, { timeoutMs: timeoutMs ?? commandTimeout(argv[0], argv.slice(1)), signal });
    return cliJson(stdout);
  } catch (error) {
    // stderr and command arguments are never surfaced.
    const failed = error as { stdout?: string; code?: unknown; killed?: boolean };
    return cliJson(failed.stdout ?? "", failureMessage(failed));
  }
};

let executor: Executor = __defaultExecutor;
export function __setExecutor(fn: Executor) {
  executor = fn;
}

const here = dirname(fileURLToPath(import.meta.url));
// Published: <pkg>/dist -> <pkg>. Dev bundle: dsh/dist -> repo root.
const pkgRoot = [join(here, ".."), join(here, "..", "..")].find(root => existsSync(join(root, "tools"))) ?? join(here, "..");
const toolsDir = join(pkgRoot, "tools");

function pythonBin(): string {
  // Staged-payload layout: the venv may still live at the repo root one level up.
  const own = venvPythonPath(pkgRoot);
  return existsSync(own) ? own : resolvePython(join(pkgRoot, ".."));
}

// The running tool call's exec.signal, so every execute body cancels its child without threading it by hand.
const callSignal = new AsyncLocalStorage<AbortSignal | undefined>();

async function runPy(script: string, args: string[], timeoutMs?: number, signal?: AbortSignal): Promise<string> {
  return executor(pythonBin(), [join(toolsDir, script), ...args], timeoutMs, signal ?? callSignal.getStore());
}

// One canonical stdout contract shared by every tool: execute returns the
// CLI's raw JSON text, render
// relays it to the model as a single text block.
const textOutput = {
  schema: { type: "string" as const },
  render: (_args: unknown, value: string) => [{ type: "text" as const, text: value }],
};

type KeywordedTool = ToolDefinition & {keywords: readonly string[]};

function keyworded(tool: ToolDefinition, keywords: readonly string[]): KeywordedTool {
  return Object.assign(tool, {keywords});
}

function pyTool<const S extends ParameterSchemaSpec>(opts: {
  name: string;
  description: string;
  keywords: readonly string[];
  parameters: S;
  script: string;
  argv: (args: InferArgs<S>) => string[];
}) {
  const {keywords, ...toolOptions} = opts;
  return keyworded(defineTool({
    ...toolOptions,
    output: textOutput,
    async execute(args) {
      return runPy(opts.script, opts.argv(args));
    },
  }), keywords);
}

// Match the other hosts' closed root object for structured JSON-input tools.
function closedTool<const S extends ParameterSchemaSpec>(opts: {
  name: string;
  description: string;
  keywords: readonly string[];
  parameters: S;
  execute: (args: InferArgs<S>) => Promise<string>;
}) {
  const {keywords, ...toolOptions} = opts;
  const tool = defineTool({
    ...toolOptions,
    output: textOutput,
  });
  tool.parameters.additionalProperties = false;
  return keyworded(tool, keywords);
}

// --- Skills ---------------------------------------------------------------

// The same pkgRoot fallback covers published packages and the dev bundle.
const skillsDir = join(pkgRoot, "skills");

// Minimal single-line `key: value` read from the leading YAML frontmatter.
function frontmatterValue(raw: string, key: string): string | undefined {
  const block = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const line = block?.[1].match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
  return line?.[1].trim();
}

// Hermes-style dynamic scan: every skills/<name>/SKILL.md becomes a registered
// skill, so adding a skill directory needs no adapter edit.
function registerSkills(ctx: Context) {
  if (!existsSync(skillsDir)) return;
  for (const child of readdirSync(skillsDir, { withFileTypes: true })) {
    if (!child.isDirectory()) continue;
    const skillFile = join(skillsDir, child.name, "SKILL.md");
    if (!existsSync(skillFile)) continue;
    const raw = readFileSync(skillFile, "utf-8");
    ctx.skills.register({
      name: child.name,
      description: frontmatterValue(raw, "description") ?? child.name,
      // The registry-facing body drops the frontmatter (metadata is carried by
      // the explicit name/description fields above).
      content: raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trimStart(),
      source: "bundled",
      path: skillFile,
      resourceBase: { kind: "directory", path: join(skillsDir, child.name) },
    });
  }
}

// --- Plugin entry (cordis function-plugin form) ----------------------------

export const name = "stock-analysis";
export const inject = ["tools", "skills"];

export function apply(ctx: Context, config: {toolDiscovery?: boolean} = {}) {
  if (config.toolDiscovery !== undefined && typeof config.toolDiscovery !== "boolean") {
    throw new TypeError("toolDiscovery must be a boolean");
  }
  const tools: ToolDefinition[] = [];
  const keywordsByName = new Map<string, readonly string[]>();
  const register = (definition: KeywordedTool) => {
    const {keywords, ...toolDefinition} = definition;
    const tool = {
      ...toolDefinition,
      execute: (args: unknown, exec: Parameters<typeof toolDefinition.execute>[1]) =>
        callSignal.run(exec?.signal, () => toolDefinition.execute(withoutNulls(args), exec)),
    };
    tools.push(tool);
    keywordsByName.set(tool.name, keywords);
  };
  register(
    pyTool({
      name: "get_announcements",
      description: "查询A股巨潮公告、港股HKEXnews公告与美股SEC EDGAR申报标题、日期、类型和原文链接；按日期范围/类别筛选，默认近90天，top=1..500。A/HK返回PDF链接，美股返回document_url/filing_url并需SEC_USER_AGENT；正文用extract_article提取，truncated提示截断。美股category=all含8-K/6-K/DEF14A，不支持forecast/express/interim/dividend。港股支持all/forecast/annual/interim/quarterly/issuance/dividend，类别按HKEX标题与类型识别，筛选类别时total为已读取页内匹配数（total_basis标明）。",
      keywords: ["公告", "披露", "巨潮", "SEC公告", "8-K", "10-K", "年报", "季报", "filing", "announcement", "最新公告", "公告查询", "巨潮资讯", "财报公告", "业绩公告", "港股公告", "HKEX"],
      parameters: {
  "symbol": {
    "type": "string",
    "description": "A股代码、港股代码（如00700.HK）、美股ticker或CIK（6位数字CIK须加CIK前缀，如CIK320193）",
    "required": true
  },
  "category": {
    "type": "string",
    "enum": [
      "all",
      "forecast",
      "express",
      "annual",
      "interim",
      "quarterly",
      "reduction",
      "issuance",
      "inquiry",
      "dividend"
    ],
    "description": "公告类别，默认all；美股仅支持all/annual/quarterly/reduction/issuance/inquiry，8-K/6-K/DEF14A经all查询；港股不支持express/reduction/inquiry"
  },
  "start_date": {
    "type": "string",
    "description": "开始日期YYYY-MM-DD，默认结束日期前90天"
  },
  "end_date": {
    "type": "string",
    "description": "结束日期YYYY-MM-DD，默认今天"
  },
  "top": {
    "type": "number",
    "description": "最多条数1..500，默认50"
  }
},
      script: "value_data.py",
      argv: (p) => ["announcements", p.symbol, "--category", p.category ?? "all", "--start-date", p.start_date ?? "", "--end-date", p.end_date ?? "", "--top", String(p.top ?? 50)],
    })
  );

  register(
    pyTool({
      name: "get_us_holdings",
      description: "查询SEC 13F：mode=auto默认有13F申报时查机构，否则按发行人CIK反查持仓机构；manager/issuer可显式指定。发行人通过官方13D/G精确映射CUSIP，扫描最新已发布13F窗口，处理重述/补充修订，返回实际报告期、截止日及映射覆盖。首次约100MB下载，后续缓存；无映射明确报错，不做名称猜测。需SEC_USER_AGENT含真实联系邮箱，不是实时或全部证券持仓。",
      keywords: ["13F", "机构持仓", "基金持仓", "持仓变动", "institutional holdings", "13F filings", "13F文件", "机构持股", "持仓变化"],
      parameters: {
  "cik": {
    "type": "string",
    "description": "机构或发行人CIK，1..10位数字，如0001067983/0000320193",
    "required": true
  },
  "mode": {"type": "string", "enum": ["auto", "manager", "issuer"], "description": "默认auto；manager查机构组合，issuer反查发行人持仓机构"}
},
      script: "sec_edgar.py",
      argv: (p) => ["holdings", p.cik, ...(p.mode ? ["--mode", p.mode] : [])],
    })
  );

  register(
    pyTool({
      name: "get_insider_trades",
      description: "查询美股发行人近期Form 4/4-A内部人交易（SEC官方XML），保留人员职务、交易代码、买卖方向、数量、价格、脚注和衍生品标志。需SEC_USER_AGENT含真实联系邮箱；days按申报日期筛选，top限制文件数，修订勿重复计数。",
      keywords: ["内部人", "高管交易", "增减持", "Form 4", "insider trades", "insider buying", "持股变动", "13D", "13G", "高管增持", "内部人买卖"],
      parameters: {
  "symbol": {
    "type": "string",
    "description": "美股ticker或发行人CIK",
    "required": true
  },
  "days": {
    "type": "number",
    "description": "申报日期窗口1..365天，默认90"
  },
  "top": {
    "type": "number",
    "description": "最多解析Form 4文件数1..20，默认10"
  }
},
      script: "sec_edgar.py",
      argv: (p) => ["insider_trades", p.symbol, "--days", String(p.days ?? 90), "--top", String(p.top ?? 10)],
    })
  );

  // --- Data Tools ---

  register(
    pyTool({
      name: "get_valuation_history",
      description: "查询A/HK/US股票历史PE-TTM/PB、当前正值分位和10/25/50/75/90分位Band，返回实际采样区间；亏损估值分位为null。years=1..10，按天缓存。A/HK配置LIXINGER_TOKEN时优先理杏仁非金融公司日历史，失败降级百度，不混接来源。美股需SEC_USER_AGENT，按SEC申报日生效的TTM净利润/股东权益/股本与Yahoo周收盘派生（周采样），share_basis标明股本口径。",
      keywords: ["估值历史", "历史PE", "历史PB", "估值分位", "PE-TTM", "valuation history", "估值区间", "历史分位", "百分位", "估值百分位", "历史估值分位", "PE历史", "PB历史", "美股估值"],
      parameters: {
        "symbol": {
          "type": "string",
          "description": "A股代码、港股.HK代码或美股代码",
          "required": true
        },
        "years": {
          "type": "number",
          "description": "历史窗口年数1..10，默认5"
        }
      },
      script: "value_data.py",
      argv: (p) => ["valuation_history", p.symbol, "--years", String(p.years ?? 5)],
    })
  );

  register(
    pyTool({
      name: "get_index_valuation",
      description: "查询中国指数估值历史分位与Band；乐咕乐股PE/PB优先，中证官方历史补充滚动PE并保留近期PE1口径。缺PB时可用LIXINGER_TOKEN补充理杏仁mcw历史，来源与算法分别标明，不混接同一指标。",
      keywords: ["指数估值", "指数PE", "指数PB", "估值分位", "沪深300估值", "中证指数", "index valuation", "估值百分位", "历史分位", "中证500", "创业板指", "上证50"],
      parameters: {
        "symbol": {
          "type": "string",
          "description": "指数代码或名称，如000300、沪深300、000985",
          "required": true
        },
        "years": {
          "type": "number",
          "description": "历史窗口年数1..10，默认5"
        }
      },
      script: "value_data.py",
      argv: (p) => ["index_valuation", p.symbol, "--years", String(p.years ?? 5)],
    })
  );

  register(
    pyTool({
      name: "get_macro_anchors",
      description:
        "查询跨市场宏观、利率、汇率与风险偏好基准（免Key，缓存1小时）：默认组包含中美10年期国债收益率与美债2Y（及中美利差/美债10Y-2Y利差bp）、美元指数DXY、USD/CNH、USD/HKD、推导HKD/CNY，以及VIX、COMEX黄金与WTI原油；可选liquidity_a/liquidity_hk查询A股与港股的流动性、信用和资金面。适用于DCF无风险利率锚、跨币种组合汇率参考与大盘复盘宏观背景",
      keywords: ["宏观", "利率", "国债收益率", "美债", "中美利差", "美元指数", "DXY", "汇率", "USDCNH", "USDHKD", "HKDCNY", "VIX", "黄金", "原油", "流动性", "DR007", "HIBOR", "LPR", "社融", "macro", "risk free rate", "treasury yield", "gold", "crude oil", "liquidity"],
      parameters: {
        group: {
          type: "string",
          enum: ["all", "rates", "fx", "risk", "liquidity_a", "liquidity_hk"],
          description: "基准分组：all=原有rates+fx+risk指标（默认，不含流动性组），rates=中美无风险利率，fx=汇率与美元指数，risk=VIX/黄金/原油；liquidity_a=A股利率、回购定盘、LPR、M1和社融；liquidity_hk=港股美元名义/实际利率、汇率、HIBOR和南向资金",
        },
        days: { type: "integer", description: "历史统计窗口天数（2..365 整数，默认 30）" },
      },
      script: "macro_data.py",
      argv: (p) => ["anchors", "--group", p.group ?? "all", "--days", String(p.days ?? 30)],
    })
  );

  register(
    pyTool({
      name: "get_cds_index",
      description:
        "查询市场级CDS指数作为信用风险偏好背景（非个股CDS或交易信号）。source=cn返回中国货币网CFETS-SHCH高等级/民企/长三角/科创/碳中和在岸CDS指数最新期限曲线（bp）与窗口内各期限变化（percentile为窗口内≤最新值的百分比0..100）；source=global取DTCC公开成交，按日汇总当前5Y系列CDX.NA.IG、iTraxx Europe/Crossover利差（bp）与CDX.NA.HY价格（价格下跌=信用走弱），只比较同一到期系列，是成交中位数而非官方收盘。用index/tenor只取需要的指数和期限，cn历史只为匹配到的指数分页拉取。",
      keywords: ["CDS", "信用风险", "信用利差", "CDX", "iTraxx", "信用违约互换", "credit spread", "credit risk", "民企CDS", "高等级CDS"],
      parameters: {
        source: {
          type: "string",
          enum: ["cn", "global"],
          description: "cn=中国在岸CDS指数（默认），global=DTCC公开成交的CDX/iTraxx",
        },
        days: { type: "number", description: "回看自然日1..90，默认30；global截止到DTCC最新已发布工作日文件" },
        index: { type: "string", description: "指数名，精确匹配优先、否则包含匹配，如民企、科创、高等级、CDX.NA.HY、ITRAXX EUROPE；省略返回全部" },
        tenor: { type: "string", description: "期限，如3M、1Y、5Y；cn按期限过滤，global仅5Y；省略返回全部期限" },
      },
      script: "credit_data.py",
      argv: (p) => [
        "cds_index",
        "--source",
        p.source ?? "cn",
        "--days",
        String(p.days ?? 30),
        "--index",
        p.index ?? "",
        "--tenor",
        p.tenor ?? "",
      ],
    })
  );

  register(
    pyTool({
      name: "get_earnings_calendar",
      description: "查询财报日历：A股report_date必填季度期末，返回预约/修订/实际披露与业绩预告；HK需symbol，优先HKEX已公告业绩审批董事会排期（不是实际披露日）；US/JP需symbol并返回yfinance供应商预计日期（provider_only，非官方确认）。HK可按已知财政期末过滤，未知期次与US/JP请求report_date时另列unverified_schedules；KR/TW不可用。",
      keywords: ["财报日历", "业绩披露", "预约披露", "财报日期", "业绩预告", "earnings calendar", "业绩快报", "披露时间", "财报季", "业绩发布", "财报披露日", "业绩说明会"],
      parameters: {
        "report_date": {
          "type": "string",
          "description": "A股必填季度期末YYYY-MM-DD；HK可选已公告财政期末；US/JP不按此匹配财政期，日期另列unverified_schedules"
        },
        "symbol": {
          "type": "string",
          "description": "A股代码可选（省略查全市场）；HK/US/JP必须提供对应市场股票代码"
        },
        "top": {
          "type": "number",
          "description": "每类最多返回条数1..500，默认50"
        }
      },
      script: "value_data.py",
      argv: (p) => ["earnings_calendar", "--report-date", p.report_date ?? "", "--symbol", p.symbol ?? "", "--top", String(p.top ?? 50)],
    })
  );

  register(
    pyTool({
      name: "get_shareholder_structure",
      description: "查询A股股东户数、十大流通股东变化及沪深交易所季度北向合计持股；官方总量优先，十大HKSCC名义持股仅兜底且标明口径。HK返回港交所南向记录。缺失不当零，期末不等于已公布。",
      keywords: ["股东", "十大股东", "股东户数", "股权结构", "北向持股", "shareholder", "ownership", "大股东", "机构持股", "股东变化"],
      parameters: {
        "symbol": {
          "type": "string",
          "description": "A股代码或港股.HK代码",
          "required": true
        },
        "report_date": {
          "type": "string",
          "description": "A股报告期YYYY-MM-DD；省略时北向使用最新已公布季度，十大股东使用最新财报期；HK忽略"
        }
      },
      script: "value_data.py",
      argv: (p) => ["shareholder_structure", p.symbol, "--report-date", p.report_date ?? ""],
    })
  );

  register(
    pyTool({
      name: "get_etf_details",
      description: "查询A股ETF净值折溢价、规模、披露持仓及沪深完整PCF申赎篮子；篮子不是实际持仓。include_full_holdings=true另取最近可得半年度/年度披露股票表，含数量/市值/报告期，非实时全资产组合；benchmark用于跟踪误差。",
      keywords: ["ETF", "ETF详情", "折溢价", "规模", "PCF", "申赎篮子", "跟踪误差", "ETF holdings", "ETF基金", "净值", "成分股", "规模变动", "跟踪指数"],
      parameters: {
        "include_full_holdings": {"type": "boolean", "description": "显式请求半年度/年度全部披露股票表，默认false；不是实时全资产组合"},
        "symbol": {
          "type": "string",
          "description": "A股ETF代码，如510300",
          "required": true
        },
        "benchmark": {
          "type": "string",
          "description": "可选基准代码：sh000300/399006/000300.SH、中证H30269/93xxxx或^NDX；格式不符报错，不猜测基准"
        },
        "days": {
          "type": "number",
          "description": "净值窗口交易日数10..252，默认60"
        }
      },
      script: "value_data.py",
      argv: (p) => ["etf_details", p.symbol, "--benchmark", p.benchmark ?? "", "--days", String(p.days ?? 60), ...(p.include_full_holdings ? ["--include-full-holdings"] : [])],
    })
  );

  register(
    pyTool({
      name: "get_dividends",
      description: "查询A/HK/US/JP/KR/TW分红历史、除息日历、已实施TTM股息与连续年数；history/calendar由symbol决定市场，US/JP/KR/TW使用yfinance。mode=ranking省略symbol，仅A/HK：A查报告期排行，HK查HKEX/LSEG年度股息率排行（report_date须年末）；排行均非当前TTM收益率。缺失不按零。",
      keywords: ["分红", "股息", "除息", "派息", "股息率", "dividend", "dividend yield", "除权除息", "分红记录", "连续分红", "派息率", "分红方案", "除息日", "股息政策"],
      parameters: {
        "market": {"type": "string", "enum": ["A", "HK"], "description": "仅ranking选择市场，默认A；历史/除息日历由symbol决定"},
        "symbol": {
          "type": "string",
          "description": "history/calendar必填A/HK/US/JP/KR/TW股票代码（如600519、00700.HK、AAPL、7203.T、005930.KS、2330.TW）；ranking省略"
        },
        "mode": {
          "type": "string",
          "description": "history默认；calendar未来已公布除息事件；ranking按market查询A/HK排行",
          "enum": [
            "history",
            "calendar",
            "ranking"
          ]
        },
        "report_date": {
          "type": "string",
          "description": "ranking报告期YYYY-MM-DD，默认上一年年末；HK仅年度年末日期"
        },
        "years": {
          "type": "number",
          "description": "历史窗口年数1..20，默认10"
        },
        "top": {
          "type": "number",
          "description": "排名条数1..500，默认20"
        }
      },
      script: "value_data.py",
      argv: (p) => ["dividends", "--market", p.market ?? "A", "--symbol", p.symbol ?? "", "--mode", p.mode ?? "history", "--report-date", p.report_date ?? "", "--years", String(p.years ?? 10), "--top", String(p.top ?? 20)],
    })
  );

  register(
    pyTool({
      name: "get_kline",
      description:
        "获取股票K线数据（OHLCV）。支持A股（如600519）、港股（如00700.HK）、美股（如AAPL）、日股（如7203.T）、韩股（如005930.KS）、台股（如2330.TW）及A股ETF。A股股票/ETF返回前复权价格，每条记录 adjusted=qfq；sh000xxx/sz399xxx 指数返回原始点位，adjusted=none。需要历史价格自行计算或画图时用；只问指标用 get_technical_analysis，只问现价用 get_quote。每条记录附 source、UTC fetched_at、data_as_of 和 adjusted；非A股复权口径可能为total_return/qfq/unknown，未知不能假定已复权。部分来源附 adjustment_factor（复权价格/原始价格）；缺失不能猜测换算系数。",
      keywords: ["K线", "日K", "周K", "月K", "历史价格", "OHLCV", "kline", "candlestick", "历史行情", "蜡烛图", "前复权", "后复权", "日线", "周线", "月线"],
      parameters: {
        symbol: {
          type: "string",
          required: true,
          description:
            "股票代码，如 600519（A股）、00700.HK（港股）、AAPL（美股）、7203.T（日股）、005930.KS（韩股）、2330.TW（台股）",
        },
        period: {
          type: "string",
          enum: ["daily", "weekly", "monthly"],
          description: "K线周期，默认 daily",
        },
        count: { type: "number", description: "返回数据条数，默认 60" },
      },
      script: "stock_data.py",
      argv: (p) => [
        "kline",
        p.symbol,
        "--period",
        p.period ?? "daily",
        "--count",
        String(p.count ?? 60),
      ],
    })
  );

  register(
    pyTool({
      name: "get_quote",
      description: "获取股票实时行情报价（现价、涨跌幅、量比等）。支持A股、港股、美股、日股、韩股、台股；非交易时段返回最近交易日收盘价并以 as_of/stale 标注；ETF 的 premium_discount_rate 为正=溢价、负=折价。返回 source、UTC fetched_at 和提供方 data_as_of（未知为null）；as_of_basis区分提供方时间与交易日历推断，采集时间不等于行情时间。场外基金用 get_fund_quote；返回已披露净值（非实时价）。",
      keywords: ["行情", "报价", "现价", "涨跌幅", "实时价格", "盘口", "quote", "price", "股价", "最新价", "实时行情", "五档"],
      parameters: {
        symbol: { type: "string", required: true, description: "股票代码（A股如600519，美股如AAPL，港股如00700.HK）" },
      },
      script: "stock_data.py",
      argv: (p) => ["quote", p.symbol],
    })
  );

  register(
    pyTool({
      name: "get_fund_quote",
      description: "获取场外公募基金净值（6位基金代码，如018147）。nav 是已披露日终净值，非实时价；返回 accumulated_nav（累计净值）、change_pct（日涨跌幅）、nav_date（净值日期）。estimated_nav 为估算净值，可能为 null，不能当作实时价；QDII 净值可能滞后 1-2 交易日。",
      keywords: ["场外基金", "基金净值", "公募基金", "NAV", "基金代码", "fund quote", "mutual fund", "估算净值", "累计净值", "开放式基金", "场外公募"],
      parameters: {
        symbol: { type: "string", required: true, description: "6位场外公募基金代码，如 018147" },
      },
      script: "stock_data.py",
      argv: (p) => ["fund_quote", p.symbol],
    })
  );

  register(
    pyTool({
      name: "get_capital_flow",
      description:
        "获取A股资金流向（主力/超大单/大单/中单/小单净流入）。detail=个股每日明细，summary=多日汇总+趋势，sector_flow=板块资金流排行。可配合 get_chip_distribution 验证主力行为",
      keywords: ["资金流", "主力资金", "超大单", "大单", "净流入", "板块资金流", "capital flow", "money flow", "资金流向", "主力动向", "抢筹", "出逃", "大单净额", "资金进出", "净卖出", "smart money"],
      parameters: {
        symbol: {
          type: "string",
          description: "A股股票代码（detail/summary模式必填），如 600519",
        },
        mode: {
          type: "string",
          enum: ["detail", "summary", "sector_flow"],
          description: "模式：detail=每日明细（默认），summary=多日汇总，sector_flow=板块排行",
        },
      },
      script: "stock_data.py",
      argv: (p) => {
        const args = ["capital_flow"];
        if (p.symbol) args.push(p.symbol);
        args.push("--mode", p.mode ?? "detail");
        return args;
      },
    })
  );

  register(
    pyTool({
      name: "get_news",
      description: "获取个股最近N天财经新闻快讯（轻量、无需配置）。需要深度全网情报用 search_comprehensive_intel，按主题搜索用 search_stock_news，读文章全文用 extract_article",
      keywords: ["新闻", "快讯", "个股新闻", "财经新闻", "news", "headlines", "最新消息", "资讯", "个股资讯", "公告新闻", "财经快讯", "新闻速递", "最新报道", "个股消息"],
      parameters: {
        symbol: { type: "string", required: true, description: "股票代码（A股如600519，美股如AAPL，港股如00700.HK）" },
        days: { type: "number", description: "获取最近几天的新闻，默认 3" },
      },
      script: "stock_data.py",
      argv: (p) => ["news", p.symbol, "--days", String(p.days ?? 3)],
    })
  );

  register(
    pyTool({
      name: "get_financials",
      description: "获取股票财务摘要及历史趋势，按天缓存。include_consensus=true 可查分析师一致预期、覆盖数量和 EPS 变化。A股annual=true与periods=10取十年年报；港股可配置LIXINGER_TOKEN取非金融公司财务序列，保留币种/披露日/实际财年，历史比率单位percent。有效Yahoo顶层快照按整组保留，currency为财报币种、market_cap_currency为市值币种、snapshot_source标明来源；缺失值及report_date不混入历史数值/日期。缺token或无权限降级原有来源并标注不足，不补造缺失。估值历史用get_valuation_history，披露排期用get_earnings_calendar。include_dcf_inputs=true时A/港/美股追加年度DCF输入：美股优先SEC companyfacts，A股/港股配置LIXINGER_TOKEN时优先理杏仁，主源缺失字段按同财年同币种用Yahoo补齐并在field_sources标注，仍缺列入missing_fields；total_debt不含租赁，lease_liabilities单列；不估算。",
      keywords: ["财务", "财报", "营收", "净利润", "现金流", "ROE", "毛利率", "financials", "income statement", "balance sheet", "利润表", "资产负债表", "业绩", "增速", "净利率", "财报解读", "DCF输入", "DCF", "自由现金流"],
      parameters: {
        symbol: { type: "string", required: true, description: "股票代码（A股如600519，美股如AAPL，港股如00700.HK）" },
        annual: { type: "boolean", description: "只取年度报告，默认false" },
        periods: { type: "number", description: "返回最近N个报告期1..40，默认1；annual=true时periods=10请求10年年报" },
        consensus_as_of: { type: "string", description: "A 股及美股预期截止日 YYYY-MM-DD（含）。A 股用 RQDATAC_CONF 或 TUSHARE_TOKEN（研报重建），美国用 FISCAL_API_KEY。自动开启预期查询，仅限制 consensus，不回填当前预期。财报超预期须用公告日前一天或更早。" },
        include_consensus: { type: "boolean", description: "附加一致预期，按来源和期间列出 EPS、营收或净利润及覆盖数。默认 false，annual 和 periods 仅控制财报。" },
        include_dcf_inputs: { type: "boolean", description: "追加A/港/美股年度DCF输入（收入/EBIT/税/现金流/资本开支/现金/债务/租赁负债/少数股东/股本），默认false" },
      },
      script: "stock_data.py",
      argv: (p) => {
        const args = ["financials", p.symbol];
        if (p.periods !== undefined && p.periods !== 1) args.push("--periods", String(p.periods));
        if (p.annual) args.push("--annual");
        if (p.include_consensus) args.push("--include-consensus");
        if (p.consensus_as_of) args.push("--consensus-as-of", String(p.consensus_as_of));
        if (p.include_dcf_inputs) args.push("--include-dcf-inputs");
        return args;
      },
    })
  );

  // --- Analysis Tools ---

  register(
    pyTool({
      name: "get_technical_analysis",
      description:
        "获取股票技术面分析（MA/MACD/RSI/BOLL/KDJ/成交量等指标 + 100分综合评分 + 6级买卖信号 + 趋势/偏离度/支撑压力位；附 trend_temperature（实验性EMA差/ATR描述；direction为均线方向；validation_status=not_validated，非星球指标，七档不作入场依据；另附 trend_horizons：21/63/252根日K月度动量，建议count=360，非概率、未验证）；多周期共振时 resonance.direction ∈ aligned_bullish/aligned_bearish/divergent）。个股技术面综合判断与买卖时机分析的首选；只要均线数值或自定义周期用 calculate_ma，专问量价用 get_volume_analysis，扫当日异动用 detect_anomaly",
      keywords: ["技术分析", "技术指标", "MACD", "RSI", "KDJ", "BOLL", "金叉", "死叉", "超买超卖", "买卖信号", "支撑压力", "technical analysis", "技术面", "支撑位", "压力位", "买卖点"],
      parameters: {
        symbol: { type: "string", required: true, description: "股票代码（A股如600519，美股如AAPL，港股如00700.HK）" },
        period: {
          type: "string",
          enum: ["daily", "weekly", "monthly"],
          description: "分析周期，默认 daily",
        },
        count: { type: "number", description: "用于计算指标的K线条数，默认 120" },
        periods: {
          type: "string",
          description: '多周期共振分析，逗号分隔的周期列表，如 "daily,weekly"；不传则只分析 period 指定的单周期',
        },
      },
      script: "technical.py",
      argv: (p) => {
        const args = [
          "analyze",
          p.symbol,
          "--period",
          p.period ?? "daily",
          "--count",
          String(p.count ?? 120),
        ];
        if (p.periods) args.push("--periods", p.periods);
        return args;
      },
    })
  );

  register(
    pyTool({
      name: "analyze_pattern",
      description:
        "K线形态识别 — 检测十字星、锤子线、吞没、启明星、黄昏星、双底、20日突破等12+种经典形态。综合技术面判断用 get_technical_analysis",
      keywords: ["K线形态", "技术形态", "十字星", "锤子线", "吞没形态", "启明星", "黄昏星", "双底", "形态识别", "candlestick pattern", "反转形态", "早晨之星", "缺口", "红三兵", "岛形反转"],
      parameters: {
        symbol: { type: "string", required: true, description: "股票代码（A股如600519，美股如AAPL，港股如00700.HK）" },
        period: {
          type: "string",
          enum: ["daily", "weekly", "monthly"],
          description: "K线周期，默认 daily",
        },
        days: { type: "number", description: "分析的K线天数，默认 60" },
      },
      script: "pattern.py",
      argv: (p) => [
        "analyze",
        p.symbol,
        "--period",
        p.period ?? "daily",
        "--days",
        String(p.days ?? 60),
      ],
    })
  );

  register(closedTool({
    name: "analyze_intraday_t0",
    description:
      "A股分钟级分时承接与底仓T0观察、无状态回放。基于调用方已有的1m/5m OHLCV、可选逐笔和底仓，输出VWAP、支撑回踩、两根确认、数据缺失与等量配对条件；无自动下单。analyze=单日观察（默认），需同一交易日从开盘起连续、已收盘的分钟K线（时间戳为收盘时点并带UTC偏移，成交量为股、成交额为元）；backtest=按sessions逐日回放固定阈值，需每个session提供price_limits与regime。只有日线、盘口快照或未收盘分钟数据时不可用。",
    keywords: ["分时承接", "做T", "T0", "底仓T0", "VWAP", "回踩", "支撑", "分钟K线", "逐笔", "主动买卖", "分时回放", "intraday", "T+0", "replay", "minute bars", "support hold"],
    parameters: {
      mode: {
        type: "string",
        enum: ["analyze", "backtest"],
        description: "analyze=单日观察（默认）；backtest=按sessions逐日回放固定阈值",
      },
      market: { type: "string", enum: ["A"], description: "市场，仅支持A股" },
      period: { type: "string", enum: ["1m", "5m"], description: "已收盘K线周期，默认1m" },
      bars: {
        type: "array",
        description: "当日从开盘起连续的已收盘分钟OHLCV；时间戳为收盘时点，成交量为股，逐根成交额为元",
        items: {
          type: "object",
          properties: {
            timestamp: { type: "string", description: "带UTC偏移的ISO 8601时间", required: true },
            open: { type: "number", required: true },
            high: { type: "number", required: true },
            low: { type: "number", required: true },
            close: { type: "number", required: true },
            volume: { type: "integer", required: true },
            amount: { type: "number" },
          },
          additionalProperties: false,
        },
      },
      support: {
        type: "object",
        description: "回踩前已知且固定的支撑价及时间",
        properties: {
          price: { type: "number", required: true },
          basis: {
            type: "string",
            enum: ["platform", "intraday_low", "daily_ma5", "daily_ma10", "minute_ma5", "minute_ma10", "vwap"],
            required: true,
          },
          as_of: { type: "string", description: "带UTC偏移的ISO 8601时间", required: true },
        },
        additionalProperties: false,
      },
      ticks: {
        type: "array",
        description: "可选真实逐笔，volume为股",
        items: {
          type: "object",
          properties: {
            timestamp: { type: "string", description: "带UTC偏移的ISO 8601时间", required: true },
            side: { type: "string", enum: ["buy", "sell", "unknown"], required: true },
            volume: { type: "integer", required: true },
          },
          additionalProperties: false,
        },
      },
      tick_side_basis: { type: "string", description: "逐笔主动买卖方向的来源和判定口径；提供ticks时必填" },
      benchmark_bars: {
        type: "array",
        description: "大盘分钟收盘价，时间与个股一致",
        items: {
          type: "object",
          properties: {
            timestamp: { type: "string", description: "带UTC偏移的ISO 8601时间", required: true },
            close: { type: "number", required: true },
          },
          additionalProperties: false,
        },
      },
      sector_bars: {
        type: "array",
        description: "行业分钟收盘价，时间与个股一致",
        items: {
          type: "object",
          properties: {
            timestamp: { type: "string", description: "带UTC偏移的ISO 8601时间", required: true },
            close: { type: "number", required: true },
          },
          additionalProperties: false,
        },
      },
      daily_ma5: { type: "number", description: "用已完成日K算出的MA5，仅作趋势过滤" },
      price_limits: {
        type: "object",
        description: "分析模式使用当日实际涨跌停价；缺失时仍可观察承接，配对数量留空。回放在每个session提供",
        properties: {
          lower: { type: "number", required: true },
          upper: { type: "number", required: true },
        },
        additionalProperties: false,
      },
      target_price: { type: "number", description: "预先设定的配对退出参考价" },
      order: {
        type: "object",
        description: "底仓股数、可卖股数、最小单位、可用现金和往返成本；回放必填",
        properties: {
          base_shares: { type: "integer", required: true },
          sellable_shares: { type: "integer", required: true },
          lot_size: { type: "integer", required: true },
          cash: { type: "number", required: true },
          buy_fee_bps: { type: "number", required: true },
          sell_fee_bps: { type: "number", required: true },
          minimum_fee: { type: "number", required: true },
          slippage_bps: { type: "number", required: true },
        },
        additionalProperties: false,
      },
      sessions: {
        type: "array",
        description: "回放专用，按日递增。每项使用上述观察字段，另含price_limits.lower/upper与事先确定的regime；底仓及成本用顶层order",
        items: { type: "object", additionalProperties: true },
      },
      out_of_sample_from: {
        type: "string",
        description: "回放专用，样本外起始交易日YYYY-MM-DD（含该日）",
      },
    },
    async execute(params) {
      return withJsonInput(params, (path: string) =>
        runPy("intraday_t0.py", [params.mode === "backtest" ? "backtest" : "analyze", "--input", path]));
    },
  }));

  // --- Market Tools ---

  register(
    pyTool({
      name: "get_market_indices",
      description:
        "获取主要市场指数行情。CN: 上证/深证/创业板/科创50/沪深300；HK: 恒生/国企/科技；US: 道琼斯/纳斯达克/标普500；JP: 日经225/东证；KR: KOSPI/KOSDAQ；TW: 台湾加权。大盘复盘用 get_market_review 一站式获取",
      keywords: ["指数", "大盘", "上证指数", "深证成指", "创业板指", "恒生指数", "纳斯达克", "标普500", "market indices", "大盘指数", "恒指", "纳指", "道指", "日经", "KOSPI", "台股加权"],
      parameters: {
        region: {
          type: "string",
          enum: ["cn", "hk", "us", "jp", "kr", "tw"],
          description: "市场区域，默认 cn",
        },
      },
      script: "stock_data.py",
      argv: (p) => ["market_indices", "--region", p.region ?? "cn"],
    })
  );

  register(
    pyTool({
      name: "get_sector_rankings",
      description:
        "获取板块涨跌幅排行。market=A（默认）为A股板块（含领涨股、涨跌家数等），board_type=industry（默认）为行业、concept为概念；market=US用SPDR行业ETF最近两个收盘作美股11个行业代理（仅industry，proxy字段标注，非交易所官方行业数据）。支持查看涨幅榜/跌幅榜/双向",
      keywords: ["板块排行", "行业涨幅", "概念板块", "领涨板块", "板块轮动", "sector ranking", "sector performance", "热点板块", "概念排行", "板块强度", "板块涨跌", "行业排名", "概念板块排行", "美股行业", "SPDR", "行业ETF"],
      parameters: {
        top: { type: "number", description: "返回排名前N的板块，默认 10" },
        direction: {
          type: "string",
          enum: ["top", "bottom", "both"],
          description: "top=涨幅榜（默认），bottom=跌幅榜，both=双向",
        },
        board_type: {
          type: "string",
          enum: ["industry", "concept"],
          description: "板块类型：industry=行业（默认），concept=概念",
        },
        market: {
          type: "string",
          enum: ["A", "US"],
          description: "市场：A=A股（默认），US=美股行业ETF代理",
        },
      },
      script: "stock_data.py",
      argv: (p) => [
        "sector_rankings",
        "--top",
        String(p.top ?? 10),
        "--direction",
        p.direction ?? "top",
        "--board-type",
        p.board_type ?? "industry",
        "--market",
        p.market ?? "A",
      ],
    })
  );

  register(
    pyTool({
      name: "get_sector_constituents",
      description:
        "查询A股板块成分股（正向映射：板块→股票列表）。板块名支持模糊匹配（如「创新药」自动解析到精确板块名），东财行业/概念 + 新浪多源 failover，结果按用户目录缓存7天。仅支持A股；反向查个股所属板块用 resolve_stock_sectors",
      keywords: ["板块成分", "成分股", "板块股票", "行业成分", "sector constituents", "constituents", "板块有哪些股票", "行业成分股", "概念股", "成分股列表", "板块个股", "概念成分", "行业个股"],
      parameters: {
        sector: {
          type: "string",
          required: true,
          description: "板块名称（可模糊，如 创新药、半导体）",
        },
        board_type: {
          type: "string",
          enum: ["industry", "concept", "auto"],
          description: "板块类型：industry=行业，concept=概念，auto=自动（默认）",
        },
      },
      script: "stock_data.py",
      argv: (p) => [
        "sector_constituents",
        p.sector,
        "--board-type",
        p.board_type ?? "auto",
      ],
    })
  );

  register(
    pyTool({
      name: "resolve_stock_sectors",
      description:
        "查询个股所属板块（反向映射：个股→板块）。A股返回东财行业 + efinance 概念/板块（雪球行业兜底，需 XUEQIU_TOKEN），港股返回 yfinance GICS 英文 sector/industry 口径。板块级情报（如「创新药回调」）映射到池内个股时调本工具；正向查板块成分股用 get_sector_constituents",
      keywords: ["个股板块", "所属行业", "概念板块", "板块查询", "sector lookup", "板块归属", "个股概念", "行业分类"],
      parameters: {
        symbol: {
          type: "string",
          required: true,
          description: "股票代码（A股如 600519，港股如 00700.HK）",
        },
      },
      script: "stock_data.py",
      argv: (p) => ["resolve_stock_sectors", p.symbol],
    })
  );

  register(
    pyTool({
      name: "get_stock_info",
      description:
        "获取股票基本信息（行业、板块、上市日期、总股本等）。A股返回板块/行业，其他市场返回行业/公司简介",
      keywords: ["股票信息", "公司简介", "行业分类", "上市日期", "总股本", "stock info", "company profile", "公司资料", "主营业务", "所属行业", "上市时间"],
      parameters: {
        symbol: { type: "string", required: true, description: "股票代码（A股如600519，美股如AAPL，港股如00700.HK）" },
      },
      script: "stock_data.py",
      argv: (p) => ["stock_info", p.symbol],
    })
  );

  register(
    pyTool({
      name: "get_chip_distribution",
      description:
        "获取A股筹码分布数据（获利比例、平均成本、90%/70%成本集中度）。仅支持A股。与 get_capital_flow 配合验证主力行为",
      keywords: ["筹码", "筹码分布", "成本分布", "获利比例", "成本集中度", "chip distribution", "获利盘", "套牢盘", "筹码峰", "成本线", "筹码集中度"],
      parameters: {
        symbol: {
          type: "string",
          required: true,
          description: "A股股票代码，如 600519",
        },
      },
      script: "stock_data.py",
      argv: (p) => ["chip_distribution", p.symbol],
    })
  );

  register(
    pyTool({
      name: "get_market_stats",
      description:
        "获取市场整体统计（涨跌家数、平均/中位涨幅、涨跌Top5、总成交额）。market=A（默认）含涨停跌停数；HK/US基于东方财富全市场快照，无涨跌停制度，涨跌停字段为null。用于衡量市场整体情绪与温度",
      keywords: ["涨跌家数", "涨停跌停", "市场宽度", "成交额", "市场情绪", "market stats", "market breadth", "赚钱效应", "市场温度", "跌停家数", "涨停家数", "涨跌分布", "市场热度", "涨停数", "跌停数", "港股宽度", "美股宽度"],
      parameters: {
        market: {
          type: "string",
          enum: ["A", "HK", "US"],
          description: "市场：A（默认）/HK/US",
        },
      },
      script: "stock_data.py",
      argv: (p) => ["market_stats", "--market", p.market ?? "A"],
    })
  );

  register(
    pyTool({
      name: "get_limit_up_pool",
      description:
        "获取A股涨停池/涨停板复盘——当日涨停个股，含连板数、封板资金、炸板次数、首末次封板时间、所属行业。短线情绪与龙头战法核心数据",
      keywords: ["涨停", "涨停池", "连板", "封板", "炸板", "涨停复盘", "limit up", "limit-up pool", "涨停板", "首板", "二板", "打板", "封单", "晋级", "龙头", "涨停原因", "连板高度"],
      parameters: {
        date: { type: "string", description: "日期（YYYYMMDD），默认当日；非交易日或未来日期自动回退到最近交易日（返回含 requested_date 与 stale 标注）" },
      },
      script: "stock_data.py",
      argv: (p) => {
        const args = ["limit_up_pool"];
        if (p.date) args.push("--date", p.date);
        return args;
      },
    })
  );

  register(
    pyTool({
      name: "get_dragon_tiger",
      description:
        "获取A股龙虎榜——上榜个股净买额/买入额/卖出额/上榜原因/解读，可按个股过滤",
      keywords: ["龙虎榜", "上榜", "净买额", "游资", "dragon tiger", "top list", "席位", "营业部", "净买入", "打板", "龙虎榜数据", "上榜原因", "资金席位", "游资动向"],
      parameters: {
        date: { type: "string", description: "日期（YYYY-MM-DD），默认当日；非交易日或未来日期自动回退到最近交易日（返回含 requested_date 与 stale 标注）" },
        symbol: { type: "string", description: "A股股票代码（可选，按个股过滤），如 600519" },
        top: { type: "number", description: "返回前N条，默认 20" },
      },
      script: "stock_data.py",
      argv: (p) => {
        const args = ["dragon_tiger"];
        if (p.date) args.push("--date", p.date);
        if (p.symbol) args.push("--symbol", p.symbol);
        args.push("--top", String(p.top ?? 20));
        return args;
      },
    })
  );

  register(
    pyTool({
      name: "get_hot_stocks",
      description: "获取A股全市场人气热搜榜（东方财富人气榜）",
      keywords: ["人气榜", "热搜", "热门股", "关注度", "hot stocks", "popular stocks", "讨论热度", "散户", "龙头", "热门榜", "人气排名"],
      parameters: {
        top: { type: "number", description: "返回前N只，默认 20" },
      },
      script: "stock_data.py",
      argv: (p) => ["hot_stocks", "--top", String(p.top ?? 20)],
    })
  );

  register(
    pyTool({
      name: "get_margin_trading",
      description:
        "获取A股个股融资融券明细（融资余额/融资买入额/融券余量等，上交所/深交所官方数据按交易所分流），返回最近N个交易日序列（最新在前）。金额单位为元，short_*_shares 单位为股。include_ratio=true追加同日融资买入/成交额百分比（margin_buy_ratio_pct），缺少同日元口径成交额则为null。仅两融标的有数据，非两融标的返回错误",
      keywords: ["融资融券", "两融", "融资余额", "融券余量", "margin trading", "securities lending", "融资买入", "融券卖出", "杠杆资金", "两融余额", "融资净买入"],
      parameters: {
        symbol: { type: "string", required: true, description: "A股股票代码，如 600519" },
        include_ratio: { type: "boolean", description: "追加同日融资买入占比，默认false" },
        days: { type: "number", description: "返回最近N个交易日，默认 10" },
      },
      script: "stock_data.py",
      argv: (p) => ["margin_trading", p.symbol, "--days", String(p.days ?? 10), ...(p.include_ratio ? ["--include-ratio"] : [])],
    })
  );

  register(
    pyTool({
      name: "get_northbound_flow",
      description:
        "获取北向资金市场级净买入序列（最新在前，单位亿元）。数据口径：东方财富沪深港通历史数据；2024-08-16 起交易所停止披露日度净买额，仅 2024-08 之前历史数据可查（近期小 days 窗口会返回停披错误，加大 days 可取历史）",
      keywords: ["北向资金", "沪股通", "深股通", "外资流入", "northbound", "foreign flow", "陆股通", "北向净流入", "外资持股"],
      parameters: {
        days: { type: "number", description: "返回最近N个交易日，默认 10" },
      },
      script: "stock_data.py",
      argv: (p) => ["northbound_flow", "--days", String(p.days ?? 10)],
    })
  );

  register(
    pyTool({
      name: "get_fundamental_context",
      description:
        "获取A股基本面上下文（估值 PE/PB/市值 + 营收/净利增速 + ROE/毛利率/净利率 + 分红历史）。用于评估公司质地与长期持有价值",
      keywords: ["基本面", "估值", "PE", "PB", "市值", "ROE", "成长性", "分红", "fundamentals", "valuation", "公司质地", "盈利能力", "股息率", "估值水平"],
      parameters: {
        symbol: {
          type: "string",
          required: true,
          description: "A股股票代码，如 600519",
        },
      },
      script: "stock_data.py",
      argv: (p) => ["fundamental_context", p.symbol],
    })
  );

  // --- Screener & Backtest ---

  register(
    pyTool({
      name: "screen_stocks",
      description:
        "全市场股票筛选（AlphaSift L1 多因子硬筛 + 市场情绪调节）。按PE/PB/市值/换手率/涨跌幅/量比等因子过滤和评分，流动性分使用成交额turnover（不可作过滤条件），可用 l2 开启质量/成长/动量/波动率/资金流增强。显式筛选条件缺少数据时报error，filters_applied只列实际执行的条件。候选factor_coverage列出可用/缺失因子、加权覆盖率和effective_weights；L1与L2均按可用因子归一化后排序，缺失/非有限值不按零分计；L2另返回effective_scores供结合市场系数复算final，按可用因子重归一化，高分不代表数据完整。选股预算按候选数量及采集批次计算，top须为正整数。",
      keywords: ["选股", "股票筛选", "多因子", "条件选股", "PE筛选", "市值筛选", "stock screener", "screen", "股票池", "换手率", "涨幅筛选", "低估值"],
      parameters: {
        market: {
          type: "string",
          enum: ["A", "HK", "US"],
          description: "市场，默认 A",
        },
        top: { type: "number", description: "返回排名前N的股票，默认 20" },
        config: { type: "string", description: "自定义筛选配置YAML文件路径，不填用默认配置" },
        l2: { type: "boolean", description: "开启L2量化增强（质量/成长/真实动量/波动率/资金流因子，逐股抓取数据较慢），默认关闭" },
      },
      script: "screener.py",
      argv: (p) => {
        const args = ["screen", "--market", p.market ?? "A", "--top", String(p.top ?? 20)];
        if (p.config) args.push("--config", p.config);
        if (p.l2) args.push("--l2");
        return args;
      },
    })
  );

  register(closedTool({
    name: "calculate_rotation_metrics",
    description: "行业轮动数值复核：输入真实MC-dropout样本和/或历史成交计数，计算集中度和原始配权；不训练模型、不生成买入信号，零历史不补默认值。",
    keywords: ["轮动指标", "集中度", "配权", "历史成交计数", "MC dropout", "rotation metrics", "轮动", "样本", "历史成交"],
    parameters: {
  "prediction_samples": {
    "type": "array",
    "description": "1..100组，总样本<=100000；和trade_counts至少提供一项",
    "items": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "symbol": {
          "type": "string",
          "description": "唯一标的标识",
          "required": true
        },
        "samples": {
          "type": "array",
          "description": "2..100000个真实MC-dropout预测；不得用随机数或动量代替",
          "items": {
            "type": "number",
            "description": "同一模型/标的/时间的有限线性输出，不是价格或收益率"
          },
          "required": true
        }
      }
    }
  },
  "trade_counts": {
    "type": "array",
    "description": "1..100条已完成历史成交计数；不得使用决策后的交易",
    "items": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "symbol": {
          "type": "string",
          "description": "唯一标的标识；代码别名须先统一",
          "required": true
        },
        "buys": {
          "type": "number",
          "description": "此前已平仓买入周数，非负整数",
          "required": true
        },
        "wins": {
          "type": "number",
          "description": "此前盈利平仓次数，0..buys",
          "required": true
        },
        "streak": {
          "type": "number",
          "description": "此前连续盈利交易次数，0..wins",
          "required": true
        }
      }
    }
  }
},
    async execute(params) {
      return withJsonInput(params, (path: string) =>
        runPy("sector_rotation.py", ["analyze", "--input", path]));
    },
  }));

  register(closedTool({
    name: "backtest_rotation_allocation",
    description: "行业轮动配权分项回测：代码自动取行情，或传明确币种/复权OHLCV；相同每周全池买卖下比较等权与历史配权。按市场和报价币种独立资金，支持A/HK/US/JP/KR/TW；不是完整论文深度模型或跨币种共享资金回测。",
    keywords: ["行业轮动回测", "配权回测", "轮动配权", "等权比较", "rotation backtest", "allocation backtest", "行业轮动", "资金分配", "等权配置", "轮动策略", "配权"],
    parameters: {
  "symbols": {
    "type": "array",
    "description": "1..20只自动取数，与datasets互斥；任一失败整池停止",
    "items": {
      "type": "string",
      "description": "唯一股票/ETF代码，按插件代码格式"
    }
  },
  "datasets": {
    "type": "array",
    "description": "1..20个离线数据集，与symbols互斥；8MiB JSON输入上限",
    "items": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "symbol": {
          "type": "string",
          "description": "A六位代码/HK如2800.HK/US如XLK/JP如1306.T/KR如069500.KS/TW如0050.TW",
          "required": true
        },
        "currency": {
          "type": "string",
          "description": "已核实报价币种三字母代码，不按上市地猜测",
          "required": true
        },
        "price_basis": {
          "type": "string",
          "enum": [
            "qfq",
            "total_return",
            "split_adjusted"
          ],
          "description": "已核实且一致的复权口径",
          "required": true
        },
        "bars": {
          "type": "array",
          "description": "递增唯一daily OHLCV，2..20000行，包含评估前预热；总量<=100000",
          "items": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
              "date": {
                "type": "string",
                "description": "YYYY-MM-DD",
                "required": true
              },
              "open": {
                "type": "number",
                "description": "有限正OHLC价格；volume非负",
                "required": true
              },
              "high": {
                "type": "number",
                "description": "有限正OHLC价格；volume非负",
                "required": true
              },
              "low": {
                "type": "number",
                "description": "有限正OHLC价格；volume非负",
                "required": true
              },
              "close": {
                "type": "number",
                "description": "有限正OHLC价格；volume非负",
                "required": true
              },
              "volume": {
                "type": "number",
                "description": "有限正OHLC价格；volume非负",
                "required": true
              },
              "adjusted": {
                "type": "string",
                "description": "可选逐bar复权标记，存在时必须与price_basis一致"
              },
              "source": {
                "type": "string",
                "description": "可选行情来源标识，用于数据覆盖报告"
              }
            }
          },
          "required": true
        }
      }
    }
  },
  "start_date": {
    "type": "string",
    "description": "评估起始YYYY-MM-DD；跨边界周不交易，不能用评估期收益初始化配权",
    "required": true
  },
  "end_date": {
    "type": "string",
    "description": "已收盘截止YYYY-MM-DD；不完整末周不成交",
    "required": true
  },
  "history_start_date": {
    "type": "string",
    "description": "仅代码模式；默认评估前一年，必须早于start_date"
  },
  "warmup_weeks": {
    "type": "number",
    "description": "评估前完整历史交易周1..104整数，默认26；不足停止"
  },
  "capital": {
    "type": "number",
    "description": "每市场/报价币种分组独立初始资金，默认1000000，不是混合池总额"
  },
  "cost_per_side": {
    "type": "number",
    "description": "每边比例成本0..0.1，默认0.001；买入预算含费用"
  }
},
    async execute(params) {
      return withJsonInput(params, (path: string) =>
        runPy("sector_rotation.py", ["backtest", "--input", path]));
    },
  }));

  register(closedTool({
    name: "analyze_trend_strategy",
    description: "月度右侧趋势策略：直接传同市场A/HK/US股票代码，自动获取日K，输出月度新入/持有/退出与逆波动预算。as_of默认最近已收盘交易日，持仓可选且不保存，不自动下单；跨样本仍not_validated。",
    keywords: ["趋势策略", "月度轮动", "右侧交易", "趋势跟踪", "动量策略", "trend strategy", "momentum", "趋势股", "月线", "动量", "持有", "退出", "右侧"],
    parameters: {
  "symbols": {
    "type": "array",
    "items": {
      "type": "string"
    },
    "description": "同一市场的完整股票池，1..100只；A如600036，HK如0700.HK，US如AAPL",
    "required": true
  },
  "as_of": {
    "type": "string",
    "description": "可选已收盘截止日期YYYY-MM-DD，默认该市场最近已收盘交易日"
  },
  "held_symbols": {
    "type": "array",
    "items": {
      "type": "string"
    },
    "description": "可选，as_of时真实持股代码，必须在股票池中；省略代表初始空仓，不保存账户"
  },
  "pending_exit_symbols": {
    "type": "array",
    "items": {
      "type": "string"
    },
    "description": "可选，真实持股中此前已锁定且未成交的退出代码"
  },
  "slots": {
    "type": "number",
    "description": "可选固定容量K，默认ceil(N/3)，不得小于真实持股数量"
  }
},
    async execute(params) {
      return withJsonInput(params, (path: string) =>
        runPy("trend_strategy.py", ["fetch", "--input", path]));
    },
  }));

  register(
    pyTool({
      name: "run_backtest",
      description:
        "策略回测（AlphaEvo）。读取YAML策略定义，在历史数据上模拟交易，输出收益率/回撤/胜率等指标。只想知道单个技术信号的历史胜率用更轻量的 evaluate_signal。period为实际数据期间，requested_period保留请求期间，warnings提示覆盖差异；年化按实际期间计算。默认前日收盘信号、次日开盘成交；YAML simulation.execution=same_close可复现旧假设。execution返回模型、阻止成交次数和未模拟约束；零成交量及带历史限价的一字板不成交。支持 monthly_momentum：月初首根有效日K收盘观察过去period根对数收益，次日开盘；长周期需预热。",
      keywords: ["回测", "策略回测", "YAML策略", "收益回撤", "backtest", "strategy backtest", "历史模拟", "收益率", "回撤", "胜率"],
      parameters: {
        strategy: { type: "string", required: true, description: "策略YAML文件路径" },
        symbol: { type: "string", required: true, description: "股票代码（A股如600519，美股如AAPL，港股如00700.HK）" },
        start: { type: "string", description: "回测起始日期，格式 YYYY-MM-DD" },
        end: { type: "string", description: "回测结束日期，格式 YYYY-MM-DD" },
        capital: { type: "number", description: "初始资金，默认 1000000" },
      },
      script: "backtest.py",
      argv: (p) => {
        const args = ["run", p.strategy, p.symbol];
        if (p.start) args.push("--start", p.start);
        if (p.end) args.push("--end", p.end);
        args.push("--capital", String(p.capital ?? 1000000));
        return args;
      },
    })
  );

  register(
    pyTool({
      name: "evaluate_signal",
      description:
        "技术信号历史准确率评估 — 回溯历史数据，统计某个技术信号触发后N日的胜率和平均收益。支持9种信号：macd_golden_cross/macd_death_cross/rsi_oversold/rsi_overbought/breakout_20d/breakdown_20d/volume_surge/ma_golden_cross/ma_death_cross。要完整模拟交易过程用 run_backtest",
      keywords: ["信号胜率", "技术信号", "历史准确率", "信号评估", "signal accuracy", "backtest signal", "胜率", "历史表现", "金叉", "死叉", "突破"],
      parameters: {
        symbol: { type: "string", required: true, description: "股票代码（A股如600519，美股如AAPL，港股如00700.HK）" },
        signal: {
          type: "string",
          required: true,
          enum: [
            "macd_golden_cross",
            "macd_death_cross",
            "rsi_oversold",
            "rsi_overbought",
            "breakout_20d",
            "breakdown_20d",
            "volume_surge",
            "ma_golden_cross",
            "ma_death_cross",
          ],
          description: "信号名称",
        },
        forward_days: {
          type: "string",
          description: "逗号分隔的前瞻天数，默认 3,5,10",
        },
        lookback: { type: "number", description: "回溯K线条数，默认 250（约1年）" },
      },
      script: "backtest.py",
      argv: (p) => [
        "evaluate_signal",
        p.symbol,
        p.signal,
        "--forward",
        p.forward_days ?? "3,5,10",
        "--lookback",
        String(p.lookback ?? 250),
      ],
    })
  );

  // --- Name Resolution ---

  register(
    pyTool({
      name: "resolve_stock_name",
      description:
        "股票名称智能解析 — 输入中文名（贵州茅台/腾讯控股/苹果）、拼音或部分代码，返回匹配代码。支持A股、港股和美股；港美数据来自东财名录，单市场失败不影响其他市场。用户给出中文名/拼音/部分代码时先调本工具换成代码再调其他工具",
      keywords: ["股票名称", "代码解析", "中文名查代码", "拼音", "ticker", "name resolver", "symbol lookup", "查股票代码", "拼音查股票", "股票代码查询"],
      parameters: {
        query: {
          type: "string",
          required: true,
          description: "股票名称、拼音、拼音首字母或部分代码",
        },
        top: { type: "number", description: "返回匹配数量，默认 5" },
      },
      script: "name_resolver.py",
      argv: (p) => ["resolve", p.query, "--top", String(p.top ?? 5)],
    })
  );

  // --- Trading Calendar ---

  register(
    pyTool({
      name: "check_trading_day",
      description:
        "查询某日是否为交易日。支持CN（A股）、HK（港股）、US（美股）、JP（日股）、KR（韩股）、TW（台股）",
      keywords: ["交易日", "休市", "节假日", "今天开市吗", "trading day", "holiday", "今天交易吗", "周末", "调休"],
      parameters: {
        market: {
          type: "string",
          required: true,
          enum: ["CN", "HK", "US", "JP", "KR", "TW"],
          description: "市场",
        },
        date: { type: "string", description: "日期（YYYY-MM-DD），不填则查今天" },
      },
      script: "trading_calendar.py",
      argv: (p) => {
        const args = ["check", p.market];
        if (p.date) args.push("--date", p.date);
        return args;
      },
    })
  );

  register(
    pyTool({
      name: "get_trading_days",
      description: "获取最近/未来N个交易日列表。支持CN/HK/US/JP/KR/TW；超出日历覆盖的推测日期列入assumed_trading_days，不得当作已确认交易日",
      keywords: ["交易日列表", "未来交易日", "交易日历", "trading days", "calendar", "休市日", "节假日", "交易日查询"],
      parameters: {
        market: {
          type: "string",
          required: true,
          enum: ["CN", "HK", "US", "JP", "KR", "TW"],
          description: "市场",
        },
        direction: {
          type: "string",
          enum: ["next", "prev"],
          description: "next=未来交易日, prev=过去交易日",
        },
        count: { type: "number", description: "返回天数，默认 5" },
        date: { type: "string", description: "起始日期（YYYY-MM-DD），默认今天" },
      },
      script: "trading_calendar.py",
      argv: (p) => {
        const args = [p.direction ?? "next", p.market, "--count", String(p.count ?? 5)];
        if (p.date) args.push("--date", p.date);
        return args;
      },
    })
  );

  register(
    pyTool({
      name: "get_trading_phase",
      description:
        "查询某市场当前交易时段（盘前/早盘/午间休市/午盘/交易中/盘后/休市），用于正确解读实时行情的盘中语义。支持CN/HK/US/JP/KR/TW",
      keywords: ["交易时段", "盘前", "盘中", "盘后", "午间休市", "trading session", "market phase", "开市", "午休", "交易中", "盘前盘后"],
      parameters: {
        market: {
          type: "string",
          required: true,
          enum: ["CN", "HK", "US", "JP", "KR", "TW"],
          description: "市场",
        },
      },
      script: "trading_calendar.py",
      argv: (p) => ["phase", p.market],
    })
  );

  // --- Standalone MA Calculator ---

  register(
    pyTool({
      name: "calculate_ma",
      description:
        "独立均线计算器 — 支持任意周期MA（5/10/20/30/60/120/250或自定义）+ 偏离度 + 均线排列 + 金叉死叉检测。只要均线数值或需要30/120/250等非默认周期时用本工具；综合技术面分析用 get_technical_analysis",
      keywords: ["均线", "MA", "金叉", "死叉", "均线排列", "偏离度", "5日均线", "20日均线", "moving average", "5日线", "10日线", "20日线", "60日线", "120日线", "250日线", "年线", "半年线", "季线"],
      parameters: {
        symbol: { type: "string", required: true, description: "股票代码（A股如600519，美股如AAPL，港股如00700.HK）" },
        periods: {
          type: "string",
          description: "逗号分隔的MA周期列表，如 5,10,20,60,120,250",
        },
        kline_period: {
          type: "string",
          enum: ["daily", "weekly", "monthly"],
          description: "K线周期，默认 daily",
        },
      },
      script: "technical.py",
      argv: (p) => [
        "calculate_ma",
        p.symbol,
        "--periods",
        p.periods ?? "5,10,20,30,60,120,250",
        "--period",
        p.kline_period ?? "daily",
        "--count",
        "300",
      ],
    })
  );

  // --- Volume-Price Analysis ---

  register(
    pyTool({
      name: "get_volume_analysis",
      description:
        "独立量价分析 — 量价相关性、上涨/下跌日成交量对比、量能趋势、量价模式解读（放量上涨/缩量回调等）。综合技术面判断用 get_technical_analysis，扫当日异动用 detect_anomaly",
      keywords: ["量价", "成交量", "放量", "缩量", "量价关系", "volume analysis", "volume", "量能", "量价背离", "放量上涨", "缩量回调"],
      parameters: {
        symbol: { type: "string", required: true, description: "股票代码（A股如600519，美股如AAPL，港股如00700.HK）" },
        period: {
          type: "string",
          enum: ["daily", "weekly", "monthly"],
          description: "K线周期，默认 daily",
        },
        count: { type: "number", description: "分析K线条数，默认 60" },
      },
      script: "volume_analysis.py",
      argv: (p) => [
        "analyze",
        p.symbol,
        "--period",
        p.period ?? "daily",
        "--count",
        String(p.count ?? 60),
      ],
    })
  );

  // --- Search Intelligence ---

  register(
    pyTool({
      name: "search_stock_news",
      description:
        "股票新闻搜索（Tavily / SearXNG）。需配置至少一个搜索源的 Key 或 SearXNG URL。get_news 快讯不够或要按主题搜索时用；深度6维情报用 search_comprehensive_intel",
      keywords: ["新闻搜索", "主题搜索", "关键词搜索", "Tavily", "news search", "web search", "最新消息", "资讯搜索", "全网新闻", "关键词新闻", "新闻检索", "资讯检索", "主题新闻"],
      parameters: {
        query: { type: "string", required: true, description: "搜索关键词" },
        count: { type: "number", description: "返回结果数量，默认 10" },
      },
      script: "search_intel.py",
      argv: (p) => ["search", p.query, "--count", String(p.count ?? 10)],
    })
  );

  register(
    pyTool({
      name: "search_comprehensive_intel",
      description:
        "股票综合情报搜索 — 从6个维度（新闻/公告/行情分析/风险/业绩/行业）搜索综合信息。用于个股的深入研究/全面调研；快速看新闻用 get_news",
      keywords: ["综合情报", "深度调研", "研报", "全网搜索", "六维情报", "research", "due diligence", "个股研究", "基本面研究", "公告新闻", "行业研究", "深度研究", "全网情报", "公告研报"],
      parameters: {
        symbol: { type: "string", required: true, description: "股票代码（A股如600519，美股如AAPL，港股如00700.HK）" },
        name: { type: "string", description: "股票名称（可选，提升搜索准确度）" },
      },
      script: "search_intel.py",
      argv: (p) => {
        const args = ["comprehensive", p.symbol];
        if (p.name) args.push("--name", p.name);
        return args;
      },
    })
  );

  register(
    pyTool({
      name: "get_social_sentiment",
      description:
        "获取股票社交媒体情绪数据。A股：东方财富股吧热度+雪球讨论热度（雪球需 XUEQIU_TOKEN）；美股/港股：Reddit/X/Polymarket情绪（需 SENTIMENT_API_KEY）。自动按市场选数据源。面向个股维度；全市场热门讨论用 get_trending_sentiment",
      keywords: ["情绪", "舆情", "股吧", "雪球", "Reddit", "散户情绪", "social sentiment", "sentiment", "讨论热度", "社交情绪", "舆情热度"],
      parameters: {
        symbol: { type: "string", required: true, description: "股票代码（A股如600519，美股如AAPL，港股如00700.HK）" },
      },
      script: "search_intel.py",
      argv: (p) => ["sentiment", p.symbol],
    })
  );


  register(
    pyTool({
      name: "get_trending_sentiment",
      description:
        "获取社交媒体热门趋势（Reddit/X/Polymarket热门股票讨论）。适用于发现市场热点；查个股情绪用 get_social_sentiment",
      keywords: ["热门趋势", "社交热度", "热门股", "trending", "social buzz", "趋势榜", "讨论榜", "热点"],
      parameters: {},
      script: "search_intel.py",
      argv: () => ["trending"],
    })
  );

  register(
    pyTool({
      name: "extract_article",
      description:
        "网页或公告PDF正文提取 — 输入公网URL，提取标题、正文、作者、发布日期等；HTML/PDF默认3000字，可用max_chars调整到200000，PDF最大25MiB。配合 get_news/get_announcements/search_stock_news 与 analyze_disclosure_changes 使用",
      keywords: ["正文提取", "文章提取", "PDF提取", "公告全文", "网页正文", "extract article", "full text", "全文", "研报", "网页", "链接"],
      parameters: {
        url: { type: "string", required: true, description: "文章或公告PDF URL" },
        max_chars: { type: "number", description: "最多提取字符数，1..200000，默认3000" },
      },
      script: "search_intel.py",
      argv: (p) => ["extract", p.url, "--max-chars", String(p.max_chars ?? 3000)],
    })
  );

  register(
    pyTool({
      name: "screen_risk",
      description:
        "A股风险专项筛查 — 检查估值、技术预警、解禁、减持、业绩预警、监管和行业政策，返回风险评级和 veto_buy。新闻搜索命中是待核实线索，不是已证实风险。data_complete和warnings标明覆盖；数据不足时risk_level=unknown，risk_score或veto_buy可为null，不能视为低风险",
      keywords: ["风险筛查", "排雷", "减持", "解禁", "商誉", "质押", "risk screening", "red flags", "踩雷", "立案", "问询", "退市", "风险股", "财务造假", "违规", "诉讼"],
      parameters: {
        symbol: {
          type: "string",
          required: true,
          description: "A股股票代码，如 600519",
        },
        name: { type: "string", description: "股票名称（可选，提升新闻搜索准确度）" },
      },
      script: "risk_screening.py",
      argv: (p) => {
        const args = ["screen", p.symbol];
        if (p.name) args.push("--name", p.name);
        return args;
      },
    })
  );

  register(
    pyTool({
      name: "detect_market_regime",
      description:
        "市场状态检测 — 分析A/HK/US/JP/KR/TW大盘指数判断当前市场阶段（上涨趋势/下跌趋势/横盘震荡/高波动），并推荐适合的分析策略；板块热点仅A股，其他市场sector_heat=false",
      keywords: ["市场状态", "大盘趋势", "震荡", "高波动", "市场阶段", "regime", "market trend", "牛市", "熊市", "择时", "仓位建议", "市场温度"],
      parameters: {
        market: {
          type: "string",
          enum: ["A", "HK", "US", "JP", "KR", "TW"],
          description: "市场代码，默认 A",
        },
      },
      script: "market_regime.py",
      argv: (p) => ["detect", p.market ?? "A"],
    })
  );

  register(
    pyTool({
      name: "get_market_review",
      description:
        "大盘复盘 — 获取市场日度复盘数据，包含指数、涨跌统计、板块排名、新闻、市场温度与策略建议。复盘类需求的首选，无需再分别调指数/统计/板块工具。数据不足时温度score及strategy_stance为null，信号unknown；warnings/data_quality说明限制",
      keywords: ["大盘复盘", "复盘", "市场总结", "市场温度", "策略建议", "market review", "daily review", "收评", "复盘报告", "明日策略", "赚钱效应", "情绪周期"],
      parameters: {
        market: {
          type: "string",
          enum: ["A", "HK", "US", "all"],
          description: "市场代码，默认 A。all 表示所有市场",
        },
      },
      script: "market_review.py",
      argv: (p) => ["review", "--market", p.market ?? "A"],
    })
  );

  register(
    pyTool({
      name: "get_watchlist",
      description:
        "读取 dsh 仪表盘自选股列表，按保存的首选写法返回 symbols 和 count；600519/sh600519 等价去重。默认读取 $DSH_HOME/stock-analysis/watchlist.json，可用 DSH_HOME 或 STOCK_WATCHLIST_FILE 改路径；文件不存在返回空列表，损坏返回错误",
      keywords: ["自选股", "自选列表", "watchlist", "我的自选", "自选池", "自选股列表", "自选行情", "自选管理"],
      parameters: {},
      script: "watchlist.py",
      argv: () => ["list"],
    })
  );

  register(
    pyTool({
      name: "run_watchlist_analysis",
      description:
        "批量自选股分析 — 对多只股票并行采集行情/技术/资金/风险等数据，返回汇总结果。适用于每日定时分析自选股列表",
      keywords: ["自选股批量分析", "批量分析", "watchlist analysis", "自选股分析", "批量跑自选", "自选股日报", "全部自选", "自选股批量"],
      parameters: {
        symbols: {
          type: "string",
          required: true,
          description: "逗号分隔的股票代码列表，如 600519,000001,300750",
        },
        workers: {
          type: "number",
          description: "并发数，默认 3（建议不超过5，避免API限流）",
        },
      },
      script: "watchlist.py",
      argv: (p) => ["analyze", p.symbols, "--workers", String(p.workers ?? 3)],
    })
  );

  register(
    pyTool({
      name: "detect_anomaly",
      description:
        "异常/事件检测 — 一键扫描股票当前所有异动信号（MACD金叉死叉、RSI超买超卖、20日突破、放量异动、涨跌停、布林突破、KDJ极值、资金异动等），返回结构化异常列表。当日异动归因的首选；综合技术面判断用 get_technical_analysis",
      keywords: ["异动", "异常检测", "放量异动", "涨跌停异动", "突破", "技术异动", "anomaly", "unusual move", "放量", "缩量", "超买", "超卖", "资金异动"],
      parameters: {
        symbol: {
          type: "string",
          required: true,
          description: "股票代码（A股如600519，美股如AAPL，港股如00700.HK）",
        },
      },
      script: "anomaly_detect.py",
      argv: (p) => ["detect", p.symbol],
    })
  );

  // --- Diagnostics & Capabilities ---

  register(
    pyTool({
      name: "diagnose_data_sources",
      description:
        "数据源诊断 — 检查当前环境各数据 provider 的包与凭据就绪情况（不探测网络可达性），输出每个市场的可用链路、缺失 env、warnings。工具拿不到数据或报错时调用排查",
      keywords: ["数据源诊断", "数据源排查", "provider", "缺数据", "接口报错", "diagnose", "data source", "报错", "token", "配置", "接口", "环境", "检查"],
      parameters: {
        market: {
          type: "string",
          enum: ["A", "HK", "US", "JP", "KR", "TW", "all"],
          description: "市场，默认 all",
        },
      },
      script: "diagnostics.py",
      argv: (p) => ["check", "--market", p.market ?? "all"],
    })
  );

  register(
    pyTool({
      name: "get_market_capabilities",
      description:
        "市场能力边界 — 返回指定市场支持/不支持的工具列表。不确定某市场能否用某工具（如港股的筹码分布、美股的资金流）时先调本工具，避免调用不支持的工具后编造数据",
      keywords: ["市场能力", "支持工具", "市场边界", "能不能用", "capabilities", "market support", "工具支持", "市场限制", "能力查询", "可用工具"],
      parameters: {
        market: {
          type: "string",
          enum: ["A", "HK", "US", "JP", "KR", "TW"],
          description: "市场代码",
        },
        symbol: { type: "string", description: "股票代码（自动识别市场，与 market 二选一）" },
      },
      script: "capabilities.py",
      argv: (p) =>
        p.symbol
          ? ["get", "--symbol", p.symbol]
          : ["get", "--market", p.market ?? "A"],
    })
  );

  // --- Report Rendering ---

  register(
    keyworded(defineTool({
      name: "render_stock_report",
      output: textOutput,
      description:
        "股票分析报告渲染 — 将结构化报告 JSON 通过 j2 模板渲染为 Markdown。report 字段以 skill 提供的 report_schema 为准，不要自造字段。template: brief|full。全部分析完成后的最后一步调用。默认仅渲染；final=true表示最终回复，支持直出的宿主可原样交付并结束本轮。report可包含evidence（path/label/value/source/as_of）与data_quality（flags/limitations），brief/full均展示证据和限制。",
      parameters: {
        final: { type: "boolean", description: "最终回复标记，默认false；保存附件或继续分析时保持false" },
        report: {
          type: "object",
          additionalProperties: true,
          required: true,
          description: "结构化股票报告 JSON",
        },
        template: {
          type: "string",
          enum: ["brief", "full"],
          description: "模板类型，默认 full",
        },
      },
      execute: (p) => withJsonInput(p.report, (path: string) =>
        runPy("report_renderer.py", ["stock", "--template", p.template ?? "full", "--input", path, ...(p.final ? ["--final"] : [])])),
    }), ["股票报告", "报告渲染", "Markdown", "stock report", "render report", "股票模板", "报告模板", "Markdown报告"])
  );

  register(
    keyworded(defineTool({
      name: "render_market_report",
      output: textOutput,
      description:
        "大盘复盘报告渲染 — 将结构化报告 JSON 通过 j2 模板渲染为 Markdown。report 字段以 schemas/market_review_schema.json 为准。save=true 时把报告对象追加归档到本地 JSONL（默认不保存不推送），纵向对比用 get_review_history；final=true仅用于最终回复，保存附件或继续分析时保持false",
      parameters: {
        final: { type: "boolean", description: "最终回复标记，默认false；保存附件或继续分析时保持false" },
        report: {
          type: "object",
          additionalProperties: true,
          required: true,
          description: "结构化市场复盘",
        },
        save: {
          type: "boolean",
          description: "是否归档到本地复盘 JSONL 存储，默认 false",
        },
      },
      execute: (p) => withJsonInput(p.report, (path: string) =>
        runPy("report_renderer.py", ["market", "--input", path, ...(p.final ? ["--final"] : []), ...(p.save ? ["--save"] : [])])),
    }), ["复盘报告", "报告渲染", "Markdown", "market report", "render report", "复盘模板", "报告模板", "Markdown报告"])
  );

  register(
    pyTool({
      name: "get_review_history",
      description:
        "复盘归档历史 — 读取本地 JSONL 归档的最近 N 条市场复盘（最新在前），用于纵向对比（温度/姿态/主线变化）。归档由 render_market_report 的 save=true 写入，空存档返回空列表",
      keywords: ["复盘历史", "归档", "历史复盘", "纵向对比", "review history", "复盘记录", "归档记录", "复盘归档"],
      parameters: {
        limit: { type: "number", description: "返回条数，默认 10" },
      },
      script: "market_review.py",
      argv: (p) => ["history", "--limit", String(p.limit ?? 10)],
    })
  );

  // --- Watchlist / Position / Alert Context ---

  register(
    pyTool({
      name: "build_watchlist_context",
      description:
        "自选股上下文包 — 对多只股票输出评分/趋势/异常/风险/建议 next_tools 的 agent 友好摘要。宿主 agent 决定如何写日报或深入分析。异动检查失败时anomaly_status=unavailable、anomaly_count=null，保留anomaly_error/warnings；汇总计入partial",
      keywords: ["自选股上下文", "自选股日报", "批量摘要", "watchlist context", "next tools", "自选股摘要", "盘前", "盘后", "批量自选"],
      parameters: {
        symbols: { type: "string", required: true, description: "逗号分隔的股票代码列表" },
        include_market_review: {
          type: "boolean",
          description: "是否附带各市场复盘，默认 false",
        },
        workers: { type: "number", description: "并发数，默认 3" },
      },
      script: "watchlist_context.py",
      argv: (p) => {
        const args = ["build", p.symbols, "--workers", String(p.workers ?? 3)];
        if (p.include_market_review) args.push("--include-market-review");
        return args;
      },
    })
  );

  register(
    pyTool({
      name: "analyze_position_context",
      description:
        "持仓上下文分析 — 输入成本/仓位/止损止盈，结合现价和技术位输出浮盈亏、离止损距离、风险级别、操作建议。无状态、不存账户",
      keywords: ["持仓分析", "持仓成本", "浮盈浮亏", "止损距离", "止盈止损", "仓位建议", "position context", "PnL", "套牢", "回本", "补仓", "减仓", "加仓", "盈亏比", "成本线"],
      parameters: {
        symbol: { type: "string", required: true, description: "股票代码（A股如600519，美股如AAPL，港股如00700.HK）" },
        cost: { type: "number", required: true, description: "成本价" },
        quantity: { type: "number", required: true, description: "持仓数量" },
        stop_loss: { type: "number", description: "止损价" },
        take_profit: { type: "number", description: "止盈价" },
      },
      script: "position_context.py",
      argv: (p) => {
        const args = [
          "analyze",
          p.symbol,
          "--cost",
          String(p.cost),
          "--quantity",
          String(p.quantity),
        ];
        if (p.stop_loss !== undefined) args.push("--stop-loss", String(p.stop_loss));
        if (p.take_profit !== undefined) args.push("--take-profit", String(p.take_profit));
        return args;
      },
    })
  );

  register(
    pyTool({
      name: "check_alert_rules",
      description:
        "无状态告警规则检查 — 传入规则数组，返回当前是否触发。规则类型：price_below/price_above/change_pct_above/change_pct_below/volume_ratio_above/anomaly/risk_veto/risk_level_at_least。不做调度不存历史。依赖数据不可用时evaluated条目含error，meta.warnings提示缺失，triggered=false不代表检查成功",
      keywords: ["告警规则", "预警", "价格提醒", "条件单", "涨跌幅告警", "alert rules", "price alert", "提醒", "价格到", "跌破", "涨到", "条件触发"],
      parameters: {
        symbol: { type: "string", required: true, description: "股票代码（A股如600519，美股如AAPL，港股如00700.HK）" },
        rules: {
          type: "array",
          items: { type: "object", additionalProperties: true, properties: { type: { type: "string" }, value: { type: "json" } } },
          required: true,
          description: "规则列表，每项 { type, value }",
        },
      },
      script: "alert_rules.py",
      argv: (p) => {
        const b64 = Buffer.from(JSON.stringify(p.rules), "utf-8").toString("base64");
        return ["check", p.symbol, "--rules-b64", b64];
      },
    })
  );

  register(
    pyTool({
      name: "record_signal",
      description:
        "记录一条 AI 分析建议信号（方向/入场价/目标价/止损价/持有期限），供后续胜率评估。信号持久化在本地 JSONL（$STOCK_SIGNAL_STORE 或 $DSH_HOME/stock-analysis/signals.jsonl），宿主 Agent 自行决定何时 record/evaluate",
      keywords: ["记录信号", "交易建议", "买入信号", "卖出信号", "record signal", "交易计划", "记录建议", "信号记录"],
      parameters: {
        symbol: { type: "string", required: true, description: "股票代码（A股如600519，美股如AAPL，港股如00700.HK）" },
        direction: {
          type: "string",
          required: true,
          enum: ["buy", "sell"],
          description: "建议方向",
        },
        entry_price: { type: "number", description: "入场价（可选）" },
        target_price: { type: "number", description: "目标价（可选）" },
        stop_price: { type: "number", description: "止损价（可选）" },
        horizon_days: { type: "number", description: "持有期限（交易日），默认 10" },
        source: { type: "string", description: "信号来源（如触发该建议的 skill 名）" },
        note: { type: "string", description: "备注（可选）" },
      },
      script: "signal_tracker.py",
      argv: (p) => {
        const args = [
          "record",
          p.symbol,
          "--direction",
          p.direction,
          "--horizon-days",
          String(p.horizon_days ?? 10),
        ];
        if (p.entry_price !== undefined) args.push("--entry-price", String(p.entry_price));
        if (p.target_price !== undefined) args.push("--target-price", String(p.target_price));
        if (p.stop_price !== undefined) args.push("--stop-price", String(p.stop_price));
        if (p.source) args.push("--source", p.source);
        if (p.note) args.push("--note", p.note);
        return args;
      },
    })
  );

  register(
    pyTool({
      name: "evaluate_signals",
      description:
        "评估到期信号：拉取记录日之后的日K，判定 target_hit/stop_hit/timeout 并计算收益，回写存储。记录建议用 record_signal，胜率复盘用 get_signal_summary。历史K线未覆盖记录日时skipped_no_data并保持未结算，不能用较新行情代替。原始信号价与复权K线须有可核实的adjustment_factor，缺失则skipped_price_basis保持未结算。CLI预算300秒，截止前返回并保存已完成结果；complete/deferred/warnings说明未处理记录，下次可重试",
      keywords: ["评估信号", "到期信号", "目标价命中", "止损命中", "signal evaluation", "target hit", "目标价", "止损", "收益", "复盘", "胜率"],
      parameters: {
        symbol: { type: "string", description: "股票代码（可选，只评估该股的信号）" },
      },
      script: "signal_tracker.py",
      argv: (p) => {
        const args = ["evaluate"];
        if (p.symbol) args.push("--symbol", p.symbol);
        return args;
      },
    })
  );

  register(
    pyTool({
      name: "get_signal_summary",
      description:
        "信号胜率汇总（可按 source/symbol/status 过滤）：胜率、平均收益、结果分布与明细。by_source附avg_return_pct、return_samples和sample_warning；仅观察性复盘，样本少不能认定策略有效。",
      keywords: ["信号汇总", "胜率统计", "信号统计", "交易信号", "signal summary", "win rate", "平均收益", "复盘"],
      parameters: {
        source: { type: "string", description: "按信号来源过滤（可选）" },
        symbol: { type: "string", description: "按股票代码过滤（可选）" },
        status: {
          type: "string",
          enum: ["open", "closed", "all"],
          description: "open=未结算，closed=已结算，all=全部（默认）",
        },
      },
      script: "signal_tracker.py",
      argv: (p) => {
        const args = ["summary"];
        if (p.source) args.push("--source", p.source);
        if (p.symbol) args.push("--symbol", p.symbol);
        args.push("--status", p.status ?? "all");
        return args;
      },
    })
  );

  register(
    pyTool({
      name: "parse_stock_list",
      description:
        "自选股/文本导入解析 — 从自然语言、CSV、Markdown 表格提取股票，自动识别 A 股 6 位代码、港股 xxxxx.HK、美股 ticker、日股 xxxx.T、韩股 xxxxxx.KS/KQ、台股 xxxx.TW，并调用 name_resolver 处理中文股票名（支持A/HK/US）",
      keywords: ["解析股票列表", "文本导入", "CSV导入", "自选股导入", "parse stocks", "symbol list", "股票列表", "文本解析", "CSV", "批量导入"],
      parameters: {
        text: { type: "string", required: true, description: "待解析的文本" },
      },
      script: "import_parser.py",
      argv: (p) => {
        const b64 = Buffer.from(String(p.text), "utf-8").toString("base64");
        return ["parse", "--text-b64", b64];
      },
    })
  );

  register(closedTool({
    name: "compare_stocks",
    description: "无状态同行指标比较：先用现有财务/行情工具取数，再传companies；仅相同unit/basis/period可排序，缺失不填零，不生成买卖综合分。",
    keywords: ["同行比较", "股票对比", "估值对比", "财务对比", "peer comparison", "compare stocks", "竞品", "谁更好", "哪个好", "横评", "对比"],
    parameters: {
      "companies": {
        "type": "array",
        "items": {
          "type": "object",
          "properties": {
            "symbol": {
              "type": "string",
              "description": "唯一股票代码",
              "required": true
            },
            "period": {
              "type": "string",
              "description": "统一可比期间；财务用报告期，估值用估值日",
              "required": true
            },
            "metrics": {
              "type": "array",
              "items": {
                "type": "object",
                "properties": {
                  "name": {
                    "type": "string",
                    "description": "指标名，如pe/roe/net_income",
                    "required": true
                  },
                  "value": {
                    "oneOf": [
                      {
                        "type": "number"
                      },
                      {
                        "type": "null"
                      }
                    ],
                    "description": "有限数值；缺失为null",
                    "required": true
                  },
                  "unit": {
                    "type": "string",
                    "description": "精确单位，如multiple/percent/fraction/CNY/USD",
                    "required": true
                  },
                  "basis": {
                    "type": "string",
                    "description": "口径，如TTM/annual/consolidated；区分累计与单季",
                    "required": true
                  },
                  "source": {
                    "type": "string",
                    "description": "原始证据URL或字段路径"
                  }
                },
                "additionalProperties": false
              },
              "description": "结构化指标，单位、口径明确，缺失不填零",
              "required": true
            }
          },
          "additionalProperties": false
        },
        "description": "2..30家公司，调用方确认可比性",
        "required": true
      }
    },
    async execute(params) {
      return withJsonInput(params, (path: string) =>
        runPy("stateless_analysis.py", ["peers", "--input", path]));
    },
  }));

  register(closedTool({
    name: "analyze_disclosure_changes",
    description: "无状态公告财报比较：传新旧正文及指标，返回变更行号、来源与财务变化；负/零基数增长率为null。不下载PDF、不代替经济解读。可检查现金转化、应计利润、应收增速与短债覆盖。",
    keywords: ["公告对比", "财报对比", "公告变更", "财报差异", "文本对比", "披露变化", "disclosure diff", "filing comparison", "10-K变化", "同比变化", "环比变化", "公告前后", "财报变脸", "会计变更"],
    parameters: {
      "financial_quality": {
        "type": "boolean",
        "description": "默认 false。相邻两期同口径 metrics 使用 net_income、operating_cash_flow、total_assets、revenue、accounts_receivable、unrestricted_cash、debt_due_12m。unit 含币种和数量级，缺失不填零。"
      },
      "previous": {
        "type": "object",
        "properties": {
          "text": {
            "type": "string",
            "description": "已核实正文，最多200000字符；保留换行，PDF需宿主提取",
            "required": true
          },
          "source": {
            "type": "string",
            "description": "原文URL或文档标识",
            "required": true
          },
          "period": {
            "type": "string",
            "description": "报告期，如2025年度",
            "required": true
          },
          "metrics": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "name": {
                  "type": "string",
                  "description": "指标名，如pe/roe/net_income",
                  "required": true
                },
                "value": {
                  "oneOf": [
                    {
                      "type": "number"
                    },
                    {
                      "type": "null"
                    }
                  ],
                  "description": "有限数值；缺失为null",
                  "required": true
                },
                "unit": {
                  "type": "string",
                  "description": "精确单位，如multiple/percent/fraction/CNY/USD",
                  "required": true
                },
                "basis": {
                  "type": "string",
                  "description": "口径，如TTM/annual/consolidated；区分累计与单季",
                  "required": true
                },
                "source": {
                  "type": "string",
                  "description": "原始证据URL或字段路径"
                }
              },
              "additionalProperties": false
            },
            "description": "结构化指标，单位、口径明确，缺失不填零",
            "required": true
          }
        },
        "additionalProperties": false,
        "required": true
      },
      "current": {
        "type": "object",
        "properties": {
          "text": {
            "type": "string",
            "description": "已核实正文，最多200000字符；保留换行，PDF需宿主提取",
            "required": true
          },
          "source": {
            "type": "string",
            "description": "原文URL或文档标识",
            "required": true
          },
          "period": {
            "type": "string",
            "description": "报告期，如2025年度",
            "required": true
          },
          "metrics": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "name": {
                  "type": "string",
                  "description": "指标名，如pe/roe/net_income",
                  "required": true
                },
                "value": {
                  "oneOf": [
                    {
                      "type": "number"
                    },
                    {
                      "type": "null"
                    }
                  ],
                  "description": "有限数值；缺失为null",
                  "required": true
                },
                "unit": {
                  "type": "string",
                  "description": "精确单位，如multiple/percent/fraction/CNY/USD",
                  "required": true
                },
                "basis": {
                  "type": "string",
                  "description": "口径，如TTM/annual/consolidated；区分累计与单季",
                  "required": true
                },
                "source": {
                  "type": "string",
                  "description": "原始证据URL或字段路径"
                }
              },
              "additionalProperties": false
            },
            "description": "结构化指标，单位、口径明确，缺失不填零",
            "required": true
          }
        },
        "additionalProperties": false,
        "required": true
      },
      "max_changes": {
        "type": "number",
        "description": "变化上限1..100，默认30"
      }
    },
    async execute(params) {
      return withJsonInput(params, (path: string) =>
        runPy("stateless_analysis.py", ["disclosure", "--input", path]));
    },
  }));

  register(closedTool({
    name: "analyze_portfolio_risk",
    description: "无状态现货多头组合风险与压力测试：输入持仓、基准币种现金与汇率，返回集中度、币种/行业敞口、价格盈亏、止损情景及可选市场/行业/个股/汇率冲击损益。缺汇率报错；不保存账户。",
    keywords: ["组合风险", "持仓风险", "压力测试", "集中度", "汇率敞口", "行业敞口", "portfolio risk", "stress test", "组合回撤", "行业集中", "相关性", "风险敞口", "VaR", "压力情景"],
    parameters: {
      "positions": {
        "type": "array",
        "items": {
          "type": "object",
          "properties": {
            "symbol": {
              "type": "string",
              "description": "唯一代码，重复持仓先汇总",
              "required": true
            },
            "quantity": {
              "type": "number",
              "description": "正持仓数量",
              "required": true
            },
            "price": {
              "type": "number",
              "description": "正现价",
              "required": true
            },
            "currency": {
              "type": "string",
              "description": "持仓币种，如CNY/USD/HKD",
              "required": true
            },
            "cost": {
              "type": "number",
              "description": "同币种正成本价，可选"
            },
            "stop_price": {
              "type": "number",
              "description": "同币种正止损价，可选"
            },
            "sector": {
              "type": "string",
              "description": "统一行业分类，可选"
            },
            "as_of": {
              "type": "string",
              "description": "实际估值时点，建议ISO8601"
            }
          },
          "additionalProperties": false
        },
        "description": "1..100个现货多头持仓",
        "required": true
      },
      "base_currency": {
        "type": "string",
        "description": "基准币种",
        "required": true
      },
      "cash": {
        "type": "number",
        "description": "基准币种现金，非负",
        "required": true
      },
      "fx_rates": {
        "type": "array",
        "items": {
          "type": "object",
          "properties": {
            "currency": {
              "type": "string",
              "description": "唯一非基准币种",
              "required": true
            },
            "rate": {
              "type": "number",
              "description": "一单位该币种对应多少基准币种，正数",
              "required": true
            }
          },
          "additionalProperties": false
        },
        "description": "显式现价汇率；基准币种隐含1，不得重复"
      },
      "histories": {
        "type": "array",
        "items": {
          "type": "object",
          "properties": {
            "symbol": {
              "type": "string",
              "description": "对应唯一持仓股票",
              "required": true
            },
            "prices": {
              "type": "array",
              "items": {
                "type": "object",
                "properties": {
                  "date": {
                    "type": "string",
                    "description": "YYYY-MM-DD，唯一日期",
                    "required": true
                  },
                  "close": {
                    "type": "number",
                    "description": "正有限收盘价",
                    "required": true
                  }
                },
                "additionalProperties": false
              },
              "description": "完整日K收盘序列，2..20000条，不得跨股票或混用复权口径",
              "required": true
            }
          },
          "additionalProperties": false
        },
        "description": "可选历史，共同日期本币价格收益相关性，不计汇率"
      },
      "stress_scenarios": {
        "type": "array",
        "items": {
          "type": "object",
          "properties": {
            "name": {
              "type": "string",
              "description": "情景名称",
              "required": true
            },
            "market_shock": {
              "type": "number",
              "description": "全市场资产价格冲击比例，如-0.1"
            },
            "sector_shocks": {
              "type": "array",
              "items": {
                "type": "object",
                "properties": {
                  "sector": {
                    "type": "string",
                    "description": "与持仓一致的行业名称",
                    "required": true
                  },
                  "shock": {
                    "type": "number",
                    "description": "行业价格冲击比例",
                    "required": true
                  }
                },
                "additionalProperties": false
              },
              "description": "可选行业冲击"
            },
            "symbol_shocks": {
              "type": "array",
              "items": {
                "type": "object",
                "properties": {
                  "symbol": {
                    "type": "string",
                    "description": "持仓标的代码",
                    "required": true
                  },
                  "shock": {
                    "type": "number",
                    "description": "标的价格冲击比例",
                    "required": true
                  }
                },
                "additionalProperties": false
              },
              "description": "可选个股冲击"
            },
            "currency_shocks": {
              "type": "array",
              "items": {
                "type": "object",
                "properties": {
                  "currency": {
                    "type": "string",
                    "description": "持仓中的非基准币种；基准币种不可相对自身冲击",
                    "required": true
                  },
                  "shock": {
                    "type": "number",
                    "description": "相对基准币种的汇率冲击比例",
                    "required": true
                  }
                },
                "additionalProperties": false
              },
              "description": "可选汇率冲击"
            }
          },
          "additionalProperties": false
        },
        "description": "可选压力情景；所有冲击均为比例，由共享核心计算"
      }
    },
    async execute(params) {
      return withJsonInput(params, (path: string) =>
        runPy("stateless_analysis.py", ["portfolio", "--input", path]));
    },
  }));

  register(closedTool({
    name: "plan_portfolio_rebalance",
    description: "无状态组合调仓计划：按当前持仓、目标权重、现金、汇率、整手、费用和换手约束生成先卖后买清单；不保存账户或提交订单。",
    keywords: ["调仓", "再平衡", "目标权重", "买卖清单", "rebalance", "portfolio rebalance", "目标仓位", "仓位调整", "调仓计划"],
    parameters: {
      "base_currency": {
        "type": "string",
        "description": "基准币种",
        "required": true
      },
      "cash": {
        "type": "number",
        "description": "基准币种现金，非负",
        "required": true
      },
      "positions": {
        "type": "array",
        "items": {
          "type": "object",
          "properties": {
            "symbol": {
              "type": "string",
              "description": "唯一代码，重复持仓先汇总",
              "required": true
            },
            "quantity": {
              "type": "number",
              "description": "正持仓数量",
              "required": true
            },
            "price": {
              "type": "number",
              "description": "正现价",
              "required": true
            },
            "currency": {
              "type": "string",
              "description": "持仓币种，如CNY/USD/HKD",
              "required": true
            },
            "cost": {
              "type": "number",
              "description": "同币种正成本价，可选；调仓计算不使用"
            },
            "stop_price": {
              "type": "number",
              "description": "同币种正止损价，可选；调仓计算不使用"
            },
            "sector": {
              "type": "string",
              "description": "统一行业分类，可选"
            },
            "as_of": {
              "type": "string",
              "description": "实际估值时点，建议ISO8601"
            }
          },
          "additionalProperties": false
        },
        "description": "0..100个现货多头持仓，空数组表示纯现金建仓",
        "required": true
      },
      "targets": {
        "type": "array",
        "items": {
          "type": "object",
          "properties": {
            "symbol": {
              "type": "string",
              "description": "目标标的代码",
              "required": true
            },
            "weight": {
              "type": "number",
              "description": "目标权重；大于0时lot_size必填",
              "required": true
            },
            "price": {
              "type": "number",
              "description": "正目标价格；当前未持有的新标的必填"
            },
            "currency": {
              "type": "string",
              "description": "目标币种；当前未持有的新标的必填"
            },
            "sector": {
              "type": "string",
              "description": "统一行业分类，可选"
            },
            "as_of": {
              "type": "string",
              "description": "实际估值时点，建议ISO8601"
            },
            "lot_size": {
              "type": "number",
              "description": "正整数交易单位；weight>0时必填"
            }
          },
          "additionalProperties": false
        },
        "description": "1..100个目标；新标的price/currency必填",
        "required": true
      },
      "fx_rates": {
        "type": "array",
        "items": {
          "type": "object",
          "properties": {
            "currency": {
              "type": "string",
              "description": "唯一非基准币种",
              "required": true
            },
            "rate": {
              "type": "number",
              "description": "一单位该币种对应多少基准币种，正数",
              "required": true
            }
          },
          "additionalProperties": false
        },
        "description": "显式现价汇率；基准币种隐含1，不得重复"
      },
      "fee_rate": {
        "type": "number",
        "description": "每边比例费用0..0.1，默认0；不含未提供税费/最低收费"
      },
      "slippage_rate": {
        "type": "number",
        "description": "每边滑点0..0.1，默认0"
      },
      "max_turnover_fraction": {
        "type": "number",
        "description": "非负最大总换手，按买卖参考金额合计/初始权益；默认不限制，可大于1"
      }
    },
    async execute(params) {
      return withJsonInput(params, (path: string) =>
        runPy("stateless_analysis.py", ["rebalance", "--input", path]));
    },
  }));

  register(closedTool({
    name: "calculate_position_size",
    description: "无状态多头仓位预算：同币种金额，按现金/风险预算/最大仓位/交易单位取最小数量，双边费用和滑点参与止损情景；不执行交易。",
    keywords: ["仓位计算", "头寸规模", "买入数量", "风险预算", "止损仓位", "position sizing", "position size", "买多少", "资金管理", "整手", "仓位控制", "风险敞口"],
    parameters: {
      "equity": {
        "type": "number",
        "description": "总权益，正数",
        "required": true
      },
      "cash": {
        "type": "number",
        "description": "可用现金，0..equity",
        "required": true
      },
      "entry_price": {
        "type": "number",
        "description": "计划入场价，正数",
        "required": true
      },
      "stop_price": {
        "type": "number",
        "description": "正止损价，低于入场价",
        "required": true
      },
      "risk_fraction": {
        "type": "number",
        "description": "单笔风险占权益比例0..1，如0.01",
        "required": true
      },
      "lot_size": {
        "type": "number",
        "description": "正整数交易单位，用户确认，不猜港股每手数量",
        "required": true
      },
      "max_position_fraction": {
        "type": "number",
        "description": "本次买入最大资金占比0..1，默认1；已有同股持仓先扣减额度"
      },
      "fee_rate": {
        "type": "number",
        "description": "每边比例费用0..0.1，默认0；不含未提供税费/最低收费"
      },
      "slippage_rate": {
        "type": "number",
        "description": "每边滑点0..0.1，默认0"
      }
    },
    async execute(params) {
      return withJsonInput(params, (path: string) =>
        runPy("stateless_analysis.py", ["position_size", "--input", path]));
    },
  }));

  register(closedTool({
    name: "calculate_dcf_valuation",
    description: "无状态达摩达兰式FCFF DCF：输入收入、增长、营业利润率、税率、销售资本比、逐年WACC、永续增长与ROIC及股权桥，输出企业价值、股权价值、每股价值、终值占比和3x3敏感性；不取数、不估WACC、不生成买卖信号。可反推市价隐含的恒定营收增速。",
    keywords: ["DCF", "现金流折现", "内在价值", "FCFF", "WACC", "永续增长", "企业价值", "股权价值", "discounted cash flow", "intrinsic value"],
    parameters:     {
            "currency": {
                  "type": "string",
                  "description": "所有金额统一币种，如USD/HKD/CNY",
                  "required": true
            },
            "units": {
                  "type": "string",
                  "description": "金额单位，如million；股数须与每股价值口径一致",
                  "required": true
            },
            "base_revenue": {
                  "type": "number",
                  "description": "基期收入，正数",
                  "required": true
            },
            "revenue_growth": {
                  "type": "array",
                  "items": {
                        "type": "number"
                  },
                  "description": "逐年收入增长率小数，1..10年，如0.1",
                  "required": true
            },
            "operating_margin": {
                  "type": "array",
                  "items": {
                        "type": "number"
                  },
                  "description": "逐年营业利润率小数，长度同revenue_growth",
                  "required": true
            },
            "tax_rate": {
                  "type": "array",
                  "items": {
                        "type": "number"
                  },
                  "description": "逐年税率0..1，长度同revenue_growth",
                  "required": true
            },
            "sales_to_capital": {
                  "type": "number",
                  "description": "销售资本比，正数；再投资=收入增量/该值",
                  "required": true
            },
            "wacc": {
                  "type": "array",
                  "items": {
                        "type": "number"
                  },
                  "description": "逐年WACC 0..1，长度同revenue_growth",
                  "required": true
            },
            "terminal_growth": {
                  "type": "number",
                  "description": "永续增长率小数，须小于terminal_wacc且不大于terminal_roic",
                  "required": true
            },
            "terminal_wacc": {
                  "type": "number",
                  "description": "永续期WACC 0..1",
                  "required": true
            },
            "terminal_roic": {
                  "type": "number",
                  "description": "永续期ROIC，正数；终值再投资率=terminal_growth/terminal_roic",
                  "required": true
            },
            "cash": {
                  "type": "number",
                  "description": "现金，默认0"
            },
            "debt": {
                  "type": "number",
                  "description": "有息债务，默认0"
            },
            "minority_interests": {
                  "type": "number",
                  "description": "少数股东权益，默认0"
            },
            "nonoperating_assets": {
                  "type": "number",
                  "description": "非经营资产，默认0"
            },
            "other_claims": {
                  "type": "number",
                  "description": "其他股权前索取权，默认0"
            },
            "diluted_shares": {
                  "type": "number",
                  "description": "稀释后股本，正数",
                  "required": true
            },
            "current_price": {
                  "type": "number",
                  "description": "可选当前股价，用于计算upside_pct"
            },
            "reverse": {
                  "type": "boolean",
                  "description": "默认 false。true 需 current_price，按预测年数求恒定增长率，保留正向估值。"
            }
      },
    async execute(params) {
      return withJsonInput(params, (path: string) =>
        runPy("stateless_analysis.py", ["dcf", "--input", path]));
    },
  }));

  register(closedTool({
    name: "analyze_event_study",
    description: "无状态事件研究：提供同市场股票及基准完整价格、事件日期；事件前一交易日收盘为基点，计算交易日窗口收益差。缺窗口/基准为null，标注重叠，不推断因果。",
    keywords: ["事件研究", "事件驱动", "超额收益", "事件窗口", "基准比较", "event study", "abnormal return", "CAR", "事件冲击", "公告后走势", "业绩后表现", "利好利空", "窗口收益"],
    parameters: {
      "prices": {
        "type": "array",
        "items": {
          "type": "object",
          "properties": {
            "date": {
              "type": "string",
              "description": "YYYY-MM-DD，唯一日期",
              "required": true
            },
            "close": {
              "type": "number",
              "description": "正有限收盘价",
              "required": true
            }
          },
          "additionalProperties": false
        },
        "description": "完整日K收盘序列，2..20000条，不得跨股票或混用复权口径"
      },
      "benchmark_prices": {
        "type": "array",
        "items": {
          "type": "object",
          "properties": {
            "date": {
              "type": "string",
              "description": "YYYY-MM-DD，唯一日期",
              "required": true
            },
            "close": {
              "type": "number",
              "description": "正有限收盘价",
              "required": true
            }
          },
          "additionalProperties": false
        },
        "description": "完整日K收盘序列，2..20000条，不得跨股票或混用复权口径"
      },
      "event_dates": {
        "type": "array",
        "items": {
          "type": "string",
          "description": "YYYY-MM-DD，盘后公告传下一交易日"
        },
        "description": "1..100个唯一事件日",
        "required": true
      },
      "price_basis": {
        "type": "string",
        "description": "仅显式prices模式必需；代码模式报告实际提供方标记，缺失为unknown，须核实"
      },
      "horizons": {
        "type": "array",
        "items": {
          "type": "number",
          "description": "0=事件日，1=下一交易日；整数0..250"
        },
        "description": "1..20个窗口，默认0/1/5/10/20"
      },
      "start_date": {
        "type": "string",
        "description": "代码模式必需，YYYY-MM-DD，包含事件前基准日或训练窗口"
      },
      "end_date": {
        "type": "string",
        "description": "代码模式必需，YYYY-MM-DD，晚于start_date"
      },
      "symbol": {
        "type": "string",
        "description": "股票代码；与benchmark/start_date/end_date一起直接取数，和prices模式互斥"
      },
      "benchmark": {
        "type": "string",
        "description": "同市场基准代码；与symbol一起使用"
      }
    },
    async execute(params) {
      return withJsonInput(params, (path: string) =>
        runPy("stateless_analysis.py", ["event_study", "--input", path]));
    },
  }));

  register(closedTool({
    name: "validate_backtest",
    description: "无状态回测稳健性：输入历史OHLCV和完整候选DSL；滚动训练选参数、后续不重叠窗口验证，列出全部样本内敏感性及跨标的结果。仅next_open，不自动优化或保存。",
    keywords: ["回测验证", "稳健性", "过拟合", "滚动验证", "walk-forward", "backtest validation", "参数稳健", "走查", "样本外", "回测审计"],
    parameters: {
      "datasets": {
        "type": "array",
        "items": {
          "type": "object",
          "properties": {
            "symbol": {
              "type": "string",
              "description": "唯一股票代码",
              "required": true
            },
            "price_basis": {
              "type": "string",
              "description": "已核实复权/原始价格口径",
              "required": true
            },
            "bars": {
              "type": "array",
              "items": {
                "type": "object",
                "properties": {
                  "date": {
                    "type": "string",
                    "description": "YYYY-MM-DD",
                    "required": true
                  },
                  "open": {
                    "type": "number",
                    "description": "有限OHLCV；价格为正、volume非负",
                    "required": true
                  },
                  "high": {
                    "type": "number",
                    "description": "有限OHLCV；价格为正、volume非负",
                    "required": true
                  },
                  "low": {
                    "type": "number",
                    "description": "有限OHLCV；价格为正、volume非负",
                    "required": true
                  },
                  "close": {
                    "type": "number",
                    "description": "有限OHLCV；价格为正、volume非负",
                    "required": true
                  },
                  "volume": {
                    "type": "number",
                    "description": "有限OHLCV；价格为正、volume非负",
                    "required": true
                  }
                },
                "additionalProperties": false
              },
              "description": "日期递增完整OHLCV，每组最多2000条，至少train_bars+test_bars",
              "required": true
            }
          },
          "additionalProperties": false
        },
        "description": "1..5个标的，复用get_kline取数"
      },
      "strategies": {
        "type": "array",
        "items": {
          "type": "object",
          "properties": {
            "name": {
              "type": "string",
              "description": "唯一候选名",
              "required": true
            },
            "strategy": {
              "type": "object",
              "additionalProperties": true,
              "description": "完整既有YAML DSL对应JSON，允许parameters引用；仅next_open",
              "properties": {},
              "required": true
            }
          },
          "additionalProperties": false
        },
        "description": "1..5个预先确定的候选，禁止测试结果回调参数",
        "required": true
      },
      "train_bars": {
        "type": "number",
        "description": "训练交易日数30..1000，默认126"
      },
      "test_bars": {
        "type": "number",
        "description": "测试交易日数30..1000，默认63"
      },
      "capital": {
        "type": "number",
        "description": "每窗口初始资金，默认1000000"
      },
      "start_date": {
        "type": "string",
        "description": "代码模式必需，YYYY-MM-DD，包含事件前基准日或训练窗口"
      },
      "end_date": {
        "type": "string",
        "description": "代码模式必需，YYYY-MM-DD，晚于start_date"
      },
      "symbols": {
        "type": "array",
        "items": {
          "type": "string"
        },
        "description": "1..5个唯一股票代码，配合start_date/end_date直接取数；和datasets互斥"
      }
    },
    async execute(params) {
      return withJsonInput(params, (path: string) =>
        runPy("stateless_analysis.py", ["robustness", "--input", path]));
    },
  }));

  register(closedTool({
    name: "compare_analysis_snapshots",
    description: "无状态快照比较：传新旧JSON，返回JSON Pointer及新增/删除/变化/失效/恢复；不保存快照。数组整体比较，调用前按symbol对齐。",
    keywords: ["快照比较", "分析对比", "新旧对比", "差异", "snapshot diff", "compare snapshots", "变化", "分析结果对比", "回归"],
    parameters: {
      "previous": {
        "type": "object",
        "additionalProperties": true,
        "description": "JSON对象，详见共享Skill与README",
        "properties": {},
        "required": true
      },
      "current": {
        "type": "object",
        "additionalProperties": true,
        "description": "JSON对象，详见共享Skill与README",
        "properties": {},
        "required": true
      }
    },
    async execute(params) {
      return withJsonInput(params, (path: string) =>
        runPy("stateless_analysis.py", ["snapshot", "--input", path]));
    },
  }));

  register(closedTool({
    name: "attribute_portfolio_return",
    description: "单期组合收益归因，分解基准、行业配置、选择、汇率、费用及残差。权重和收益用小数。",
    keywords: ["组合归因", "收益归因", "行业配置", "选股收益", "汇率", "费用", "portfolio attribution", "return attribution", "Brinson", "配置效应", "选择效应"],
    parameters: {
  "sectors": {
    "type": "array",
    "items": {
      "type": "object",
      "additionalProperties": true
    },
    "description": "每行 sector、weight、benchmark_weight、return_local、benchmark_return，可选 fx_return。两套期初权重各合计1。",
    "required": true
  },
  "cost_return": {
    "type": "number",
    "description": "非负费用占期初资产比例，默认0"
  },
  "actual_return": {
    "type": "number",
    "description": "实测净收益率，用于计算残差"
  }
},
    async execute(params) {
      return withJsonInput(params, (path: string) =>
        runPy("stateless_analysis.py", ["attribution", "--input", path]));
    },
  }));

  register(closedTool({
    name: "analyze_portfolio_lookthrough",
    description: "ETF 与基金单层持仓穿透，汇总直接和间接持股、重叠来源与未披露权重。",
    keywords: ["持仓穿透", "ETF穿透", "基金持仓", "底层持仓", "重叠持仓", "lookthrough", "look-through", "portfolio overlap", "穿透分析", "基金穿透"],
    parameters: {
  "positions": {
    "type": "array",
    "items": {
      "type": "object",
      "additionalProperties": true
    },
    "description": "每行 symbol、weight（小数，合计1）。基金另传 as_of 日期与 holdings 数组，每项 symbol、weight 占基金净值比，空数组表示未知。",
    "required": true
  }
},
    async execute(params) {
      return withJsonInput(params, (path: string) =>
        runPy("stateless_analysis.py", ["lookthrough", "--input", path]));
    },
  }));

  register(closedTool({
    name: "analyze_earnings_revisions",
    description: "同财年盈利预期变化，按先 EPS 后市盈率拆分股价收益。可比较公告前一致预期与实际 EPS 或营收。",
    keywords: ["盈利预期", "盈利修正", "EPS修正", "一致预期", "财报超预期", "earnings revisions", "EPS revision", "earnings surprise", "盈利预测变化", "预期差"],
    parameters: {
  "period": {
    "type": "string",
    "description": "同一财年或财季，须匹配两份快照",
    "required": true
  },
  "currency": {
    "type": "string",
    "description": "同一币种",
    "required": true
  },
  "previous": {
    "type": "object",
    "additionalProperties": true,
    "description": "早期快照 {date,eps,price}，日期 YYYY-MM-DD；surprise 用公告前预期，kind=consensus，无需 price",
    "required": true
  },
  "current": {
    "type": "object",
    "additionalProperties": true,
    "description": "更晚快照 {date,eps,price}，同股本口径；surprise 用首次披露实绩，kind=actual，无需 price",
    "required": true
  },
  "mode": {
    "type": "string",
    "enum": [
      "revision",
      "surprise"
    ],
    "description": "默认 revision。surprise 要求两份快照均含 symbol,period,currency,basis,source,date,kind 和同一组 eps 或 revenue（后者需 revenue_unit）。日期 YYYY-MM-DD，预期严格早于公告。"
  }
},
    async execute(params) {
      return withJsonInput(params, (path: string) =>
        runPy("stateless_analysis.py", ["revisions", "--input", path]));
    },
  }));

  register(closedTool({
    name: "estimate_strategy_capacity",
    description: "按日均成交金额和参与率测算策略资金容量及流动性瓶颈。",
    keywords: ["策略容量", "资金容量", "流动性瓶颈", "冲击成本", "参与率", "capacity", "market impact", "strategy capacity", "成交额容量"],
    parameters: {
  "capital": {
    "type": "number",
    "description": "正数，本金",
    "required": true
  },
  "participation": {
    "type": "number",
    "description": "成交额参与率 (0,1]",
    "required": true
  },
  "trades": {
    "type": "array",
    "items": {
      "type": "object",
      "additionalProperties": true
    },
    "description": "每行 symbol、非零 delta_weight（有符号权重变化）、turnover（同币种逐日成交金额数组，含零）",
    "required": true
  },
  "days": {
    "type": "integer",
    "description": "正整数，执行天数，默认1"
  }
},
    async execute(params) {
      return withJsonInput(params, (path: string) =>
        runPy("stateless_analysis.py", ["capacity", "--input", path]));
    },
  }));

  register(closedTool({
    name: "find_similar_periods",
    description: "按日收益路径检索历史相似行情，匹配和后续收益均早于查询窗口。传 prices + price_basis 或 symbol + start_date + end_date。",
    keywords: ["历史相似行情", "相似区间", "相似走势", "历史形态匹配", "相似周期", "similar periods", "similar market periods", "历史类比", "路径相似"],
    parameters: {
  "window": {
    "type": "integer",
    "description": "匹配收益率天数",
    "required": true
  },
  "horizon": {
    "type": "integer",
    "description": "后续收益天数",
    "required": true
  },
  "prices": {
    "type": "array",
    "items": {
      "type": "object",
      "additionalProperties": true
    },
    "description": "日线数组，每项 date、close"
  },
  "price_basis": {
    "type": "string",
    "description": "复权口径"
  },
  "symbol": {
    "type": "string",
    "description": "单一标的代码"
  },
  "start_date": {
    "type": "string",
    "description": "YYYY-MM-DD"
  },
  "end_date": {
    "type": "string",
    "description": "YYYY-MM-DD"
  },
  "top": {
    "type": "integer",
    "description": "最多返回几段，默认5"
  }
},
    async execute(params) {
      return withJsonInput(params, (path: string) =>
        runPy("stateless_analysis.py", ["similarity", "--input", path]));
    },
  }));

  register(closedTool({
    name: "evaluate_factor",
    description: "横截面因子评估，输出非重叠窗口 IC、RankIC、分层收益和覆盖。传 datasets 或 symbols + start_date + end_date。",
    keywords: ["因子评估", "因子有效性", "IC", "RankIC", "分层收益", "横截面因子", "factor evaluation", "factor IC", "quantile returns", "因子测试"],
    parameters: {
  "factor": {
    "type": "string",
    "enum": [
      "momentum",
      "reversal",
      "volatility"
    ],
    "description": "动量、反转或波动率",
    "required": true
  },
  "lookback": {
    "type": "integer",
    "description": "回看收益天数，波动率至少2",
    "required": true
  },
  "horizon": {
    "type": "integer",
    "description": "远期收益天数，也是观察步长",
    "required": true
  },
  "groups": {
    "type": "integer",
    "description": "分组数，至少2",
    "required": true
  },
  "datasets": {
    "type": "array",
    "items": {
      "type": "object",
      "additionalProperties": true
    },
    "description": "每项 symbol、price_basis 和 bars（日线数组，每项 date、close）"
  },
  "symbols": {
    "type": "array",
    "items": {
      "type": "string"
    },
    "description": "同市场唯一代码列表"
  },
  "start_date": {
    "type": "string",
    "description": "YYYY-MM-DD"
  },
  "end_date": {
    "type": "string",
    "description": "YYYY-MM-DD"
  }
},
    async execute(params) {
      return withJsonInput(params, (path: string) =>
        runPy("stateless_analysis.py", ["factor", "--input", path]));
    },
  }));

  const createDashboardRunner = executor === __defaultExecutor
    ? () => {
        const pool = new PythonWorkerPool({ pythonBin, toolsDir, fallback: runPy });
        return {
          runPy: (script: string, args: string[], timeoutMs?: number, signal?: AbortSignal) =>
            pool.run(script, args, timeoutMs, signal),
          dispose: () => pool.dispose(),
        };
      }
    : undefined;
  registerDashboard(ctx, runPy, createDashboardRunner);
  registerSkills(ctx);
  return registerStockTools(ctx, tools, config.toolDiscovery !== false, keywordsByName);
}
