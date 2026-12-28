// packages/server/src/routes/chat.ts
import type { FastifyPluginAsync } from 'fastify'
import { describeRoute } from '../openapi/doc.js'
import { streamChat, serverLLMConfig, describeLLMError } from '../llm.js'
import { resolveLLMConfig, LLMConfigDecryptError } from '../services/llmConfigStore.js'
import { assertPublicBaseURL, getPreset, BaseURLRejectedError } from '../services/providerPresets.js'
import { searchChunks, isDocVectorAvailable } from '../services/documentVector.js'
import { searchBm25 } from '../services/chunkFts.js'
import { hybridRetrieve } from '../services/retrieval.js'
import { getIndexState, planRetrieval } from '../services/indexState.js'
import { RAG } from '../services/ragConfig.js'
import { getDb } from '../services/db.js'
import { getDocument, readVersionMarkdown } from '../services/documentStore.js'
import { getVersion, latestVersion } from '../services/versionStore.js'
import { runInTrace, withSpan, spanInput, spanOutput, spanMeta, markDegraded } from '../services/tracing.js'
import { requireUser } from './auth.js'
import { tryReserveMessage, refundMessage, MESSAGE_LIMIT } from '../services/userStore.js'
import { tryReserveGlobal, refundGlobal, GLOBAL_LIMIT } from '../services/usageStore.js'
import { appendMessage, getMessages } from '../services/chatStore.js'
import { createRateLimiter } from '../services/rateLimiter.js'
import { buildSystemPrompt } from '../services/ragPrompt.js'
import { marketAppendixForMarkdown } from '../services/marketContext.js'
import { analyzeCitations } from '../services/citationMetrics.js'
import type { LLMMessage, DocumentChunk } from '../types.js'

const MAX_DOC_ID_LENGTH = 128
const MAX_MESSAGE_LENGTH = 4000
const CHAT_RATE_WINDOW_MS = 60_000
const CHAT_RATE_MAX = 12

interface StreamBody {
  docId: string
  message: string
  /** 针对哪个版本提问;不传就是最新版 */
  version?: number
}

type SSE =
  | { sources: Array<{ section_title: string; section_slug: string; chunk_index: number }> }
  | { text: string }
  | { done: true }
  | { error: string; code?: string }

function estimateTokens(text: string): number {
  return Math.ceil((text || '').length / 3)
}

export const chatRoutes: FastifyPluginAsync = async (app) => {
  const streamLimiter = createRateLimiter({
    windowMs: CHAT_RATE_WINDOW_MS,
    maxRequests: CHAT_RATE_MAX,
  })

  app.get('/chat/health', describeRoute(
    ['chat'],
    '问答服务健康检查',
    '公开。返回 `{ status: "ok", provider }`。provider 是当前服务端模型供应商标识，不含密钥。',
  ), async () => ({ status: 'ok', provider: serverLLMConfig().providerId }))

  app.get<{ Querystring: { docId?: string } }>('/chat/messages', describeRoute(
    ['chat'],
    '读取某篇研报的提问记录',
    '需要登录 Cookie。查询参数 docId 必填，否则 400 `{ error: "docId is required" }`。未登录 401。返回 `{ messages }`，只含当前用户在这篇研报下的历史。',
  ), async (request, reply) => {
    const user = requireUser(request, reply)
    if (!user) return
    const docId = request.query.docId
    if (typeof docId !== 'string' || !docId.trim()) return reply.status(400).send({ error: 'docId is required' })
    if (docId.length > MAX_DOC_ID_LENGTH) return reply.status(400).send({ error: 'invalid_input', message: 'docId 长度不能超过 128 字符' })
    const messages = getMessages(user.id, docId).map(r => ({
      role: r.role,
      content: r.content,
      sources: r.sources_json ? JSON.parse(r.sources_json) : undefined,
      version: r.version ?? undefined,
    }))
    return { messages }
  })

  app.post<{ Body: StreamBody }>('/chat/stream', async (request, reply) => {
    const rawBody = (request.body && typeof request.body === 'object' ? request.body : {}) as Record<string, unknown>
    const docId = rawBody.docId
    const message = rawBody.message
    const askedVersion = rawBody.version

    if (typeof docId !== 'string' || !docId.trim()) {
      return reply.status(400).send({ error: 'docId is required' })
    }
    if (docId.length > MAX_DOC_ID_LENGTH) {
      return reply.status(400).send({ error: 'invalid_input', message: 'docId 长度不能超过 128 字符' })
    }
    if (typeof message !== 'string' || !message.trim()) {
      return reply.status(400).send({ error: 'message is required' })
    }
    if (message.length > MAX_MESSAGE_LENGTH) {
      return reply.status(400).send({ error: 'message_too_long', message: '问题长度不能超过 4000 字' })
    }
    if (
      askedVersion !== undefined &&
      (typeof askedVersion !== 'number' || !Number.isInteger(askedVersion) || askedVersion < 1)
    ) {
      return reply.status(400).send({ error: 'invalid_input', message: 'version 必须为正整数' })
    }

    const user = requireUser(request, reply)
    if (!user) return

    // 所有已登录用户(含 BYOK)均受频控保护,防止免配额刷爆站长 Embedding API 与 SQLite。
    // 在扣减 tryReserveMessage 之前拦截。
    if (!streamLimiter.consume(user.id).allowed) {
      return reply.status(429).send({ error: 'rate_limited', message: '提问过于频繁,请稍后再试' })
    }

    if (!getDocument(docId)) return reply.status(404).send({ error: 'document not found' })
    const version = askedVersion ?? latestVersion(getDb(), docId) ?? 1
    if (askedVersion !== undefined && !getVersion(getDb(), docId, askedVersion)) {
      return reply.status(404).send({ error: 'version not found' })
    }

    // 必须在限次预留之前拿到 config —— 自带 key 的请求根本不该占额度。
    let config
    try {
      config = resolveLLMConfig(user)
    } catch (err) {
      if (err instanceof LLMConfigDecryptError) {
        return reply.status(400).send({ error: 'llm_config_invalid', message: err.message })
      }
      throw err
    }

    // 每次调用前复检 baseURL —— 防 DNS rebinding(保存时解析到公网、调用时解析到内网)。
    // 只对用户自填的 custom baseURL 复检:预置 provider 的端点是本仓库源码里的
    // 编译期常量,攻击者没有可 rebind 的对象,复检只会白付一次 DNS 并把偶发的
    // 解析抖动误报成「用户的 baseURL 有问题」。
    if (config.source === 'user' && config.baseURL && getPreset(config.providerId)?.custom) {
      try {
        await assertPublicBaseURL(config.baseURL)
      } catch (err) {
        if (err instanceof BaseURLRejectedError) {
          return reply.status(400).send({ error: 'invalid_base_url', message: err.message })
        }
        throw err
      }
    }

    // 自带 key 花的是用户自己的钱,不计任何额度。
    const metered = config.source === 'server' && user.is_admin !== 1
    if (metered) {
      if (!tryReserveMessage(user.id)) {
        return reply.status(403).send({ error: 'message_limit_reached', scope: 'user', limit: MESSAGE_LIMIT })
      }
      if (!tryReserveGlobal()) {
        refundMessage(user.id)
        return reply.status(403).send({ error: 'message_limit_reached', scope: 'global', limit: GLOBAL_LIMIT })
      }
    }

    const ac = new AbortController()
    // Node.js 16+ 的 POST 请求体读完后 request.raw 会立刻触发 'close',此时客户端并未断开;
    // 监听 reply.raw 的 'close'(仅当响应尚未 writableEnded 时视为客户端主动断连)及
    // request.raw 的 'aborted',才能准确捕获客户端提前断开而不误杀正常请求。
    const onClientClose = () => {
      if (!reply.raw.writableEnded) ac.abort()
    }
    const onRequestAborted = () => {
      if (!reply.raw.writableEnded) ac.abort()
    }
    reply.raw.on('close', onClientClose)
    request.raw.on('aborted', onRequestAborted)

    try {
      await runInTrace({ route: '/chat/stream', userId: user.id }, async () => {
        // 1) 检索
        const chunks: DocumentChunk[] = await withSpan('doc_retrieval', async () => {
          spanInput(message)
          const db = getDb()
          // 两路索引各自属于哪一代切块,决定了这次能不能融合:代次错位时按
          // chunk_index 对齐会把两段不同的文字当成同一块,静默返回错块。
          // 每个版本各有一代索引,按所查版本的代次过滤两路。
          const plan = planRetrieval(getIndexState(db, docId, version))
          const { chunks: found, meta } = await hybridRetrieve(message, docId, {
            // 向量库不可用时这一路返回空而不是抛错 —— 那是「没配置」,
            // 不是「出故障」,不该被记成降级。
            vectorSearch: (q, d) =>
              isDocVectorAvailable() ? searchChunks(q, d, RAG.poolSize, plan.gen) : Promise.resolve([]),
            keywordSearch: (q, d, limit) => searchBm25(db, d, q, limit, plan.gen),
          }, { k: RAG.rrfK, restrict: plan.restrict })

          // both_empty 沿用历史名字 doc_retrieval_empty,保持与旧 trace 可比。
          if (meta.degraded === 'both_empty') markDegraded('doc_retrieval_empty')
          else if (meta.degraded) markDegraded(`doc_retrieval_${meta.degraded}`)

          spanMeta('version', version)
          spanMeta('gen', plan.gen ?? 'legacy')
          spanMeta('kept', found.length)
          spanMeta('retrieval', meta)
          spanMeta('sections', found.map(c => c.section_title))
          spanOutput(found.map(c => `[§${c.section_title}] ${c.content}`).join('\n\n'))
          return found
        })

        if (ac.signal.aborted) {
          reply.hijack()
          try { reply.raw.end() } catch { /* already ended */ }
          return
        }

        // 写 SSE 响应头前必须先 hijack,防止 Fastify 在 handler 结束后重复写响应。
        reply.hijack()
        reply.raw.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        })
        const send = (p: SSE) => { try { reply.raw.write(`data: ${JSON.stringify(p)}\n\n`) } catch { /* client gone */ } }

        // 来源(去重章节)
        const seen = new Set<string>()
        const sources = chunks
          .filter(c => (seen.has(c.section_slug) ? false : (seen.add(c.section_slug), true)))
          .map(c => ({ section_title: c.section_title, section_slug: c.section_slug, chunk_index: c.chunk_index }))
        send({ sources })

        // 2) 组装 prompt
        const system = await withSpan('prompt_assembly', async () => {
          const market = marketAppendixForMarkdown(readVersionMarkdown(docId, version) ?? '')
          const finalSystem = buildSystemPrompt(chunks, market)
          spanMeta('chunkCount', chunks.length)
          spanMeta('marketChars', market.length)
          spanMeta('finalTokens', estimateTokens(finalSystem))
          return finalSystem
        })

        const messages: LLMMessage[] = [{ role: 'user', content: message }]

        // 3) 生成
        await withSpan('llm_generation', async () => {
          spanMeta('provider', config.providerId)
          spanMeta('llmSource', config.source)
          spanMeta('model', config.models[0])
          const t0 = performance.now()
          let firstAt = 0
          let out = ''
          try {
            const stream = streamChat({ messages, system, tag: 'chat/stream', config, signal: ac.signal })
            for await (const text of stream) {
              if (ac.signal.aborted) break
              if (!firstAt) { firstAt = performance.now(); spanMeta('ttfbMs', Math.round(firstAt - t0)) }
              out += text
              send({ text })
            }
            if (ac.signal.aborted) {
              // 客户端主动断连:不落库半截记录,也不抛去退费(公共配额不退还)
              spanMeta('aborted', true)
              return
            }
            spanMeta('outputTokens', estimateTokens(out))
            // 引用覆盖率:塞了几块 vs 模型点名用了几块。纯字符串统计,不额外调用任何 API。
            spanMeta('citation', analyzeCitations(out, chunks))
            spanOutput(out)
            // 生成成功后再将用户问题与助手回复一并落库,避免上游失败退费时往 chat_messages 塞垃圾记录。
            appendMessage(user.id, docId, { role: 'user', content: message, version })
            appendMessage(user.id, docId, { role: 'assistant', content: out, sources, version })
            send({ done: true })
          } catch (err) {
            if (!ac.signal.aborted) {
              app.log.error(err)
              if (config.source === 'user') {
                send({ error: describeLLMError(err), code: 'user_llm_failed' })
              } else {
                send({ error: err instanceof Error ? err.message : 'Unknown error' })
              }
            }
            throw err   // 让 withSpan 记为 error 状态
          } finally {
            try { reply.raw.end() } catch { /* already ended */ }
          }
        })
      })
    } catch (err) {
      // 生成链路任一步失败:仅在非客户端主动断连时退还本次预留的配额,
      // 防止借「发请求后立刻断连」白嫖上游 token 且不扣配额。
      // 条件必须与上面 `metered` 完全一致 —— 否则自带 key 的用户每失败一次
      // 就会 refundGlobal() 一次,把全站计数白白减掉。
      if (metered && !ac.signal.aborted) {
        refundMessage(user.id)
        refundGlobal()
      }
      if (!reply.raw.headersSent && !ac.signal.aborted) {
        app.log.error(err)
        return reply.status(500).send({ error: 'internal_error' })
      }
    } finally {
      reply.raw.off('close', onClientClose)
      request.raw.off('aborted', onRequestAborted)
    }
  })
}
