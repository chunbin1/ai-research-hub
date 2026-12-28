import { test } from 'node:test'
import assert from 'node:assert/strict'
import { throttledCompletion, isRetryable, currentIntervalMs } from './llmThrottle.ts'

test('throttledCompletion 超时时中止 AbortSignal 并触发退避', async () => {
  const before = currentIntervalMs()
  let receivedSignal: AbortSignal | undefined
  await assert.rejects(
    () => throttledCompletion((signal) => {
      receivedSignal = signal
      return new Promise(() => {
        // 永不 resolve，模拟上游挂起
      })
    }, 30),
    (err: unknown) => err instanceof Error && err.name === 'TimeoutError' && isRetryable(err),
  )
  assert.ok(receivedSignal, '应传入 AbortSignal')
  assert.equal(receivedSignal.aborted, true, '超时后应立即 abort')
  assert.ok(currentIntervalMs() > before, '超时应按限流退避，增大调用间隔')
})
