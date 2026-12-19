import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Context } from "@deepseek-ai/cordis";
import { configFile, watchlistFile as defaultWatchlistFile } from "./paths.js";

export const DASHBOARD_BASE = "/stock-analysis";
export type RunPy = (script: string, args: string[], timeoutMs?: number, signal?: AbortSignal) => Promise<string>;

export const REGIONS = ["cn", "hk", "us", "jp", "kr", "tw"] as const;
export type Region = (typeof REGIONS)[number];
const STATIC_FILES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/style.css", ["style.css", "text/css; charset=utf-8"]],
] as const);
const MAX_WATCHLIST = 30;
const MAX_PYTHON = 4;
const TICK_MS = 10_000;
const SECOND = 1000;
const MINUTE = 60 * SECOND;

// Fixed index lists: the browser can only name a region, never a symbol or command.
const CN_INDEX_SYMBOLS = ["sh000001", "sz399001", "sz399006"];
export const INDEX_SYMBOLS: Record<Region, string[]> = {
  cn: CN_INDEX_SYMBOLS,
  hk: ["^HSI", "^HSTECH"],
  us: ["^IXIC", "^GSPC", "^DJI"],
  jp: ["^N225"],
  kr: ["^KS11"],
  tw: ["^TWII"],
};
const RIBBON: Array<[Region, string]> = [
  ["cn", "sh000001"], ["cn", "sz399001"], ["cn", "sz399006"],
  ["hk", "^HSI"], ["hk", "^HSTECH"],
  ["us", "^IXIC"], ["us", "^GSPC"], ["us", "^DJI"],
  ["jp", "^N225"], ["kr", "^KS11"], ["tw", "^TWII"],
];
const TRADING_PHASES = new Set(["morning", "afternoon", "intraday"]);
const UPDATE_CHECK_MS = 60 * MINUTE;
const UPDATE_RETRY_MS = 30 * SECOND;
const NPM_REGISTRY = "https://registry.npmjs.org";
const RELEASE_VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

export interface PluginVersion {
  name: string;
  version: string;
  latest?: (knownUpdate: string | null) => Promise<string | null>;
}

export function isNewerVersion(candidate: string, current: string): boolean {
  const parse = (value: string) => RELEASE_VERSION.exec(value)?.slice(1).map(Number);
  const next = parse(candidate);
  const now = parse(current);
  if (!next || !now) return false;
  const index = next.findIndex((part, i) => part !== now[i]);
  return index >= 0 && next[index] > now[index];
}

class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly payload?: Record<string, unknown>) {
    super(message);
  }
}


const CONFIG_TEMPLATE = `# ============================================================================
# 股票分析插件配置（Stock Analysis Plugin Configuration）
# 适用宿主：DeepSeek Harness（DSH，全称 DeepSeek Harness）
# 配置文件：$DSH_HOME/stock-analysis.env
# 默认路径：~/.dsh/stock-analysis.env
#
# 说明：
#   - 仪表盘「设置」保存后，下一次工具调用生效，通常不需要重启 DSH。
#   - 本文件只保存本机配置和密钥；不要提交到 Git，也不要发给别人。
#   - 推荐权限：chmod 600（仅当前用户可读写）。设置页保存时会自动设为 600。
#
# 格式（Format）：
#   - 每行一个 KEY=VALUE；KEY 只能包含字母、数字和下划线，且不能以数字开头。
#   - 以 # 开头的整行是注释；空行忽略。
#   - 不要在 KEY=VALUE 同一行写行尾注释；注释请单独占一行。
#   - 可以写 export KEY=VALUE；export 前缀会被忽略。
#   - VALUE 可以用一对单引号或双引号包裹；引号会被去掉。
#   - 不支持 shell 变量展开、命令替换或多行值。
#   - 同名 KEY 重复出现时，最后一个生效（会有警告）。
#   - VALUE 为空的 KEY 会保存，但不会生效（会有警告）。
#   - 未知 KEY 仍会保存，但会提示，因为可能是拼写错误。
#   - 真实环境变量（shell、launchd、CI）优先于本文件；本文件不会覆盖它们。
#   - 进程级环境变量 DSH_HOME、STOCK_ANALYSIS_ENV_FILE 不是本文件配置项；
#     它们决定本文件所在位置。
# ============================================================================


# ============================================================================
# 1. SEC EDGAR 身份声明（需要访问美股 SEC 数据时必填）
# ============================================================================
# KEY：SEC_USER_AGENT
# 含义：SEC EDGAR 要求的 User-Agent 身份声明，用于 13F、Form 4、8-K、10-K
#       等美股公告和机构持仓查询。
# 格式：产品名或公司名 + 一个空格 + 可联系邮箱。
# 示例：StockAnalysisPlugin your@email.com
# 用法：填真实可联系的身份；SEC 不接受空值，也不接受只有产品名没有邮箱的值。
# 默认：留空则美股 SEC 公告/持仓相关工具返回不可用。
# 缩写：SEC = U.S. Securities and Exchange Commission（美国证券交易委员会）
#       EDGAR = Electronic Data Gathering, Analysis, and Retrieval system
#               （SEC 的电子数据收集、分析和检索系统）
# ============================================================================
# SEC_USER_AGENT=StockAnalysisPlugin your@email.com


# ============================================================================
# 2. 新闻与公告搜索（Search）
# ============================================================================
# KEY：TAVILY_API_KEY
# 含义：Tavily Search API 的密钥；Tavily 是面向 AI 的网页搜索服务。
# 格式：Tavily 控制台生成的 API Key 字符串，通常以 tvly- 开头。
# 示例：tvly-xxxxxxxxxxxxxxxx
# 用法：配置后，新闻检索和综合情报可以使用 Tavily；不配置则不调用。
# 默认：不启用；可改用 SEARXNG_BASE_URLS。
# 缩写：API = Application Programming Interface（应用程序接口）
# ============================================================================
# TAVILY_API_KEY=

# KEY：SEARXNG_BASE_URLS
# 含义：SearXNG（自建元搜索引擎）的访问地址列表，用来替代或补充 Tavily。
# 格式：一个或多个以英文逗号分隔的 http(s) URL，不要带多余空格。
# 示例：http://127.0.0.1:8080
#       或 http://host-a:8080,http://host-b:8080
# 用法：必须是自己可访问的 SearXNG 实例；多个地址会轮换/降级使用。
# 默认：不启用。
# 缩写：URL = Uniform Resource Locator（统一资源定位符）
#       SearXNG = 开源的元搜索引擎（self-hosted metasearch engine）
# ============================================================================
# SEARXNG_BASE_URLS=http://127.0.0.1:8080


# ============================================================================
# 3. 行情与估值数据源（可选；不配置则只用免密钥源）
# ============================================================================
# KEY：ALPHAVANTAGE_API_KEY
# 含义：Alpha Vantage 行情 API 密钥；用于美股等行情的可选备用源。
# 格式：Alpha Vantage 控制台生成的 API Key 字符串。
# 用法：配置后参与相应市场的行情/K 线降级链；没有密钥时自动跳过。
# 默认：不启用。
# ============================================================================
# ALPHAVANTAGE_API_KEY=

# KEY：FINNHUB_API_KEY
# 含义：Finnhub 金融数据 API 密钥；用于港股/美股等行情的可选备用源。
# 格式：Finnhub 控制台生成的 API Key 字符串。
# 用法：配置后参与相应市场的行情/K 线降级链；没有密钥时自动跳过。
# 默认：不启用。
# ============================================================================
# FINNHUB_API_KEY=

# KEY：TUSHARE_TOKEN
# 含义：Tushare Pro 的 API Token；用于 A 股行情/K 线的可选备用源。
# 格式：Tushare Pro 账户生成的 Token 字符串。
# 用法：配置后才会参与 A 股降级链；不配置则不调用。
# 默认：不启用。
# 缩写：Tushare = 一个中文金融数据接口平台（Tushare Pro）
# ============================================================================
# TUSHARE_TOKEN=

# KEY：LIXINGER_TOKEN
# 含义：理杏仁（Lixinger）开放 API 的 Token；用于指数估值、港股财务等补充数据。
# 格式：理杏仁账户生成的 Token 字符串。
# 用法：配置后才会启用理杏仁数据；不配置则跳过。
# 默认：不启用。
# ============================================================================
# LIXINGER_TOKEN=

# KEY：LONGBRIDGE_APP_KEY / LONGBRIDGE_APP_SECRET / LONGBRIDGE_ACCESS_TOKEN
# 含义：Longbridge（长桥证券）OpenAPI 的应用 Key、应用 Secret 和访问 Token。
# 格式：Longbridge 开发者控制台提供的三串字符串；三个要一起配置。
# 示例：
#   LONGBRIDGE_APP_KEY=your-app-key
#   LONGBRIDGE_APP_SECRET=your-app-secret
#   LONGBRIDGE_ACCESS_TOKEN=your-access-token
# 用法：用于港股/美股行情、K 线等可选数据源；缺少任意一个则跳过。
# 默认：不启用。
# 缩写：Longbridge = 长桥证券；OpenAPI = Open Application Programming Interface
# ============================================================================
# LONGBRIDGE_APP_KEY=
# LONGBRIDGE_APP_SECRET=
# LONGBRIDGE_ACCESS_TOKEN=


# ============================================================================
# 4. 港股/美股社交情绪（Sentiment，可选）
# ============================================================================
# KEY：SENTIMENT_API_URL
# 含义：社交情绪数据服务的基地址（base URL）。
# 格式：完整的 http(s) URL，不要以 / 结尾也可以；默认使用 Adanos 服务。
# 示例：https://api.adanos.org
# 用法：只有同时配置 SENTIMENT_API_KEY 时才会发起请求。
# 默认：https://api.adanos.org
# 缩写：URL = Uniform Resource Locator（统一资源定位符）
#       Adanos = 提供 Reddit / X（原 Twitter）/ Polymarket 情绪数据的服务
# ============================================================================
# SENTIMENT_API_URL=https://api.adanos.org

# KEY：SENTIMENT_API_KEY
# 含义：Adanos 社交情绪服务的 API Key，用于美股/港股 Reddit、X、Polymarket 情绪。
# 格式：服务方提供的 API Key 字符串；请求时放在 X-API-Key 请求头。
# 用法：不配置则跳过港美社交情绪；A 股仍使用东方财富股吧/雪球热度。
# 默认：不启用。
# 缩写：API = Application Programming Interface（应用程序接口）
#       X = 原 Twitter（社交平台）
#       Polymarket = 预测市场平台
# ============================================================================
# SENTIMENT_API_KEY=

# KEY：XUEQIU_TOKEN
# 含义：雪球（Xueqiu）的 xq_a_token Cookie 值，用于雪球讨论热度和部分行业数据。
# 格式：从已登录雪球网页请求中复制的 Cookie 值，不是雪球用户名或密码。
# 用法：可选；没有 token 时相关请求直接跳过，不报错。
# 注意：Cookie 与账号绑定、会过期，使用可能受雪球服务条款限制。
# 默认：不启用。
# 缩写：Xueqiu = 雪球（中文投资社区）
#       Cookie = 浏览器保存登录状态的文本标识
# ============================================================================
# XUEQIU_TOKEN=


# ============================================================================
# 5. 数据源模式（Data Source Profile）
# ============================================================================
# KEY：DATA_SOURCE_PROFILE
# 含义：选择数据源代码的降级策略。
# 格式：只能是小写的两个值之一：
#   lean = 默认；每个能力只保留 2-3 个免密钥、维护较好的稳定源。
#   full = 启用所有已声明的数据源，包括需要 key 的 Tushare、
#          Longbridge、Finnhub、Alpha Vantage 等；降级链更长，可能更慢。
# 用法：日常使用保持 lean；只有希望上面配置的 key 数据源参与行情/K 线时才用 full。
# 默认：lean（不写这一行也是 lean）。
# 注意：写其他值（例如 turbo、LEAN）会被设置页拒绝保存。
# ============================================================================
# DATA_SOURCE_PROFILE=lean


# ============================================================================
# 6. 数据文件路径覆盖（可选；通常不需要改）
# ============================================================================
# 以下 KEY 用于把插件数据放到自定义位置。推荐使用绝对路径；
# 路径包含空格时用一对引号包住整个 VALUE。
# 不配置时，默认都在 $DSH_HOME/stock-analysis/ 下面。
# ============================================================================
# KEY：STOCK_WATCHLIST_FILE
# 含义：自选股列表 JSON 文件路径。
# 格式：绝对文件路径；内容由插件维护，不要手工改成非法 JSON。
# 默认：$DSH_HOME/stock-analysis/watchlist.json
# ============================================================================
# STOCK_WATCHLIST_FILE=/absolute/path/to/watchlist.json

# KEY：STOCK_CACHE_DIR
# 含义：行情/财务等慢速数据的本地缓存目录。
# 格式：绝对目录路径；不存在时会自动创建。
# 默认：$DSH_HOME/stock-analysis/cache
# ============================================================================
# STOCK_CACHE_DIR=/absolute/path/to/cache

# KEY：STOCK_SIGNAL_STORE
# 含义：交易信号记录文件路径（JSON Lines，每行一条 JSON）。
# 格式：绝对文件路径；由 record_signal / evaluate_signals 等工具读写。
# 默认：$DSH_HOME/stock-analysis/signals.jsonl
# 缩写：JSON = JavaScript Object Notation（一种文本数据格式）
#       JSONL / JSON Lines = 每行一个 JSON 对象的文本格式
# ============================================================================
# STOCK_SIGNAL_STORE=/absolute/path/to/signals.jsonl

# KEY：STOCK_REVIEW_STORE
# 含义：大盘/个股复盘历史记录文件路径（JSON Lines）。
# 格式：绝对文件路径；由市场复盘历史工具读写。
# 默认：$DSH_HOME/stock-analysis/reviews.jsonl
# ============================================================================
# STOCK_REVIEW_STORE=/absolute/path/to/reviews.jsonl
`;

const CONFIG_KEYS = new Set([
  "SEC_USER_AGENT",
  "TAVILY_API_KEY",
  "SEARXNG_BASE_URLS",
  "ALPHAVANTAGE_API_KEY",
  "FINNHUB_API_KEY",
  "TUSHARE_TOKEN",
  "LIXINGER_TOKEN",
  "LONGBRIDGE_APP_KEY",
  "LONGBRIDGE_APP_SECRET",
  "LONGBRIDGE_ACCESS_TOKEN",
  "SENTIMENT_API_URL",
  "SENTIMENT_API_KEY",
  "XUEQIU_TOKEN",
  "DATA_SOURCE_PROFILE",
  "STOCK_WATCHLIST_FILE",
  "STOCK_CACHE_DIR",
  "STOCK_SIGNAL_STORE",
  "STOCK_REVIEW_STORE",
]);

type ConfigIssue = { line: number; message: string };

function parseConfig(content: string): { warnings: string[]; issues: ConfigIssue[] } {
  const warnings: string[] = [];
  const issues: ConfigIssue[] = [];
  const seen = new Map<string, number>();
  content.split(/\r?\n/).forEach((raw, index) => {
    const line = index + 1;
    let text = raw.trim();
    if (!text || text.startsWith("#")) return;
    if (text.startsWith("export ")) text = text.slice(7).trimStart();
    const equals = text.indexOf("=");
    if (equals < 0) {
      issues.push({ line, message: "缺少 KEY=VALUE" });
      return;
    }
    const key = text.slice(0, equals).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      issues.push({ line, message: "键名不合法" });
      return;
    }
    let value = text.slice(equals + 1).trim();
    if (value.length >= 2 && value[0] === value[value.length - 1] && (value[0] === "'" || value[0] === '"')) {
      value = value.slice(1, -1);
    }
    if (seen.has(key)) warnings.push(`第 ${line} 行重复定义 ${key}，后者生效`);
    seen.set(key, line);
    if (!value) warnings.push(`第 ${line} 行 ${key} 为空，保存后不会生效`);
    if (!CONFIG_KEYS.has(key)) warnings.push(`第 ${line} 行未知键 ${key}（仍会保存）`);
    if (key === "DATA_SOURCE_PROFILE" && value !== "lean" && value !== "full") {
      issues.push({ line, message: "DATA_SOURCE_PROFILE 只能是 lean 或 full" });
    }
  });
  return { warnings, issues };
}

function readConfig(path: string) {
  let exists = false;
  let content = CONFIG_TEMPLATE;
  let mtimeMs: number | null = null;
  let mode: string | null = null;
  let warnings: string[] = [];
  let issues: ConfigIssue[] = [];
  try {
    const stat = statSync(path);
    exists = true;
    content = readFileSync(path, "utf8");
    mtimeMs = stat.mtimeMs;
    mode = (stat.mode & 0o777).toString(8).padStart(3, "0");
    if ((stat.mode & 0o077) !== 0) warnings.push(`文件权限为 ${mode}，建议 chmod 600`);
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") throw new HttpError(500, "无法读取配置文件");
  }
  if (exists) {
    const parsed = parseConfig(content);
    warnings = warnings.concat(parsed.warnings);
    issues = parsed.issues;
  }
  return { path, exists, content, mtimeMs, mode, warnings, issues };
}

function writeConfig(path: string, content: string, expectedMtimeMs: number | null) {
  const parsed = parseConfig(content);
  if (parsed.issues.length) throw new HttpError(400, "配置格式不正确", { issues: parsed.issues });

  let current: number | null = null;
  try {
    current = statSync(path).mtimeMs;
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") throw new HttpError(500, "无法读取配置文件");
  }
  if (current === null) {
    if (expectedMtimeMs !== null) throw new HttpError(409, "配置文件已变化，请重新加载", { mtimeMs: null });
  } else if (expectedMtimeMs === null || Math.abs(current - expectedMtimeMs) > 0.5) {
    throw new HttpError(409, "配置文件已被外部修改，请重新加载", { mtimeMs: current });
  }

  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.tmp-${randomUUID()}`;
  try {
    writeFileSync(temp, content, { mode: 0o600 });
    renameSync(temp, path);
    try {
      chmodSync(path, 0o600);
    } catch {
      // Windows may not support chmod; the file is still atomic and user-scoped.
    }
  } catch {
    try {
      rmSync(temp, { force: true });
    } catch {
      // best-effort cleanup
    }
    throw new HttpError(500, "无法写入配置文件");
  }
  const stat = statSync(path);
  return {
    path,
    mtimeMs: stat.mtimeMs,
    mode: (stat.mode & 0o777).toString(8).padStart(3, "0"),
    warnings: parsed.warnings,
  };
}

function assertApiAccess(req: IncomingMessage) {
  let hostname = "";
  try { hostname = new URL(`http://${req.headers.host}`).hostname.replace(/^\[|\]$/g, "").split("%")[0]; } catch { /* rejected below */ }
  if (!["127.0.0.1", "localhost", "::1"].includes(hostname)) throw new HttpError(403, "只允许本机访问仪表盘 API");
  const site = req.headers["sec-fetch-site"];
  if (site && !["same-origin", "none"].includes(site)) throw new HttpError(403, "只允许同源页面访问仪表盘 API");
  const origin = req.headers.origin;
  if (origin && origin.replace(/^https?:\/\//, "") !== req.headers.host) throw new HttpError(403, "只允许同源页面访问仪表盘 API");
}

export function normalizeWatchlist(input: unknown): string[] {
  if (!Array.isArray(input)) throw new HttpError(400, "symbols 必须是股票代码数组");
  // Keyed by quote symbol: 600519 and sh600519 (also in older saved files) are one stock; the first spelling stays.
  const unique = new Map<string, string>();
  for (const value of input) {
    if (typeof value !== "string") throw new HttpError(400, "股票代码必须是字符串");
    const upper = value.trim().toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9.-]{0,31}$/.test(upper)) throw new HttpError(400, "股票代码格式不正确");
    const symbol = /^(?:SH|SZ|BJ)\d{6}$/.test(upper) ? upper.toLowerCase() : upper;
    const key = dashboardQuoteSymbol(symbol);
    if (!unique.has(key)) unique.set(key, symbol);
  }
  const symbols = [...unique.values()];
  if (symbols.length > MAX_WATCHLIST) throw new HttpError(400, `自选股最多保存 ${MAX_WATCHLIST} 只`);
  return symbols;
}

export function readWatchlist(file: string): string[] {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return [];
    throw new Error("无法读取自选股文件");
  }
  try {
    const value = JSON.parse(raw) as { symbols?: unknown };
    return normalizeWatchlist(value.symbols);
  } catch (error) {
    if (error instanceof HttpError) throw new Error(error.message);
    throw new Error("自选股文件已损坏，请先修复或移走该文件");
  }
}

export function writeWatchlist(file: string, input: unknown): string[] {
  readWatchlist(file);
  const symbols = normalizeWatchlist(input);
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}-${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify({ version: 1, symbols }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
  return symbols;
}

async function withWatchlistLock<T>(file: string, work: () => T): Promise<T> {
  mkdirSync(dirname(file), { recursive: true });
  const lock = file + ".lock";
  for (let attempt = 0; ; attempt++) {
    try {
      mkdirSync(lock);  // Atomic on local filesystems on both POSIX and Windows.
      break;
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 30_000) rmSync(lock, { recursive: true, force: true });
      } catch { /* the owner may have released it between attempts */ }
      if (attempt >= 200) throw new HttpError(503, "自选股正被其他进程更新，请稍后重试");
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  try {
    return work();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

export async function updateWatchlist(file: string, op: string, input: unknown): Promise<string[]> {
  const symbols = normalizeWatchlist(input);
  return withWatchlistLock(file, () => {
    const current = readWatchlist(file);
    if (op === "add") return writeWatchlist(file, [...current, ...symbols]);
    if (op === "remove") {
      const removed = new Set(symbols.map(dashboardQuoteSymbol));
      return writeWatchlist(file, current.filter(symbol => !removed.has(dashboardQuoteSymbol(symbol))));
    }
    throw new HttpError(400, "不支持自选股操作");
  });
}

function sendJson(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(value));
}

async function readJson(req: IncomingMessage, max = 16 * 1024): Promise<any> {
  if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) throw new HttpError(415, "请使用 JSON 请求");
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) tooLarge = true;
      else chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) return reject(new HttpError(413, "请求内容过大"));
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(new HttpError(400, "JSON 请求格式不正确"));
      }
    });
    req.on("error", reject);
  });
}

export function dashboardQuoteSymbol(symbol: string): string {
  if (/^\d{1,5}\.HK$/.test(symbol)) return symbol.slice(0, -3).padStart(5, "0") + ".HK";
  if (!/^\d{6}$/.test(symbol)) return symbol;
  if (/^(?:43|81|82|83|87|88|92)/.test(symbol)) return `bj${symbol}`;
  return `${/^[569]/.test(symbol) ? "sh" : "sz"}${symbol}`;
}

export function symbolRegion(symbol: string): Region {
  if (/^(?:sh|sz|bj)?\d{6}$/.test(symbol)) return "cn";
  if (/\.HK$/.test(symbol)) return "hk";
  if (/\.T$/.test(symbol)) return "jp";
  if (/\.K[SQ]$/.test(symbol)) return "kr";
  if (/\.TWO?$/.test(symbol)) return "tw";
  return "us";
}

/** Provider messages may reach the page; paths, stacks and long bodies never do. */
function safeError(value: unknown, fallback: string): string {
  return typeof value === "string" && value && value.length <= 160 && !/[/\\\n]/.test(value) ? value : fallback;
}

type Kind = "phase" | "quote" | "indices" | "trend" | "chart" | "sectors" | "stats";
interface Slot {
  value: unknown;
  error: string | null;
  updatedAt: number;
  checkedAt: number;
  running: boolean;
  force: boolean;
  failures: number;
}
interface Job {
  key: string;
  kind: Kind;
  region: Region;
  priority: number;
  run: () => Promise<unknown>;
  /** Shares a limiter slot through a quotes/klines batch instead of taking its own. */
  batched?: boolean;
}

/** Small priority queue so a burst of trend/stat work never delays quotes. */
function createPriorityLimiter(limit: number) {
  let active = 0;
  let held = 0;
  const waiting: Array<{ priority: number; start: () => void; cancel: () => void }> = [];
  const next = () => {
    if (held > 0) return;
    while (active < limit && waiting.length) {
      waiting.sort((a, b) => a.priority - b.priority);
      active++;
      waiting.shift()!.start();
    }
  };
  return {
    run<T>(priority: number, fn: () => Promise<T>): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        waiting.push({
          priority,
          start: () => fn().then(resolve, reject).finally(() => { active--; next(); }),
          cancel: () => reject(new Error("仪表盘已停止")),
        });
        next();
      });
    },
    /** Defer dispatch while a scheduling turn enqueues batched and unbatched jobs together. */
    hold<T>(fn: () => T): T {
      held++;
      try { return fn(); } finally { held--; next(); }
    },
    /** Settle queued jobs without starting them. */
    clear() { for (const job of waiting.splice(0)) job.cancel(); },
    get queued() { return waiting.length + active; },
  };
}

function parseJson(raw: string): unknown {
  try { return JSON.parse(raw); } catch { return { error: "行情命令返回了无法解析的数据" }; }
}

function trendRows(value: unknown): Array<{ date: string; close: number }> {
  if (!Array.isArray(value)) throw new Error("K线数据格式不正确");
  return value
    .map(row => ({ date: String(row?.date ?? ""), close: Number(row?.close) }))
    .filter(row => Number.isFinite(row.close) && row.close > 0);
}

export interface DashboardOptions {
  runPy: RunPy;
  watchlistFile: string;
  envFile?: string;
  webDir: string;
  /** Start the resident background warmer (production). Tests drive `tick()` directly. */
  warm?: boolean;
  plugin?: PluginVersion;
}

type DashboardHandler = ((req: IncomingMessage, res: ServerResponse) => Promise<void>) & {
  tick: () => Promise<void>;
  settle: () => Promise<void>;
  dispose: () => void;
};

export function createDashboardHandler(options: DashboardOptions): DashboardHandler {
  const { runPy, watchlistFile, webDir, plugin } = options;
  const envFile = options.envFile ?? configFile();
  const limiter = createPriorityLimiter(MAX_PYTHON);
  const slots = new Map<string, Slot>();
  const inflight = new Set<Promise<void>>();
  let viewedRegion: Region = "cn";
  let lastSeen = 0;
  let disposed = false;
  const abort = new AbortController();

  const slot = (key: string): Slot => {
    let value = slots.get(key);
    if (!value) slots.set(key, value = { value: null, error: null, updatedAt: 0, checkedAt: 0, running: false, force: false, failures: 0 });
    return value;
  };

  const trading = (region: Region) => TRADING_PHASES.has((slots.get(`phase:${region}`)?.value as { phase?: string } | null)?.phase ?? "");

  /** How long a successful value stays fresh: tight while the market trades and someone watches. */
  function freshFor(kind: Kind, region: Region): number {
    const open = trading(region);
    const watched = Date.now() - lastSeen < 2 * MINUTE;
    if (kind === "phase") return watched ? MINUTE : 5 * MINUTE;
    // Weekends and holidays: nothing moves, so the resident warmer barely runs.
    if ((slots.get(`phase:${region}`)?.value as { phase?: string } | null)?.phase === "closed") return 2 * 60 * MINUTE;
    switch (kind) {
      case "quote":
      case "indices": return open ? (watched ? 30 * SECOND : 5 * MINUTE) : 30 * MINUTE;
      case "trend": return open ? 10 * MINUTE : 60 * MINUTE;
      case "chart": return open ? (region === "cn" || region === "hk" ? MINUTE : 3 * MINUTE) : 30 * MINUTE;
      case "sectors": return open ? (watched ? MINUTE : 5 * MINUTE) : 30 * MINUTE;
      case "stats": return open ? (watched ? 2 * MINUTE : 10 * MINUTE) : 60 * MINUTE;
    }
  }

  const py = async (script: string, args: string[], timeoutMs: number) => parseJson(await runPy(script, args, timeoutMs, abort.signal));

  const pendingBatches = new Map<string, Array<{ symbol: string; priority: number; resolve: (value: unknown) => void; reject: (error: unknown) => void }>>();
  /**
   * Every quote due in one tick shares one `stock_data.py quotes` process, and every trend one `klines`
   * process per region (<= 30 watchlist + 6 index codes; the CLI takes 40).
   */
  function batched(command: "quotes" | "klines", group: string, symbol: string, priority: number): Promise<unknown> {
    const key = `${command}:${group}`;
    return new Promise((resolve, reject) => {
      let batch = pendingBatches.get(key);
      if (!batch) {
        pendingBatches.set(key, batch = []);
        queueMicrotask(() => flushBatch(command, key));
      }
      batch.push({ symbol, priority, resolve, reject });
    });
  }
  function flushBatch(command: "quotes" | "klines", key: string) {
    const batch = pendingBatches.get(key);
    if (!batch) return;
    pendingBatches.delete(key);
    const args = [command, batch.map(item => item.symbol).join(","), ...(command === "klines" ? ["--count", "120"] : [])];
    // The CLI times out slow rows itself after 30 s, so one hung provider cannot fail the whole batch.
    limiter.run(Math.min(...batch.map(item => item.priority)), () => py("stock_data.py", args, 40_000)).then(
      rows => {
        if (!Array.isArray(rows) || rows.length !== batch.length) {
          throw new Error(safeError((rows as { error?: unknown } | null)?.error, command === "quotes" ? "报价数据格式不正确" : "K线数据格式不正确"));
        }
        batch.forEach((item, index) => item.resolve(rows[index]));
      },
    ).catch(error => batch.forEach(item => item.reject(error)));
  }

  function quoteJob(symbol: string, priority: number): Job {
    const region = symbolRegion(symbol);
    return {
      key: `quote:${symbol}`, kind: "quote", region, priority, batched: true,
      // Per-region batches: slow overseas quotes must not hold up A-share quotes.
      run: async () => {
        const value = await batched("quotes", region, dashboardQuoteSymbol(symbol), priority) as Record<string, unknown> | null;
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("报价数据格式不正确");
        if (value.error) throw new Error(safeError(value.error, "报价暂不可用"));
        return { ...value, symbol };
      },
    };
  }

  function trendJob(symbol: string, region: Region, priority: number): Job {
    return {
      key: `trend:${symbol}`, kind: "trend", region, priority, batched: true,
      // Per-region batches: Yahoo-backed regions regularly need 20-30 s from mainland networks and must not hold up A-share charts.
      run: async () => {
        const value = await batched("klines", region, symbol, priority);
        if (value && typeof value === "object" && !Array.isArray(value) && "error" in value) {
          throw new Error(safeError((value as { error?: unknown }).error, "K线暂不可用"));
        }
        return trendRows(value);
      },
    };
  }

  function chartJob(symbol: string, region: Region, priority: number): Job {
    return {
      key: `chart:${symbol}`, kind: "chart", region, priority,
      run: async () => {
        const value = await py("index_chart.py", [symbol, "--days", "120"], region === "cn" ? 35_000 : 60_000);
        if (!value || typeof value !== "object" || Array.isArray(value) || (value as {error?: unknown}).error) {
          throw new Error(safeError((value as {error?: unknown})?.error, "指数图表暂不可用"));
        }
        const chart = value as {history?: unknown; intraday?: unknown};
        if (!Array.isArray(chart.history) || !chart.intraday) throw new Error("指数图表格式不正确");
        return value;
      },
    };
  }

  function jobs(symbols: string[]): Job[] {
    const list: Job[] = [];
    for (const region of REGIONS) {
      list.push({
        key: `phase:${region}`, kind: "phase", region, priority: 0,
        run: async () => {
          const value = await py("trading_calendar.py", ["phase", region.toUpperCase()], 10_000);
          if (!value || typeof value !== "object" || Array.isArray(value) || "error" in value) {
            throw new Error("交易阶段暂不可用");
          }
          return value;
        },
      });
    }
    for (const symbol of symbols) list.push(quoteJob(symbol, 1));
    for (const region of REGIONS) {
      const indexPriority = region === viewedRegion ? 1 : 2;
      if (region === "cn") {
        for (const code of CN_INDEX_SYMBOLS) list.push(quoteJob(code, indexPriority));
      } else {
        list.push({
          key: `indices:${region}`, kind: "indices", region, priority: indexPriority,
          run: async () => {
            const value = await py("stock_data.py", ["market_indices", "--region", region], 60_000);
            if (!Array.isArray(value)) throw new Error(safeError((value as { error?: unknown })?.error, "指数暂不可用"));
            return value;
          },
        });
      }
    }
    for (const symbol of symbols) list.push(trendJob(symbol, symbolRegion(symbol), 3));
    for (const region of REGIONS) {
      const priority = region === viewedRegion ? 2 : 3;
      for (const code of INDEX_SYMBOLS[region]) list.push(chartJob(code, region, priority));
    }
    list.push({
      key: "sectors", kind: "sectors", region: "cn", priority: 4,
      run: async () => {
        const value = await py("stock_data.py", ["sector_rankings", "--top", "5", "--direction", "both", "--board-type", "industry"], 25_000) as Record<string, unknown>;
        if (!value || !Array.isArray(value.top)) throw new Error(safeError(value?.error, "行业排行暂不可用"));
        return { top: value.top, bottom: Array.isArray(value.bottom) ? value.bottom : [] };
      },
    });
    list.push({
      // Slow (~15 s alone) but first-viewport content: start it in the first wave on its own worker.
      key: "stats", kind: "stats", region: "cn", priority: 2,
      run: async () => {
        const value = await py("stock_data.py", ["market_stats"], 130_000) as Record<string, unknown>;
        if (!value || typeof value !== "object" || value.error) throw new Error(safeError(value?.error, "市场宽度暂不可用"));
        return value;
      },
    });
    const unique = new Map<string, Job>();
    for (const job of list) {
      const previous = unique.get(job.key);
      if (!previous || job.priority < previous.priority) unique.set(job.key, job);
    }
    return [...unique.values()];
  }

  function due(job: Job, now: number): boolean {
    const entry = slot(job.key);
    if (entry.running) return false;
    if (entry.force || entry.checkedAt === 0) return true;
    const fresh = freshFor(job.kind, job.region);
    // Failures retry after 1, 2, 4… minutes so a flaky provider cannot monopolise the workers.
    const retry = Math.min(fresh, MINUTE * 2 ** Math.min(entry.failures - 1, 5));
    return now - entry.checkedAt >= (entry.error ? retry : fresh);
  }

  function start(job: Job) {
    const entry = slot(job.key);
    entry.running = true;
    entry.force = false;
    const task = (job.batched ? job.run() : limiter.run(job.priority, job.run)).then(
      value => {
        entry.value = value;
        entry.error = null;
        entry.failures = 0;
        entry.updatedAt = Date.now();
      },
      error => {
        // Keep the last good value; the page marks it as possibly stale.
        entry.error = safeError(error instanceof Error ? error.message : null, "数据暂不可用");
        entry.failures++;
      },
    ).finally(() => {
      entry.running = false;
      entry.checkedAt = Date.now();
      inflight.delete(task);
    });
    inflight.add(task);
    return task;
  }

  const assetCache = new Map<string, { ino: bigint; mtimeNs: bigint; ctimeNs: bigint; size: bigint; mode: bigint; body: Buffer; etag: string }>();
  let watchlistCache: { ino: bigint; mtimeNs: bigint; ctimeNs: bigint; size: bigint; mode: bigint; symbols: string[] } | null = null;
  function cachedWatchlist(): string[] {
    let st;
    try {
      accessSync(watchlistFile, constants.R_OK);
      st = statSync(watchlistFile, { bigint: true });
    } catch (error) {
      watchlistCache = null;
      if ((error as { code?: string }).code === "ENOENT") return [];
      throw new Error("无法读取自选股文件");
    }
    if (
      watchlistCache &&
      watchlistCache.ino === st.ino &&
      watchlistCache.mtimeNs === st.mtimeNs &&
      watchlistCache.ctimeNs === st.ctimeNs &&
      watchlistCache.size === st.size &&
      watchlistCache.mode === st.mode
    ) {
      return watchlistCache.symbols;
    }
    try {
      const symbols = readWatchlist(watchlistFile);
      watchlistCache = { ino: st.ino, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, size: st.size, mode: st.mode, symbols };
      return symbols;
    } catch (error) {
      watchlistCache = null;
      throw error;
    }
  }

  function currentSymbols(): string[] {
    try { return cachedWatchlist(); } catch { return []; }
  }

  /** Start every due job; resolves when the jobs started by this tick finish. */
  async function tick(): Promise<void> {
    if (disposed) return;
    const symbols = currentSymbols();
    const list = jobs(symbols);
    const keep = new Set(list.map(job => job.key));
    for (const key of slots.keys()) if (!keep.has(key) && !slots.get(key)!.running) slots.delete(key);
    const now = Date.now();
    const started = limiter.hold(() => {
      const tasks = list.filter(job => due(job, now)).sort((a, b) => a.priority - b.priority).map(start);
      // Submit queued quote/kline batches before releasing limiter dispatch so priority-1 quotes
      // enter workers ahead of priority-2 overseas index jobs.
      for (const key of [...pendingBatches.keys()]) {
        flushBatch(key.startsWith("quotes:") ? "quotes" : "klines", key);
      }
      return tasks;
    });
    await Promise.all(started);
  }

  async function settle() {
    while (inflight.size) await Promise.all([...inflight]);
  }

  const kick = () => { void tick(); };

  let latestUpdate: string | null = null;
  let nextVersionCheckAt = 0;
  let versionCheckRunning = false;
  async function checkLatest(force = false) {
    if (!plugin?.latest || disposed || versionCheckRunning || (!force && Date.now() < nextVersionCheckAt)) return;
    versionCheckRunning = true;
    let delay = UPDATE_RETRY_MS;
    try {
      const value = await plugin.latest(latestUpdate);
      if (value) {
        latestUpdate = isNewerVersion(value, plugin.version) ? value : null;
        delay = UPDATE_CHECK_MS;
      }
    } catch {
      // Keep the last known update if the version check fails.
    } finally {
      nextVersionCheckAt = Date.now() + delay;
      versionCheckRunning = false;
    }
  }

  function slotView(key: string) {
    const entry = slots.get(key);
    return {
      value: entry?.value ?? null,
      error: entry?.error ?? null,
      updatedAt: entry?.updatedAt ? new Date(entry.updatedAt).toISOString() : null,
      loading: !entry || entry.running || entry.checkedAt === 0,
    };
  }

  function indexRow(region: Region, code: string) {
    const chart = slotView(`chart:${code}`);
    if (region === "cn") {
      const quote = slotView(`quote:${code}`);
      return { region, code, quote: quote.value, error: quote.error, loading: quote.loading, updatedAt: quote.updatedAt, chart: chart.value, chartError: chart.error, chartLoading: chart.loading };
    }
    const indices = slotView(`indices:${region}`);
    const quote = Array.isArray(indices.value) ? indices.value.find((row: { code?: string }) => row?.code === code) ?? null : null;
    return { region, code, quote, error: indices.error, loading: indices.loading, updatedAt: indices.updatedAt, chart: chart.value, chartError: chart.error, chartLoading: chart.loading };
  }

  function snapshot(region: Region) {
    lastSeen = Date.now();
    viewedRegion = region;
    const symbols = cachedWatchlist();
    kick();
    void checkLatest();
    return {
      watchlist: symbols.map(symbol => {
        const quote = slotView(`quote:${symbol}`);
        const trend = slotView(`trend:${symbol}`);
        return {
          symbol,
          region: symbolRegion(symbol),
          quote: quote.value,
          quoteError: quote.error,
          quoteLoading: quote.loading,
          trend: trend.value,
          trendError: trend.error,
        };
      }),
      ribbon: RIBBON.map(([item, code]) => indexRow(item, code)),
      phases: Object.fromEntries(REGIONS.map(item => [item, slotView(`phase:${item}`).value])),
      market: { region, indices: INDEX_SYMBOLS[region].map(code => indexRow(region, code)) },
      // A-share breadth and sectors are the only whole-market statistics; other regions stay honest blanks.
      stats: slotView("stats"),
      sectors: slotView("sectors"),
      pending: limiter.queued,
      plugin: plugin ? {
        name: plugin.name,
        version: plugin.version,
        latest: latestUpdate,
      } : null,
      fetchedAt: new Date().toISOString(),
    };
  }

  function parseRegion(value: string | null): Region {
    const region = value ?? "cn";
    if (!(REGIONS as readonly string[]).includes(region)) throw new HttpError(400, "不支持的市场区域");
    return region as Region;
  }

  let timer: NodeJS.Timeout | undefined;
  if (options.warm) {
    kick();
    timer = setInterval(kick, TICK_MS);
    timer.unref();
  }

  const handler = (async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? "/", "http://dashboard.local");
      if (url.pathname !== DASHBOARD_BASE && !url.pathname.startsWith(`${DASHBOARD_BASE}/`)) return sendJson(res, 404, { error: "Not found" });
      const rest = url.pathname.slice(DASHBOARD_BASE.length) || "/";
      if (rest.startsWith("/api/")) assertApiAccess(req);

      if (rest === "/api/snapshot") {
        if (req.method !== "GET") return sendJson(res, 405, { error: "Method not allowed" });
        return sendJson(res, 200, snapshot(parseRegion(url.searchParams.get("region"))));
      }
      if (rest === "/api/refresh") {
        if (req.method !== "POST") return sendJson(res, 405, { error: "Method not allowed" });
        for (const entry of slots.values()) if (!entry.running) entry.force = true;
        kick();
        void checkLatest(true);
        return sendJson(res, 202, { ok: true, pending: limiter.queued });
      }
      if (rest === "/api/config") {
        if (req.method === "GET") return sendJson(res, 200, readConfig(envFile));
        if (req.method === "PUT") {
          const body = await readJson(req, 64 * 1024);
          if (typeof body?.content !== "string") throw new HttpError(400, "content 必须是字符串");
          const expected = body.expectedMtimeMs ?? null;
          if (expected !== null && (typeof expected !== "number" || !Number.isFinite(expected))) {
            throw new HttpError(400, "expectedMtimeMs 必须是数字或 null");
          }
          return sendJson(res, 200, { ok: true, ...writeConfig(envFile, body.content, expected) });
        }
        return sendJson(res, 405, { error: "Method not allowed" });
      }
      if (rest === "/api/watchlist") {
        if (req.method === "GET") return sendJson(res, 200, { symbols: cachedWatchlist() });
        if (req.method === "POST") {
          const body = await readJson(req);
          if (!body?.op) throw new HttpError(400, "必须指定 add 或 remove 操作");
          const saved = await updateWatchlist(watchlistFile, body.op, body.symbols);
          watchlistCache = null;
          kick();
          return sendJson(res, 200, { symbols: saved });
        }
        return sendJson(res, 405, { error: "Method not allowed" });
      }
      if (rest === "/api/search") {
        if (req.method !== "GET") return sendJson(res, 405, { error: "Method not allowed" });
        const q = (url.searchParams.get("q") ?? "").trim();
        if (!q) return sendJson(res, 200, { query: "", results: [] });
        if (q.length > 64) throw new HttpError(400, "搜索关键词过长");
        const raw = await limiter.run(0, () => runPy("name_resolver.py", ["resolve", q, "--top", "8"], 15_000, abort.signal));
        const parsed = parseJson(raw);
        if (!Array.isArray(parsed)) {
          const err = (parsed as { error?: unknown } | null)?.error;
          throw new HttpError(502, typeof err === "string" ? err : "搜索服务暂时不可用");
        }
        const results = parsed
          .filter((item): item is { code: string; name?: string; score?: number } => typeof item?.code === "string" && item.code.length > 0)
          .map(item => ({
            symbol: item.code,
            name: typeof item.name === "string" ? item.name : item.code,
            region: symbolRegion(item.code),
            score: typeof item.score === "number" ? item.score : null,
          }));
        return sendJson(res, 200, { query: q, results });
      }
      if (rest.startsWith("/api/")) return sendJson(res, 404, { error: "Not found" });
      if (req.method !== "GET" && req.method !== "HEAD") return sendJson(res, 404, { error: "Not found" });

      const asset = STATIC_FILES.get(rest as "/" | "/app.js" | "/style.css");
      if (!asset) return sendJson(res, 404, { error: "Not found" });
      const [file, contentType] = asset;
      const assetPath = join(webDir, file);
      let entry = assetCache.get(file);
      try {
        accessSync(assetPath, constants.R_OK);
        const st = statSync(assetPath, { bigint: true });
        if (
          !entry ||
          entry.ino !== st.ino ||
          entry.mtimeNs !== st.mtimeNs ||
          entry.ctimeNs !== st.ctimeNs ||
          entry.size !== st.size ||
          entry.mode !== st.mode
        ) {
          const body = readFileSync(assetPath);
          const etag = `"${createHash("sha256").update(body).digest("base64url").slice(0, 16)}"`;
          entry = { ino: st.ino, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, size: st.size, mode: st.mode, body, etag };
          assetCache.set(file, entry);
        }
      } catch {
        assetCache.delete(file);
        return sendJson(res, 404, { error: "Not found" });
      }
      if (req.headers["if-none-match"] === entry.etag) {
        res.writeHead(304, { etag: entry.etag, "cache-control": "no-cache" });
        res.end();
        return;
      }
      res.writeHead(200, {
        "content-type": contentType,
        "content-length": entry.body.length,
        etag: entry.etag,
        "cache-control": "no-cache",
        "x-content-type-options": "nosniff",
      });
      res.end(req.method === "HEAD" ? undefined : entry.body);
    } catch (error) {
      if (error instanceof HttpError) return sendJson(res, error.status, { error: error.message, ...(error.payload ?? {}) });
      const message = error instanceof Error && !/[/\\]/.test(error.message) ? error.message : "仪表盘服务暂时不可用";
      return sendJson(res, 500, { error: message });
    }
  }) as DashboardHandler;
  handler.tick = tick;
  handler.settle = settle;
  handler.dispose = () => {
    disposed = true;
    if (timer) clearInterval(timer);
    timer = undefined;
    limiter.clear();
    abort.abort();
  };
  return handler;
}

interface WebServerContext extends Context {
  webServer: {
    register(route: {
      kind: "prefix";
      path: string;
      handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
    }): () => void;
  };
}

export function installedPlugin(here: string): PluginVersion | undefined {
  for (const file of [join(here, "package.json"), join(here, "..", "package.json")]) {
    try {
      const { name, version } = JSON.parse(readFileSync(file, "utf8")) as { name?: unknown; version?: unknown };
      if (typeof name === "string" && name.endsWith("dsh-stock-analysis") && typeof version === "string") {
        return { name, version, latest: /[/\\]node_modules[/\\]/.test(here) ? knownUpdate => npmLatest(name, version, knownUpdate) : undefined };
      }
    } catch { /* try next layout */ }
  }
  return undefined;
}

async function npmLatest(name: string, installedVersion: string, knownUpdate: string | null): Promise<string | null> {
  const registry = (process.env.npm_config_registry || NPM_REGISTRY).replace(/\/+$/, "");
  const registries = registry === NPM_REGISTRY ? [registry, "https://registry.npmmirror.com"] : [registry];
  const path = `${name.replace("/", "%2f")}/latest`;
  for (const source of registries) {
    try {
      const res = await fetch(`${source}/${path}`, { signal: AbortSignal.timeout(8 * SECOND) });
      if (!res.ok) continue;
      const { version } = await res.json() as { version?: unknown };
      if (typeof version !== "string" || !RELEASE_VERSION.test(version)) continue;
      // A lagging mirror cannot disprove an update or confirm we are up to date.
      if (source !== registry && version !== knownUpdate && !isNewerVersion(version, knownUpdate ?? installedVersion)) continue;
      return version;
    } catch {
      // A failed request or invalid response can fall back to the next source.
    }
  }
  return null;
}

export function registerDashboard(
  ctx: Context,
  runPy: RunPy,
  createRunner?: () => { runPy: RunPy; dispose: () => void },
) {
  // Unit fixtures and headless profiles do not necessarily expose the Web carrier.
  if (typeof ctx.inject !== "function") return;
  const here = dirname(fileURLToPath(import.meta.url));
  // Published/dev bundle: dist/web next to dist/index.js; running dsh/index.ts from source uses the last build.
  const webDir = [join(here, "web"), join(here, "dist", "web")].find(dir => existsSync(join(dir, "app.js"))) ?? join(here, "web");
  const watchlistFile = defaultWatchlistFile();
  const envFile = configFile();
  const plugin = installedPlugin(here);
  ctx.inject(["webServer"], nested => {
    const c = nested as WebServerContext;
    c.effect(() => {
      // The warmer lives exactly as long as the route: no Web carrier, no background requests.
      const runner = createRunner?.();
      const handler = createDashboardHandler({
        runPy: runner?.runPy ?? runPy, watchlistFile, envFile, webDir, warm: true, plugin,
      });
      const disposeRoute = c.webServer.register({ kind: "prefix", path: DASHBOARD_BASE, handler });
      return () => {
        handler.dispose();
        runner?.dispose();
        disposeRoute();
      };
    });
  });
}
