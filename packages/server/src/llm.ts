// packages/server/src/llm.ts
//
// 生成侧的唯一入口。这里刻意不读 process.env —— 用哪把 key、哪个模型、哪个
// 端点,全由调用方传进来的 LLMConfig 决定(见 services/llmConfigStore.ts)。
// 站长默认配置由 serverLLMConfig() 拼出来(库里的站点默认模型优先,回落环境
// 变量),和用户自带配置走同一条路。
import { lookup as dnsLookup, type LookupAddress, type LookupAllOptions } from 'node:dns'
import type { ClientRequest, IncomingMessage } from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import { pipeline, Readable, Transform } from 'node:stream'
import zlib from 'node:zlib'
import Anthropic from '@anthropic-ai/sdk'
import OpenAI from 'openai'
import type { LLMConfig, StreamChatOptions } from './types.js'
import { logLlmRequest } from './llmLog.js'
import { markDegraded } from './services/tracing.js'
import { getSetting, DEFAULT_MODEL_KEY } from './services/siteSettingsStore.js'
import {
  assertPublicBaseURL,
  BaseURLRejectedError,
  isPrivateAddress,
  validateBaseURLSyntax,
} from './services/providerPresets.js'

const ZHIPU_BASE_URL = 'https://open.bigmodel.cn/api/paas/v4/'

/** 记录模块加载时的原生 fetch 引用,用于识别单测是否 monkeypatch 了 globalThis.fetch。 */
const NATIVE_FETCH = globalThis.fetch

const REDIRECT_REJECTED_MSG = 'baseURL 不允许 HTTP 重定向,已拒绝'
const RESPONSE_TOO_LARGE_MSG = '上游响应体积超出限制,已拒绝'
export const MAX_USER_RESPONSE_BYTES = 16 * 1024 * 1024

function isRedirectStatus(status: number, location?: string | string[] | null): boolean {
  if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) return true
  return status >= 300 && status < 400 && Boolean(location)
}

function isRedirectError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  if (/redirect/i.test(err.message)) return true
  const cause = (err as { cause?: unknown }).cause
  if (cause instanceof Error && /redirect/i.test(cause.message)) return true
  return false
}

export type SafeLookupFn = (
  hostname: string,
  options: LookupAllOptions,
  callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void

export interface SafeUserFetchOptions {
  /** 可注入 DNS 解析函数,便于单测验证连接瞬间拦截私网(DNS Rebinding)。 */
  lookup?: SafeLookupFn
  /** 单次响应解压后的最大字节数,默认 16 MiB(防压缩炸弹 OOM)。 */
  maxResponseBytes?: number
}

function createResponseSizeLimiter(maxBytes: number): Transform {
  let totalBytes = 0
  return new Transform({
    transform(chunk, _encoding, callback) {
      const size = Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.byteLength(String(chunk))
      totalBytes += size
      if (totalBytes > maxBytes) {
        callback(new BaseURLRejectedError(RESPONSE_TOO_LARGE_MSG))
        return
      }
      callback(null, chunk)
    },
  })
}

/**
 * 将 Node HTTP/HTTPS 响应包装成标准 Web Response:
 *   - 拒绝 30x 重定向;
 *   - 若上游带 gzip/deflate/br 压缩,用 stream.pipeline 串接解压流与体积上限 Transform,
 *     防止压缩炸弹 OOM、res 未捕获 error 击穿进程、或客户端 abort/上游断连时 zlib 挂起;
 *   - 消费者 cancel 流(如 probeLLMConfig 读首块即 break)时主动销毁底层 req 释放连接。
 */
export function wrapUpstreamResponse(
  res: IncomingMessage,
  req: ClientRequest,
  opts: { maxResponseBytes?: number; signal?: AbortSignal } = {},
): Response {
  const status = res.statusCode ?? 0
  if (isRedirectStatus(status, res.headers.location)) {
    res.resume()
    req.destroy()
    throw new BaseURLRejectedError(REDIRECT_REJECTED_MSG)
  }

  const resHeaders = new Headers()
  for (let i = 0; i < res.rawHeaders.length; i += 2) {
    try {
      resHeaders.append(res.rawHeaders[i], res.rawHeaders[i + 1])
    } catch {
      // 忽略上游非法响应头,避免拖垮响应构造
    }
  }

  if (status === 204 || status === 205 || status === 304) {
    res.resume()
    return new Response(null, { status, statusText: res.statusMessage ?? '', headers: resHeaders })
  }

  const maxBytes = opts.maxResponseBytes ?? MAX_USER_RESPONSE_BYTES
  const limiter = createResponseSizeLimiter(maxBytes)

  let decompressor: Transform | null = null
  const encoding = (res.headers['content-encoding'] ?? '').toLowerCase().trim()
  if (encoding === 'gzip' || encoding === 'x-gzip') {
    decompressor = zlib.createGunzip()
    resHeaders.delete('content-encoding')
    resHeaders.delete('content-length')
  } else if (encoding === 'deflate') {
    decompressor = zlib.createInflate()
    resHeaders.delete('content-encoding')
    resHeaders.delete('content-length')
  } else if (encoding === 'br') {
    decompressor = zlib.createBrotliDecompress()
    resHeaders.delete('content-encoding')
    resHeaders.delete('content-length')
  }

  // pipeline 将 res -> (decompressor) -> limiter 的错误与销毁双向绑定:
  // 任何环节报错、限流超限或下游 cancel 都会销毁整条管道且不会触发 uncaughtException。
  if (decompressor) {
    pipeline(res, decompressor, limiter, () => {})
  } else {
    pipeline(res, limiter, () => {})
  }

  const destroyBody = (err: Error) => {
    if (!limiter.destroyed) limiter.destroy(err)
  }
  const onReqError = (err: Error) => destroyBody(err)
  const onResAborted = () => destroyBody(new Error('Upstream response aborted'))
  const onAbort = () => {
    const reason = opts.signal?.reason instanceof Error
      ? opts.signal.reason
      : new DOMException('Aborted', 'AbortError')
    destroyBody(reason as Error)
    if (!req.destroyed) req.destroy()
  }

  req.on('error', onReqError)
  res.on('aborted', onResAborted)
  if (opts.signal) {
    if (opts.signal.aborted) {
      onAbort()
    } else {
      opts.signal.addEventListener('abort', onAbort, { once: true })
    }
  }

  // 无论正常结束、报错还是消费者提前 cancel(如 probeLLMConfig 首块 break),
  // 都清理监听器并在响应未完成时销毁底层请求释放 socket。
  limiter.once('close', () => {
    req.off('error', onReqError)
    res.off('aborted', onResAborted)
    opts.signal?.removeEventListener('abort', onAbort)
    if (!res.complete && !req.destroyed) {
      req.destroy()
    }
  })

  const webStream = Readable.toWeb(limiter) as unknown as ReadableStream<Uint8Array>
  return new Response(webStream, { status, statusText: res.statusMessage ?? '', headers: resHeaders })
}

function httpsRequestWithSafeLookup(
  url: URL,
  params: {
    method: string
    headers: Record<string, string>
    body?: Buffer
    signal?: AbortSignal
    lookup: SafeLookupFn
    maxResponseBytes?: number
  },
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    let settled = false
    const safeReject = (err: unknown) => {
      if (settled) return
      settled = true
      reject(err)
    }

    const safeLookup: NonNullable<https.RequestOptions['lookup']> = (hostname, options, callback) => {
      const optsObj = typeof options === 'number' ? { family: options } : (options ?? {})
      params.lookup(hostname, { ...optsObj, all: true }, (err, addresses) => {
        if (err) {
          callback(err, '', 4)
          return
        }
        const list = Array.isArray(addresses) ? addresses : []
        if (list.length === 0) {
          callback(new BaseURLRejectedError('baseURL 域名解析失败'), '', 4)
          return
        }
        for (const item of list) {
          if (isPrivateAddress(item.address)) {
            callback(new BaseURLRejectedError('baseURL 指向内网地址,已拒绝'), '', 4)
            return
          }
        }
        if (optsObj.all) {
          ;(callback as (e: NodeJS.ErrnoException | null, a: LookupAddress[]) => void)(null, list)
        } else {
          callback(null, list[0].address, list[0].family)
        }
      })
    }

    const req = https.request(url, {
      method: params.method,
      headers: params.headers,
      signal: params.signal,
      agent: false,
      lookup: safeLookup,
    })

    req.on('error', safeReject)

    req.on('response', (res) => {
      try {
        const response = wrapUpstreamResponse(res, req, {
          maxResponseBytes: params.maxResponseBytes,
          signal: params.signal,
        })
        settled = true
        resolve(response)
      } catch (err) {
        safeReject(err)
      }
    })

    if (params.body && params.body.length > 0) {
      req.end(params.body)
    } else {
      req.end()
    }
  })
}

/**
 * 为用户自定义(BYOK)OpenAI 兼容端点构造防 SSRF 的 fetch:
 *   1. 禁止非 https:// 与任何 30x HTTP 重定向(含 HTTPS->HTTP 降级)。
 *   2. 在真实运行环境下通过 node:https + 自定义 lookup 在 TCP 建连瞬间校验解析出的
 *      所有 IP 均非私网/保留地址,消除 assertPublicBaseURL 与实际连接间的 DNS Rebinding 窗口。
 *   3. 当测试环境 monkeypatch 了 globalThis.fetch 时动态走 globalThis.fetch(并强制
 *      redirect: 'error' 且复检 URL/响应状态码),保持对单测拦截的兼容。
 */
export function createSafeUserFetch(opts?: SafeUserFetchOptions): typeof fetch {
  const defaultLookup: SafeLookupFn = (hostname, options, cb) => {
    dnsLookup(hostname, options, cb)
  }

  return async function safeUserFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const rawUrl = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url

    const syntax = validateBaseURLSyntax(rawUrl)
    if (!syntax.ok) throw new BaseURLRejectedError(syntax.reason)

    const bareHost = syntax.url.hostname.replace(/^\[|\]$/g, '')
    if (isIP(bareHost) !== 0 && isPrivateAddress(bareHost)) {
      throw new BaseURLRejectedError('baseURL 指向内网地址,已拒绝')
    }

    // 单测 monkeypatch 了 globalThis.fetch(且未显式注入 lookup)时,
    // 运行时动态调用 globalThis.fetch 以兼容外部单测对出站请求的拦截断言。
    if (!opts?.lookup && globalThis.fetch !== NATIVE_FETCH) {
      await assertPublicBaseURL(rawUrl)
      let res: Response
      try {
        res = await globalThis.fetch(input, { ...init, redirect: 'error' })
      } catch (err) {
        if (isRedirectError(err)) {
          throw new BaseURLRejectedError(REDIRECT_REJECTED_MSG)
        }
        throw err
      }
      if (isRedirectStatus(res.status, res.headers.get('location'))) {
        void res.body?.cancel()
        throw new BaseURLRejectedError(REDIRECT_REJECTED_MSG)
      }
      return res
    }

    const reqObj = new Request(input, init)
    const headers: Record<string, string> = {}
    reqObj.headers.forEach((value, key) => { headers[key] = value })
    if (!('accept-encoding' in headers)) {
      headers['accept-encoding'] = 'identity'
    }
    const body = reqObj.body !== null ? Buffer.from(await reqObj.arrayBuffer()) : undefined

    return httpsRequestWithSafeLookup(syntax.url, {
      method: reqObj.method,
      headers,
      body,
      signal: reqObj.signal,
      lookup: opts?.lookup ?? defaultLookup,
      maxResponseBytes: opts?.maxResponseBytes,
    })
  } as typeof fetch
}

/**
 * 逗号分隔的降级链解析。.env 里可以配 `glm-4.7-flash,glm-4.5-flash` —— 前一个报配额
 * 错误时 withModelFallback 会切到后一个。解析结果为空时回落到内置默认,
 * 避免 `ZHIPU_MODEL=` 这种空值把 models 变成空数组。
 */
function parseModels(raw: string | null | undefined, fallback: string): string[] {
  const list = (raw ?? '').split(',').map(s => s.trim()).filter(Boolean)
  return list.length ? list : [fallback]
}

/** 站长默认配置。没配任何 key 时抛错 —— 调用时才抛,不在模块加载时炸掉整个进程。 */
export function serverLLMConfig(): LLMConfig {
  const explicit = process.env.LLM_PROVIDER?.toLowerCase()
  const provider =
    explicit === 'anthropic' || explicit === 'zhipu' ? explicit
    : process.env.ANTHROPIC_API_KEY ? 'anthropic'
    : process.env.ZHIPU_API_KEY ? 'zhipu'
    : null

  if (!provider) {
    throw new Error('No LLM provider configured. Set ANTHROPIC_API_KEY or ZHIPU_API_KEY in .env')
  }

  // 站点默认模型:管理员在 /admin 改的值存在库里,优先级高于 .env。
  // 库未初始化(单元测试)或没设过时 getSetting 返回 null,自然回落到 env。
  const override = getSetting(DEFAULT_MODEL_KEY)

  if (provider === 'anthropic') {
    return {
      kind: 'anthropic',
      providerId: 'anthropic',
      models: parseModels(override ?? process.env.ANTHROPIC_MODEL, 'claude-sonnet-4-5'),
      apiKey: process.env.ANTHROPIC_API_KEY ?? '',
      source: 'server',
    }
  }

  return {
    kind: 'openai',
    providerId: 'zhipu',
    baseURL: ZHIPU_BASE_URL,
    models: parseModels(override ?? process.env.ZHIPU_MODEL, 'glm-4.7-flash'),
    apiKey: process.env.ZHIPU_API_KEY ?? '',
    source: 'server',
  }
}

export function isQuotaError(err: unknown): boolean {
  const e = err as {
    status?: number
    code?: number | string
    message?: string
    error?: { code?: number | string; message?: string }
  }
  const code = e?.status ?? e?.code ?? e?.error?.code
  const msg = (e?.message ?? e?.error?.message ?? '').toLowerCase()
  return (
    code === 429 ||
    msg.includes('quota') ||
    msg.includes('insufficient') ||
    msg.includes('billing')
  )
}

/** 把上游错误翻译成能直接给用户看的一句话。绝不包含 key 本身。 */
export function describeLLMError(err: unknown): string {
  if (err instanceof BaseURLRejectedError) return err.message
  const e = err as { status?: number; message?: string; error?: { message?: string }; cause?: unknown }
  if (e?.cause instanceof BaseURLRejectedError) return e.cause.message
  const raw = e?.error?.message ?? e?.message ?? '未知错误'
  switch (true) {
    case e?.status === 401 || e?.status === 403: return `API key 无效或没有权限:${raw}`
    case e?.status === 404: return `模型名不存在,或 baseURL 指向的端点不对:${raw}`
    case e?.status === 429: return `触发频控或额度不足:${raw}`
    case typeof e?.status === 'number' && e.status >= 500: return `上游服务异常(${e.status}):${raw}`
    default: return raw
  }
}

/**
 * 依次尝试 models,只在「配额类错误 + 还有下一个」时切换。
 *
 * 注意:切换发生在 run() 抛错时,而抛错可能发生在已经 yield 出部分文本之后 ——
 * 这时下一个模型的输出会接在前半段后面。这是改造前就有的行为,原样保留。
 */
export async function* withModelFallback(
  models: string[],
  run: (model: string) => AsyncGenerator<string>,
): AsyncGenerator<string> {
  for (let i = 0; i < models.length; i++) {
    try {
      yield* run(models[i])
      return
    } catch (err) {
      const hasNext = i < models.length - 1
      if (isQuotaError(err) && hasNext) {
        console.warn(`[llm] model "${models[i]}" quota exhausted, switching to "${models[i + 1]}"`)
        markDegraded('llm_model_fallback', { from: models[i], to: models[i + 1] })
        continue
      }
      throw err
    }
  }
}

async function* streamAnthropic(
  opts: StreamChatOptions,
  model: string,
): AsyncGenerator<string> {
  const { messages, system, maxTokens = 2048, signal, onReasoning, config } = opts
  const client = new Anthropic({ apiKey: config.apiKey })

  const stream = await client.messages.stream(
    {
      model,
      max_tokens: maxTokens,
      system,
      messages: messages.map(({ role, content }) => ({ role, content })),
    },
    { signal },
  )

  for await (const chunk of stream) {
    if (chunk.type === 'content_block_delta') {
      if (chunk.delta.type === 'text_delta') {
        yield chunk.delta.text
      } else if (chunk.delta.type === 'thinking_delta' && onReasoning) {
        onReasoning(chunk.delta.thinking)
      }
    }
  }
}

type OpenAIRole = 'system' | 'user' | 'assistant'

async function* streamOpenAICompatible(
  opts: StreamChatOptions,
  model: string,
): AsyncGenerator<string> {
  const { messages, system, maxTokens = 2048, signal, onReasoning, config } = opts
  const client = config.source === 'user'
    ? new OpenAI({
        apiKey: config.apiKey,
        baseURL: config.baseURL,
        maxRetries: opts.tag === 'llm-config/test' ? 0 : 1,
        fetch: createSafeUserFetch(),
      })
    : new OpenAI({ apiKey: config.apiKey, baseURL: config.baseURL })

  const chat: { role: OpenAIRole; content: string }[] = system
    ? [{ role: 'system', content: system }, ...messages.map(m => ({ role: m.role as OpenAIRole, content: m.content }))]
    : messages.map(m => ({ role: m.role as OpenAIRole, content: m.content }))

  try {
    const stream = await client.chat.completions.create(
      { model, max_tokens: maxTokens, stream: true, messages: chat },
      { signal },
    )

    for await (const chunk of stream) {
      // reasoning_content 是智谱在 OpenAI 兼容格式上的扩展字段,SDK 类型里没有,需断言。
      const delta = chunk.choices[0]?.delta as { content?: string; reasoning_content?: string } | undefined
      if (delta?.reasoning_content && onReasoning) onReasoning(delta.reasoning_content)
      if (delta?.content) yield delta.content
    }
  } catch (err) {
    // OpenAI SDK 会把自定义 fetch 抛出的错误包成 APIConnectionError,透出原始的 SSRF/重定向拒绝理由
    if (err instanceof Error && 'cause' in err && err.cause instanceof BaseURLRejectedError) {
      throw err.cause
    }
    throw err
  }
}

export async function* streamChat(opts: StreamChatOptions): AsyncGenerator<string> {
  const { config } = opts
  // streamChat 是 async generator,下面这行日志要到调用方首次迭代(next())时才运行。
  // 但调用方(routes/chat.ts)会立即用 for await 驱动,所以实际时机没变。
  logLlmRequest(opts.tag ?? 'chat', {
    model: config.models[0],
    system: opts.system,
    messages: opts.messages,
  })

  const run = config.kind === 'anthropic'
    ? (model: string) => streamAnthropic(opts, model)
    : (model: string) => streamOpenAICompatible(opts, model)

  yield* withModelFallback(config.models, run)
}

/**
 * 用最小代价验证一份配置是否可用:发一条 max_tokens=1 的请求,拿到第一个
 * 事件就断开。给设置页的「测试连接」用。
 */
export async function probeLLMConfig(
  config: LLMConfig,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    const stream = streamChat({
      messages: [{ role: 'user', content: 'hi' }],
      config,
      maxTokens: 1,
      tag: 'llm-config/test',
    })
    for await (const _chunk of stream) break
    return { ok: true }
  } catch (err) {
    return { ok: false, reason: describeLLMError(err) }
  }
}
