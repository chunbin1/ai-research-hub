// packages/server/src/services/market/yahooClient.ts
//
// 全系统唯一碰网络的模块。一次请求拿 5 年日线,周线由 signals/weekly.ts 聚合。
//
// 三件必须做对的事:
//   ① 复权 —— Yahoo 的 quote OHLC 只做了拆股调整,没做分红调整。港股大额分红
//      (实测天齐单次 6%)的除息跳空足以打穿 SuperTrend 止损线,造出假信号。
//   ② 丢弃未收盘的 bar —— Yahoo 会把进行中的当日 bar 一并返回。
//   ③ 跳过 close 为 null 的停牌日。
import type { Bar } from '../signals/supertrend.js'

export type YahooErrorKind = 'not_found' | 'rate_limited' | 'bad_response'

export class YahooError extends Error {
  constructor(message: string, readonly kind: YahooErrorKind) {
    super(message)
    this.name = 'YahooError'
  }
}

export interface QuoteSeries {
  symbol: string
  name: string | null
  currency: string | null
  /** 交易所全名,如 NasdaqGS / HKSE。确认弹窗要显示它 */
  exchange: string | null
  /** 全复权序列,信号就是用它算的 */
  bars: Bar[]
  /** 交易日 → 原始未复权收盘价,展示用 */
  rawClose: Record<string, number>
}

export interface YahooDeps {
  fetchImpl?: typeof fetch
  nowMs?: () => number
  sleep?: (ms: number) => Promise<void>
  /** 单次 Yahoo 请求超时(毫秒)。默认 10000,测试可缩短。 */
  timeoutMs?: number
  /** 中文 smartbox 单次请求超时(毫秒)。默认 3000,测试可缩短。 */
  cnTimeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 10_000
const RETRY_DELAYS = [1000, 2000]

function isAbortOrTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  return err.name === 'AbortError' || err.name === 'TimeoutError'
}

function isPositiveFinite(x: unknown): x is number {
  return typeof x === 'number' && Number.isFinite(x) && x > 0
}

/** 时间戳 → UTC 日期。美股 bar 是 13:30 UTC、港股是 01:30 UTC,UTC 日期都等于当地交易日。 */
function utcDate(tsSeconds: number): string {
  return new Date(tsSeconds * 1000).toISOString().slice(0, 10)
}

export async function fetchDailyQuotes(symbol: string, deps: YahooDeps = {}): Promise<QuoteSeries> {
  const doFetch = deps.fetchImpl ?? fetch
  const nowMs = deps.nowMs ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise(r => setTimeout(r, ms)))
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS

  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}`
    + '?interval=1d&range=5y&includeAdjustedClose=true'

  let res: Response | null = null
  for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
    // 不带 User-Agent 会被 Yahoo 直接 429
    try {
      res = await doFetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (err) {
      if (isAbortOrTimeoutError(err)) {
        throw new YahooError(`${symbol}: 请求超时`, 'bad_response')
      }
      throw err
    }
    if (res.status === 404) throw new YahooError(`${symbol}: 代码不存在`, 'not_found')
    if (res.status !== 429) break
    if (attempt === RETRY_DELAYS.length) {
      throw new YahooError(`${symbol}: 被限流,重试后仍失败`, 'rate_limited')
    }
    await sleep(RETRY_DELAYS[attempt])
  }
  if (!res || !res.ok) {
    throw new YahooError(`${symbol}: HTTP ${res?.status ?? '无响应'}`, 'bad_response')
  }

  let payload: any
  try {
    payload = await res.json()
  } catch {
    throw new YahooError(`${symbol}: 响应不是合法 JSON`, 'bad_response')
  }

  const result = payload?.chart?.result?.[0]
  const quote = result?.indicators?.quote?.[0]
  const adjclose = result?.indicators?.adjclose?.[0]?.adjclose
  if (
    !result || !Array.isArray(result.timestamp) || !quote || !Array.isArray(adjclose)
    || !Array.isArray(quote.high) || !Array.isArray(quote.low) || !Array.isArray(quote.close)
  ) {
    // 在边界一次性拒掉,后面就不会抛裸 TypeError —— 调用方按 YahooError.kind
    // 分流的容错逻辑才不会被绕过(单只票失败不该升级成整批崩溃)。
    throw new YahooError(`${symbol}: 响应结构不符合预期`, 'bad_response')
  }

  const meta = result.meta ?? {}
  const bars: Bar[] = []
  const rawClose: Record<string, number> = {}

  for (let i = 0; i < result.timestamp.length; i++) {
    const close = quote.close[i]
    const adj = adjclose[i]
    const high = quote.high[i]
    const low = quote.low[i]
    // 四个字段必须全部为有限正数 —— 防止 null / 0 / 负数 / NaN 污染复权因子和递归 SuperTrend。
    if (!isPositiveFinite(close) || !isPositiveFinite(adj) || !isPositiveFinite(high) || !isPositiveFinite(low)) continue
    const date = utcDate(result.timestamp[i])
    const factor = adj / close
    bars.push({
      date,
      high: high * factor,
      low: low * factor,
      close: adj,
    })
    rawClose[date] = close
  }

  // 最后一根可能是进行中的当日 bar —— 未收盘的 SuperTrend 会随盘中价来回翻。
  //
  // 判据:当前正处在交易时段内,且最后一根就是这个时段那天。
  // **不要用 meta.regularMarketTime** —— 它是最近一次成交的时刻(收盘后就是上一场的
  // 收盘时间),而 currentTradingPeriod 指的是今天这一场(开盘前描述的是尚未开始的那场)。
  // 开盘前两者分属不同日期,混着比会把已经收盘的那根误删。
  const regular = meta?.currentTradingPeriod?.regular
  const nowSec = nowMs() / 1000
  if (
    bars.length > 0
    && typeof regular?.start === 'number'
    && typeof regular?.end === 'number'
    && nowSec >= regular.start
    && nowSec < regular.end
    && bars[bars.length - 1].date === utcDate(regular.start)
  ) {
    const dropped = bars.pop()!
    delete rawClose[dropped.date]
  }

  return {
    symbol,
    name: typeof meta.longName === 'string' ? meta.longName : null,
    currency: typeof meta.currency === 'string' ? meta.currency : null,
    exchange: typeof meta.fullExchangeName === 'string' ? meta.fullExchangeName : null,
    bars,
    rawClose,
  }
}

// ---------------------------------------------------------------------------
// 模糊搜索 —— 添加标的弹窗用。Yahoo /v1/finance/search 按公司名或代码子串返回候选。
// ---------------------------------------------------------------------------

export interface SymbolSearchHit {
  symbol: string
  name: string | null
  market: 'US' | 'HK'
  exchange: string | null
}

/** Yahoo 主板上的美股交易所代码。OTC(PNK)不进 —— 与 normalizeSymbol 只认 NYSE/NASDAQ/AMEX 对齐。 */
const US_EXCHANGES = new Set([
  'NYQ', 'NYS', 'NYSE',
  'NMS', 'NGM', 'NCM', 'NAS', 'NASDAQ',
  'ASE', 'AMEX', 'NYSEAMERICAN',
  'PCX', 'ARCA',
  'BATS', 'BTS',
])

/** 只保留美股主板与港股正股。ETF / 权证 / 海外存托都丢掉,避免候选列表噪音。 */
function classifyQuote(q: {
  symbol?: unknown
  exchange?: unknown
  quoteType?: unknown
  shortname?: unknown
  longname?: unknown
  exchDisp?: unknown
}): SymbolSearchHit | null {
  if (typeof q.symbol !== 'string' || !q.symbol) return null
  if (q.quoteType !== 'EQUITY') return null

  const symbol = q.symbol
  const exchange = typeof q.exchange === 'string' ? q.exchange : null
  const name = (typeof q.longname === 'string' && q.longname)
    || (typeof q.shortname === 'string' && q.shortname)
    || null
  const exchDisp = typeof q.exchDisp === 'string' ? q.exchDisp : null

  // 港股:Yahoo 代码以 .HK 结尾,交易所 HKG
  if (/\.HK$/i.test(symbol)) {
    if (exchange && exchange !== 'HKG') return null
    return { symbol: symbol.toUpperCase(), name, market: 'HK', exchange: exchDisp ?? exchange }
  }

  // 美股主板;带点号的通常是海外市场(如 .PA / .BK / .SI)
  if (symbol.includes('.')) return null
  if (!exchange || !US_EXCHANGES.has(exchange.toUpperCase())) return null
  // 美股代码最长 5 个字母 —— 与 normalizeSymbol 的 US_TICKER 一致
  if (!/^[A-Za-z]{1,5}$/.test(symbol)) return null
  return { symbol: symbol.toUpperCase(), name, market: 'US', exchange: exchDisp ?? exchange }
}

/**
 * 按公司名或代码模糊搜美股 / 港股候选。
 * 空串直接返回 [],不打网络。
 */
export async function searchYahooSymbols(
  query: string,
  deps: YahooDeps = {},
): Promise<SymbolSearchHit[]> {
  const q = query.trim()
  if (!q) return []

  const doFetch = deps.fetchImpl ?? fetch
  const sleep = deps.sleep ?? ((ms: number) => new Promise(r => setTimeout(r, ms)))
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const url = 'https://query1.finance.yahoo.com/v1/finance/search'
    + `?q=${encodeURIComponent(q)}&quotesCount=12&newsCount=0`

  let res: Response | null = null
  for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
    try {
      res = await doFetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (err) {
      if (isAbortOrTimeoutError(err)) {
        throw new YahooError(`搜索「${q}」: 请求超时`, 'bad_response')
      }
      throw err
    }
    if (res.status === 404) return []
    // 纯中文（「智谱」「腾讯」）会被判成 Invalid Search Query 并 400。
    // 这不是故障:这个接口不索引中文简称。当空结果,交给上层补另一路数据源。
    if (res.status === 400) return []
    if (res.status !== 429) break
    if (attempt === RETRY_DELAYS.length) {
      throw new YahooError(`搜索「${q}」: 被限流,重试后仍失败`, 'rate_limited')
    }
    await sleep(RETRY_DELAYS[attempt])
  }
  if (!res || !res.ok) {
    throw new YahooError(`搜索「${q}」: HTTP ${res?.status ?? '无响应'}`, 'bad_response')
  }

  let payload: any
  try {
    payload = await res.json()
  } catch {
    throw new YahooError(`搜索「${q}」: 响应不是合法 JSON`, 'bad_response')
  }

  const quotes = Array.isArray(payload?.quotes) ? payload.quotes : []
  const hits: SymbolSearchHit[] = []
  const seen = new Set<string>()
  for (const raw of quotes) {
    const hit = classifyQuote(raw)
    if (!hit || seen.has(hit.symbol)) continue
    seen.add(hit.symbol)
    hits.push(hit)
  }
  return hits
}
