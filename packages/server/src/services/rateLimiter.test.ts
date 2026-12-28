import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRateLimiter } from './rateLimiter.ts'

test('滑动窗口内允许上限次数,超限拒绝并返回 retryAfterMs', () => {
  let now = 1_000
  const limiter = createRateLimiter({ windowMs: 60_000, maxRequests: 3, now: () => now })

  assert.deepEqual(limiter.consume('u1'), { allowed: true, remaining: 2, retryAfterMs: 0 })
  now += 10_000
  assert.deepEqual(limiter.consume('u1'), { allowed: true, remaining: 1, retryAfterMs: 0 })
  now += 10_000
  assert.deepEqual(limiter.consume('u1'), { allowed: true, remaining: 0, retryAfterMs: 0 })

  const blocked = limiter.consume('u1')
  assert.equal(blocked.allowed, false)
  assert.equal(blocked.remaining, 0)
  // 最早一条在 t=1000,窗口 60000 -> 到 t=61000 解封;当前 t=21000 -> 还需 40000ms
  assert.equal(blocked.retryAfterMs, 40_000)

  // 时间推进至最早一条滑出窗口后恢复放行
  now = 61_001
  assert.equal(limiter.consume('u1').allowed, true)
})

test('不同 key 互不干扰', () => {
  let now = 0
  const limiter = createRateLimiter({ windowMs: 10_000, maxRequests: 1, now: () => now })
  assert.equal(limiter.consume('u1').allowed, true)
  assert.equal(limiter.consume('u1').allowed, false)
  assert.equal(limiter.consume('u2').allowed, true)
})

test('过期 key 自动清理,防止内存泄漏', () => {
  let now = 0
  const limiter = createRateLimiter({
    windowMs: 10_000,
    maxRequests: 2,
    now: () => now,
    cleanupIntervalMs: 10_000,
  })

  limiter.consume('stale-1')
  limiter.consume('stale-2')
  limiter.consume('stale-3')
  assert.equal(limiter.size(), 3)

  // 超过窗口后任意新请求触发清理,旧 key 全部删除
  now = 20_000
  limiter.consume('active-1')
  assert.equal(limiter.size(), 1)
})
