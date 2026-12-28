// packages/server/src/services/rateLimiter.ts
//
// 纯内存滑动窗口限流器,用于防护高频刷接口(如 /api/chat/stream、/api/llm-config/test)。
// 不使用后台 setInterval(避免阻止进程或测试退出),改为在请求进入时惰性清理过期 key。

export interface RateLimiterOptions {
  /** 滑动窗口时长(毫秒) */
  windowMs: number
  /** 单窗口内允许的最大请求次数 */
  maxRequests: number
  /** 可注入时钟,便于单测稳定控制时间 */
  now?: () => number
  /** 触发全量过期清理的最小间隔(毫秒),默认等于 windowMs */
  cleanupIntervalMs?: number
  /** key 数量超过该阈值时立即触发一次过期清理,防止异常流量下 Map 无限增长 */
  maxKeysBeforeSweep?: number
}

export interface RateLimitResult {
  allowed: boolean
  remaining: number
  retryAfterMs: number
}

export interface RateLimiter {
  consume(key: string): RateLimitResult
  reset(): void
  size(): number
}

export function createRateLimiter(opts: RateLimiterOptions): RateLimiter {
  const {
    windowMs,
    maxRequests,
    now = () => Date.now(),
    cleanupIntervalMs = windowMs,
    maxKeysBeforeSweep = 1000,
  } = opts

  const hits = new Map<string, number[]>()
  let lastSweep = now()

  function sweep(ts: number): void {
    const cutoff = ts - windowMs
    for (const [k, list] of hits) {
      let i = 0
      while (i < list.length && list[i] <= cutoff) i++
      if (i === list.length) {
        hits.delete(k)
      } else if (i > 0) {
        hits.set(k, list.slice(i))
      }
    }
    lastSweep = ts
  }

  function consume(key: string): RateLimitResult {
    const ts = now()
    if (ts - lastSweep >= cleanupIntervalMs || hits.size > maxKeysBeforeSweep) {
      sweep(ts)
    }

    const cutoff = ts - windowMs
    const prev = hits.get(key)
    let active: number[]
    if (!prev || prev.length === 0) {
      active = []
    } else {
      let i = 0
      while (i < prev.length && prev[i] <= cutoff) i++
      active = i > 0 ? prev.slice(i) : prev
    }

    if (active.length >= maxRequests) {
      hits.set(key, active)
      return {
        allowed: false,
        remaining: 0,
        retryAfterMs: Math.max(0, active[0] + windowMs - ts),
      }
    }

    active.push(ts)
    hits.set(key, active)
    return {
      allowed: true,
      remaining: Math.max(0, maxRequests - active.length),
      retryAfterMs: 0,
    }
  }

  function reset(): void {
    hits.clear()
    lastSweep = now()
  }

  function size(): number {
    return hits.size
  }

  return { consume, reset, size }
}
