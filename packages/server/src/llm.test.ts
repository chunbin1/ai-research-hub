import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import zlib from 'node:zlib'
import {
  withModelFallback,
  isQuotaError,
  describeLLMError,
  serverLLMConfig,
  createSafeUserFetch,
  probeLLMConfig,
  wrapUpstreamResponse,
} from './llm.ts'
import { BaseURLRejectedError } from './services/providerPresets.ts'
import Database from 'better-sqlite3'
import { initSiteSettingsTable, setSetting, deleteSetting, DEFAULT_MODEL_KEY } from './services/siteSettingsStore.ts'

/** 造一个带 status 的错误,模拟 SDK 抛出的 HTTP 错误 */
function httpError(status: number, message = 'boom'): Error {
  return Object.assign(new Error(message), { status })
}

async function collect(gen: AsyncGenerator<string>): Promise<string> {
  let out = ''
  for await (const chunk of gen) out += chunk
  return out
}

async function* yields(...chunks: string[]): AsyncGenerator<string> {
  for (const c of chunks) yield c
}

async function* throws(err: Error): AsyncGenerator<string> {
  throw err
  yield '' // 让它成为 generator
}

test('isQuotaError:429 / quota / insufficient / billing 都算配额错误', () => {
  assert.equal(isQuotaError(httpError(429)), true)
  assert.equal(isQuotaError(new Error('Insufficient balance')), true)
  assert.equal(isQuotaError(new Error('quota exceeded')), true)
  assert.equal(isQuotaError(new Error('billing not active')), true)
  assert.equal(isQuotaError(httpError(401)), false)
  assert.equal(isQuotaError(new Error('model not found')), false)
})

test('withModelFallback:第一个模型正常时直接返回,不碰后面的', async () => {
  const tried: string[] = []
  const out = await collect(withModelFallback(['a', 'b'], m => { tried.push(m); return yields('hello') }))
  assert.equal(out, 'hello')
  assert.deepEqual(tried, ['a'])
})

test('withModelFallback:第一个模型配额耗尽时切到第二个', async () => {
  const tried: string[] = []
  const out = await collect(withModelFallback(['a', 'b'], m => {
    tried.push(m)
    return m === 'a' ? throws(httpError(429)) : yields('from-b')
  }))
  assert.equal(out, 'from-b')
  assert.deepEqual(tried, ['a', 'b'])
})

test('withModelFallback:非配额错误直接抛,不 fallback', async () => {
  const tried: string[] = []
  await assert.rejects(
    () => collect(withModelFallback(['a', 'b'], m => { tried.push(m); return throws(httpError(401)) })),
    /boom/,
  )
  assert.deepEqual(tried, ['a'])
})

test('withModelFallback:单模型(用户配置)遇配额错误直接抛,没有可切的下一个', async () => {
  const tried: string[] = []
  await assert.rejects(
    () => collect(withModelFallback(['only'], m => { tried.push(m); return throws(httpError(429)) })),
    /boom/,
  )
  assert.deepEqual(tried, ['only'])
})

test('withModelFallback:最后一个模型也配额耗尽时抛出', async () => {
  await assert.rejects(
    () => collect(withModelFallback(['a', 'b'], () => throws(httpError(429)))),
    /boom/,
  )
})

test('describeLLMError:按状态码给出可读原因', () => {
  assert.match(describeLLMError(httpError(401)), /key/)
  assert.match(describeLLMError(httpError(403)), /key/)
  assert.match(describeLLMError(httpError(404)), /模型/)
  assert.match(describeLLMError(httpError(429)), /频控|额度/)
  assert.match(describeLLMError(httpError(500)), /上游/)
  assert.equal(describeLLMError(new Error('随便什么错')), '随便什么错')
})

test('serverLLMConfig:按 env 决定 provider,source 恒为 server', () => {
  const snapshot = { ...process.env }
  try {
    delete process.env.LLM_PROVIDER
    delete process.env.ANTHROPIC_API_KEY
    process.env.ZHIPU_API_KEY = 'zk'
    process.env.ZHIPU_MODEL = 'glm-a, glm-b'
    const zhipu = serverLLMConfig()
    assert.equal(zhipu.kind, 'openai')
    assert.equal(zhipu.providerId, 'zhipu')
    assert.equal(zhipu.source, 'server')
    assert.deepEqual(zhipu.models, ['glm-a', 'glm-b'])

    process.env.ANTHROPIC_API_KEY = 'ak'
    process.env.LLM_PROVIDER = 'anthropic'
    const anthropic = serverLLMConfig()
    assert.equal(anthropic.kind, 'anthropic')
    assert.equal(anthropic.models.length, 1)

    delete process.env.LLM_PROVIDER
    delete process.env.ANTHROPIC_API_KEY
    delete process.env.ZHIPU_API_KEY
    assert.throws(() => serverLLMConfig(), /No LLM provider configured/)
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in snapshot)) delete process.env[k]
    Object.assign(process.env, snapshot)
  }
})

// serverLLMConfig 的模型来源优先级。
// 注:node:test 每个测试文件跑在独立子进程里,这里对 process.env 和模块级
// _db 的改动不会串到别的测试文件。
function siteDb() {
  initSiteSettingsTable(new Database(':memory:'))
  process.env.ZHIPU_API_KEY = 'server-key'
  delete process.env.ANTHROPIC_API_KEY
  delete process.env.LLM_PROVIDER
}

test('serverLLMConfig:库里没有 override 时用 .env 的 ZHIPU_MODEL', () => {
  siteDb()
  deleteSetting(DEFAULT_MODEL_KEY)
  process.env.ZHIPU_MODEL = 'glm-4.7'
  assert.deepEqual(serverLLMConfig().models, ['glm-4.7'])
})

test('serverLLMConfig:.env 里的逗号降级链解析成多个模型', () => {
  siteDb()
  deleteSetting(DEFAULT_MODEL_KEY)
  process.env.ZHIPU_MODEL = 'glm-4.7, glm-4-flash'
  assert.deepEqual(serverLLMConfig().models, ['glm-4.7', 'glm-4-flash'])
})

test('serverLLMConfig:库里有 override 时优先于 .env', () => {
  siteDb()
  process.env.ZHIPU_MODEL = 'glm-4.7'
  setSetting(DEFAULT_MODEL_KEY, 'glm-4.7-flash')
  assert.deepEqual(serverLLMConfig().models, ['glm-4.7-flash'])
})

test('serverLLMConfig:override 是单个模型名时降级链只剩它自己', () => {
  siteDb()
  process.env.ZHIPU_MODEL = 'glm-4.7,glm-4-flash'
  setSetting(DEFAULT_MODEL_KEY, 'glm-4.7-flash')
  assert.deepEqual(serverLLMConfig().models, ['glm-4.7-flash'])
})

test('serverLLMConfig:ZHIPU_MODEL 是空串时回落到内置默认,不是空数组', () => {
  siteDb()
  deleteSetting(DEFAULT_MODEL_KEY)
  process.env.ZHIPU_MODEL = ''
  assert.deepEqual(serverLLMConfig().models, ['glm-4.7-flash'])
})

test('serverLLMConfig:anthropic 分支同样吃 override', () => {
  initSiteSettingsTable(new Database(':memory:'))
  process.env.ANTHROPIC_API_KEY = 'sk-ant'
  process.env.LLM_PROVIDER = 'anthropic'
  process.env.ANTHROPIC_MODEL = 'claude-sonnet-4-5'
  setSetting(DEFAULT_MODEL_KEY, 'claude-haiku-4-5-20251001')
  const cfg = serverLLMConfig()
  assert.equal(cfg.kind, 'anthropic')
  assert.deepEqual(cfg.models, ['claude-haiku-4-5-20251001'])
  delete process.env.ANTHROPIC_API_KEY
  delete process.env.LLM_PROVIDER
})

test('createSafeUserFetch:拒绝 http:// 与字面量私网 IP', async () => {
  const safeFetch = createSafeUserFetch()
  await assert.rejects(() => safeFetch('http://8.8.8.8/v1/chat/completions'), BaseURLRejectedError)
  await assert.rejects(() => safeFetch('https://127.0.0.1/v1/chat/completions'), BaseURLRejectedError)
  await assert.rejects(() => safeFetch('https://100.100.100.200/latest'), BaseURLRejectedError)
  await assert.rejects(() => safeFetch('https://[::1]/v1/chat/completions'), BaseURLRejectedError)
})

test('createSafeUserFetch:连接瞬间 DNS Rebinding 返回内网 IP 时立即拒绝(无 TOCTOU 窗口)', async () => {
  const safeFetchPrivate = createSafeUserFetch({
    lookup: (_host, _opts, cb) => {
      cb(null, [{ address: '127.0.0.1', family: 4 }])
    },
  })
  await assert.rejects(
    () => safeFetchPrivate('https://rebind.example.test/v1/chat/completions', { method: 'POST' }),
    (err: unknown) => err instanceof BaseURLRejectedError && /内网/.test(err.message),
  )

  // 混合返回公网 + 内网 IP 时同样拒绝
  const safeFetchMixed = createSafeUserFetch({
    lookup: (_host, _opts, cb) => {
      cb(null, [
        { address: '1.1.1.1', family: 4 },
        { address: '100.100.100.200', family: 4 },
      ])
    },
  })
  await assert.rejects(
    () => safeFetchMixed('https://rebind-mixed.example.test/v1/chat/completions', { method: 'POST' }),
    BaseURLRejectedError,
  )
})

test('createSafeUserFetch & probeLLMConfig:拒绝 30x 重定向 SSRF,且测试探测不重试', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  let seenRedirect: RequestRedirect | undefined
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls++
    seenRedirect = init?.redirect
    return new Response(null, {
      status: 302,
      headers: { location: 'http://169.254.169.254/latest/meta-data/' },
    })
  }) as typeof fetch

  try {
    const result = await probeLLMConfig({
      kind: 'openai',
      providerId: 'custom',
      baseURL: 'https://8.8.8.8/v1',
      models: ['test-model'],
      apiKey: 'sk-test-secret',
      source: 'user',
    })
    assert.equal(result.ok, false)
    if (!result.ok) {
      assert.match(result.reason, /重定向/)
    }
    assert.equal(seenRedirect, 'error')
    assert.equal(calls, 1, 'llm-config/test 应传 maxRetries: 0,不重复打上游')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('createSafeUserFetch:原生 fetch 因 redirect: error 抛 TypeError 时翻译为清晰拒绝错误', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') })
  }) as typeof fetch

  try {
    const safeFetch = createSafeUserFetch()
    await assert.rejects(
      () => safeFetch('https://8.8.8.8/v1/chat/completions'),
      (err: unknown) => err instanceof BaseURLRejectedError && /重定向/.test(err.message),
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('describeLLMError:透出 BaseURLRejectedError 及 cause 中的拒绝原因', () => {
  const direct = new BaseURLRejectedError('baseURL 不允许 HTTP 重定向,已拒绝')
  assert.equal(describeLLMError(direct), 'baseURL 不允许 HTTP 重定向,已拒绝')
  const wrapped = Object.assign(new Error('Connection error.'), { cause: direct })
  assert.equal(describeLLMError(wrapped), 'baseURL 不允许 HTTP 重定向,已拒绝')
})

/** 启动本地临时 HTTP 服务,把真实 IncomingMessage/ClientRequest 交给 wrapUpstreamResponse 做端到端流生命周期测试 */
async function withLocalUpstream(
  handler: http.RequestListener,
  run: (port: number) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  try {
    await run(addr.port)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

function requestWrapped(
  port: number,
  opts: { maxResponseBytes?: number; signal?: AbortSignal } = {},
): Promise<{ req: http.ClientRequest; response: Response }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/', method: 'GET', agent: false })
    req.on('error', reject)
    req.on('response', (res) => {
      try {
        const response = wrapUpstreamResponse(res, req, opts)
        resolve({ req, response })
      } catch (err) {
        reject(err)
      }
    })
    req.end()
  })
}

test('wrapUpstreamResponse:gzip 正常响应解压还原并剥离 content-encoding', async () => {
  const payload = 'hello gzipped stream 研报内容'
  await withLocalUpstream((_req, res) => {
    const gz = zlib.gzipSync(Buffer.from(payload, 'utf8'))
    res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' })
    res.end(gz)
  }, async (port) => {
    const { response } = await requestWrapped(port, { maxResponseBytes: 1024 })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-encoding'), null)
    assert.equal(await response.text(), payload)
  })
})

test('wrapUpstreamResponse:gzip 压缩炸弹超过体积上限时安全抛错并销毁底层请求(防 OOM)', async () => {
  // 200 KiB 零字节 gzip 后仅几百字节,远超 maxResponseBytes=4096 限制
  const bomb = zlib.gzipSync(Buffer.alloc(200 * 1024, 0x41))
  await withLocalUpstream((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
    res.end(bomb)
  }, async (port) => {
    const { req, response } = await requestWrapped(port, { maxResponseBytes: 4096 })
    await assert.rejects(
      () => response.text(),
      (err: unknown) => err instanceof BaseURLRejectedError && /体积超出限制/.test(err.message),
    )
    assert.equal(req.destroyed, true, '超限中止后应立即销毁底层请求')
  })
})

test('wrapUpstreamResponse:gzip 流中途遭遇上游 TCP 断连时迅速报错,不挂起不击穿进程', async () => {
  await withLocalUpstream((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' })
    const gz = zlib.createGzip()
    gz.pipe(res)
    gz.write('data: {"choices":[{"delta":{"content":"part1"}}]}\n\n')
    gz.flush(() => {
      // 不调用 gz.end(),直接强拆 TCP 连接模拟上游崩溃/ECONNRESET
      res.socket?.destroy()
    })
  }, async (port) => {
    const { response } = await requestWrapped(port)
    await assert.rejects(
      () => response.text(),
      (err: unknown) => err instanceof Error,
    )
  })
})

test('wrapUpstreamResponse:gzip 流中途触发 AbortSignal 时立即中止流并销毁底层请求', async () => {
  let serverRes: http.ServerResponse | null = null
  await withLocalUpstream((_req, res) => {
    serverRes = res
    res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' })
    const gz = zlib.createGzip()
    gz.pipe(res)
    gz.write('data: first-chunk\n\n')
    gz.flush()
    // 故意保持长连接不结束,等待客户端主动 abort
  }, async (port) => {
    const ac = new AbortController()
    const { req, response } = await requestWrapped(port, { signal: ac.signal })
    const reader = response.body!.getReader()
    const first = await reader.read()
    assert.equal(first.done, false)

    // 读取首块后主动 abort,下一次 read 必须迅速 reject 而不是永久挂起
    ac.abort(new DOMException('client gone', 'AbortError'))
    await assert.rejects(() => reader.read())
    assert.equal(req.destroyed, true)
    serverRes?.destroy()
  })
})

test('wrapUpstreamResponse:消费者提前 cancel 流(如 probeLLMConfig 首块 break)时销毁底层 req 释放连接', async () => {
  let serverClosed = false
  let serverRes: http.ServerResponse | null = null
  await withLocalUpstream((_req, res) => {
    serverRes = res
    res.on('close', () => { serverClosed = true })
    res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' })
    const gz = zlib.createGzip()
    gz.pipe(res)
    gz.write('data: chunk-1\n\n')
    gz.flush()
  }, async (port) => {
    const { req, response } = await requestWrapped(port)
    const reader = response.body!.getReader()
    const first = await reader.read()
    assert.equal(first.done, false)

    await reader.cancel()
    await new Promise(r => setTimeout(r, 30))
    assert.equal(req.destroyed, true, 'webStream cancel 后必须销毁底层 ClientRequest')
    assert.equal(serverClosed, true, '底层连接关闭后服务端应收到 close')
    serverRes?.destroy()
  })
})
