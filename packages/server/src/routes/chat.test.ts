// packages/server/src/routes/chat.test.ts
//
// /api/chat/stream 的输入校验、滑动窗口频控、SSE hijack/断连生命周期、
// Trace userId 归属、延迟落库与配额退还边界测试。
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fastify from 'fastify'
import cookie from '@fastify/cookie'

// 在动态 import 服务模块前设置内存数据库与关闭 AUTH_DISABLED
process.env.DB_PATH = ':memory:'
delete process.env.AUTH_DISABLED
process.env.LLM_KEY_SECRET = 'b'.repeat(64)
process.env.ZHIPU_API_KEY = 'server-test-key'
process.env.ZHIPU_MODEL = 'glm-test'
delete process.env.ANTHROPIC_API_KEY
delete process.env.LLM_PROVIDER

const { initDb } = await import('../services/db.ts')
const { initDocumentTable } = await import('../services/documentStore.ts')
const { initChunkFtsTable } = await import('../services/chunkFts.ts')
const { initIndexStateTable } = await import('../services/indexState.ts')
const { initTraceTables, listTraces } = await import('../services/traceStore.ts')
const { initUserTables, upsertGithubUser, getUserById } = await import('../services/userStore.ts')
const { initUsageTable, getGlobalCount } = await import('../services/usageStore.ts')
const { initChatTable, getMessages } = await import('../services/chatStore.ts')
const { initLLMConfigTable, upsertConfig } = await import('../services/llmConfigStore.ts')
const { initSiteSettingsTable } = await import('../services/siteSettingsStore.ts')
const { chatRoutes } = await import('./chat.ts')

const db = initDb()

function resetDb() {
  db.exec(`
    DROP TABLE IF EXISTS trace_spans;
    DROP TABLE IF EXISTS traces;
    DROP TABLE IF EXISTS chat_messages;
    DROP TABLE IF EXISTS user_llm_configs;
    DROP TABLE IF EXISTS users;
    DROP TABLE IF EXISTS usage;
    DROP TABLE IF EXISTS document_versions;
    DROP TABLE IF EXISTS documents;
    DROP TABLE IF EXISTS chunk_fts;
    DROP TABLE IF EXISTS doc_index_state;
    DROP TABLE IF EXISTS site_settings;
  `)
  initDocumentTable(db)
  initChunkFtsTable(db)
  initIndexStateTable(db)
  initTraceTables(db)
  initUserTables(db)
  initUsageTable(db)
  initChatTable(db)
  initLLMConfigTable(db)
  initSiteSettingsTable(db)
}

function seedDoc(docId = 'doc-1') {
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO documents (id, filename, size_bytes, chunk_count, created_at, kind)
     VALUES (?, '测试研报', 100, 1, ?, 'company')`,
  ).run(docId, now)
  db.prepare(
    `INSERT INTO document_versions (doc_id, version, filename, size_bytes, chunk_count, note, created_at)
     VALUES (?, 1, '测试研报', 100, 1, NULL, ?)`,
  ).run(docId, now)
}

async function freshApp() {
  resetDb()
  seedDoc('doc-1')
  const app = fastify({ logger: false })
  await app.register(cookie, { secret: 'chat-test-secret' })
  await app.register(chatRoutes, { prefix: '/api' })
  await app.ready()
  return app
}

function loginCookie(app: ReturnType<typeof fastify>, githubId: number, username = 'tester') {
  const user = upsertGithubUser({ githubId, username, avatarUrl: null })
  const signed = app.signCookie(`${user.id}.${Date.now() + 60_000}.${user.session_version ?? 0}`)
  return { user, cookie: signed }
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const content of chunks) {
        const line = `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`
        controller.enqueue(encoder.encode(line))
      }
      controller.enqueue(encoder.encode('data: [DONE]\n\n'))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

describe('chat routes security & lifecycle', { concurrency: false }, () => {
  test('输入校验:非字符串、超长 message(>4000)、超长 docId(>128)、非法 version 一律 400', async () => {
    const app = await freshApp()
    const { cookie: uid } = loginCookie(app, 1)

    // 非字符串 docId / message 不抛 TypeError 500
    for (const payload of [
      { docId: 123, message: 'hi' },
      { docId: ['doc-1'], message: 'hi' },
      { docId: 'doc-1', message: 123 },
      { docId: 'doc-1', message: { text: 'hi' } },
      { docId: 'doc-1', message: '   ' },
      { docId: 'a'.repeat(129), message: 'hi' },
      { docId: 'doc-1', message: 'hi', version: 0 },
      { docId: 'doc-1', message: 'hi', version: -1 },
      { docId: 'doc-1', message: 'hi', version: 1.5 },
      { docId: 'doc-1', message: 'hi', version: '1' },
    ]) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/chat/stream',
        cookies: { uid },
        payload,
      })
      assert.equal(res.statusCode, 400, `payload=${JSON.stringify(payload)} 应返回 400`)
    }

    // 超长 message 返回指定错误码与文案
    const tooLong = await app.inject({
      method: 'POST',
      url: '/api/chat/stream',
      cookies: { uid },
      payload: { docId: 'doc-1', message: 'x'.repeat(4001) },
    })
    assert.equal(tooLong.statusCode, 400)
    assert.deepEqual(tooLong.json(), { error: 'message_too_long', message: '问题长度不能超过 4000 字' })
    await app.close()
  })

  test('限流:每 60 秒最多 12 次(含 BYOK),第 13 次返回 429 且不扣减配额', async () => {
    const app = await freshApp()
    const { user, cookie: uid } = loginCookie(app, 2, 'byok-user')
    // 设为 BYOK 用户(用字面量公网 IP,确保单测 100% 离线不依赖真实 DNS)
    upsertConfig(user.id, { providerId: 'custom', baseURL: 'https://8.8.8.8/v1', model: 'glm-4-flash', apiKey: 'sk-user-123456' })

    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () => sseResponse(['ok'])) as typeof fetch
    try {
      for (let i = 0; i < 12; i++) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/chat/stream',
          cookies: { uid },
          payload: { docId: 'doc-1', message: `问题 ${i}` },
        })
        assert.equal(res.statusCode, 200, `第 ${i + 1} 次应放行`)
      }

      // 第 13 次被限流 429
      const limited = await app.inject({
        method: 'POST',
        url: '/api/chat/stream',
        cookies: { uid },
        payload: { docId: 'doc-1', message: '第 13 次' },
      })
      assert.equal(limited.statusCode, 429)
      assert.deepEqual(limited.json(), { error: 'rate_limited', message: '提问过于频繁,请稍后再试' })
    } finally {
      globalThis.fetch = originalFetch
    }

    // 普通用户触发 429 前绝不扣减 tryReserveMessage
    const { user: normalUser, cookie: normalUid } = loginCookie(app, 3, 'normal-user')
    for (let i = 0; i < 12; i++) {
      // 用不存在的 docId 触发 404,不扣消息配额但计入频控
      const res = await app.inject({
        method: 'POST',
        url: '/api/chat/stream',
        cookies: { uid: normalUid },
        payload: { docId: 'missing-doc', message: `q ${i}` },
      })
      assert.equal(res.statusCode, 404)
    }
    const normalLimited = await app.inject({
      method: 'POST',
      url: '/api/chat/stream',
      cookies: { uid: normalUid },
      payload: { docId: 'doc-1', message: 'should-429' },
    })
    assert.equal(normalLimited.statusCode, 429)
    assert.equal(getUserById(normalUser.id)?.message_count, 0)
    assert.equal(getGlobalCount(), 0)
    await app.close()
  })

  test('SSE 正常流式完成:hijack 写出事件流、Trace 记录真实 userId、双方消息成功落库', async () => {
    const app = await freshApp()
    const { user, cookie: uid } = loginCookie(app, 10, 'stream-ok')

    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () => sseResponse(['你好,', '研报结论如下'])) as typeof fetch
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/chat/stream',
        cookies: { uid },
        payload: { docId: 'doc-1', message: '核心结论是什么' },
      })
      assert.equal(res.statusCode, 200)
      assert.match(res.headers['content-type'] ?? '', /text\/event-stream/)
      assert.match(res.body, /"sources"/)
      assert.match(res.body, /"text":"你好,"/)
      assert.match(res.body, /"done":true/)

      // Trace 归属到真实 user.id
      const traces = listTraces({ route: '/chat/stream' })
      assert.equal(traces.length, 1)
      assert.equal(traces[0].user_id, user.id)
      assert.equal(traces[0].status, 'degraded') // 空索引触发 doc_retrieval_empty,非 error

      // 用户与助手消息均按顺序落库
      const msgs = getMessages(user.id, 'doc-1')
      assert.equal(msgs.length, 2)
      assert.equal(msgs[0].role, 'user')
      assert.equal(msgs[0].content, '核心结论是什么')
      assert.equal(msgs[1].role, 'assistant')
      assert.equal(msgs[1].content, '你好,研报结论如下')

      // 普通用户配额扣除 1
      assert.equal(getUserById(user.id)?.message_count, 1)
      assert.equal(getGlobalCount(), 1)
    } finally {
      globalThis.fetch = originalFetch
    }
    await app.close()
  })

  test('上游报错时退还配额且不往 chat_messages 塞垃圾用户消息', async () => {
    const app = await freshApp()
    const { user, cookie: uid } = loginCookie(app, 11, 'upstream-fail')

    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: { message: 'upstream auth error' } }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/chat/stream',
        cookies: { uid },
        payload: { docId: 'doc-1', message: '会触发报错的问题' },
      })
      assert.equal(res.statusCode, 200)
      assert.match(res.body, /"error"/)
      // 失败退还配额
      assert.equal(getUserById(user.id)?.message_count, 0)
      assert.equal(getGlobalCount(), 0)
      // 不落库任何消息
      assert.equal(getMessages(user.id, 'doc-1').length, 0)
    } finally {
      globalThis.fetch = originalFetch
    }
    await app.close()
  })

  test('写响应头前(检索阶段)异常时退还配额并返回 500 internal_error,不吞错返回空 200', async () => {
    const app = await freshApp()
    const { user, cookie: uid } = loginCookie(app, 12, 'retrieval-fail')
    // 删掉 doc_index_state 表使检索阶段在 writeHead 之前抛 SQLite 错误
    db.exec('DROP TABLE doc_index_state')

    const res = await app.inject({
      method: 'POST',
      url: '/api/chat/stream',
      cookies: { uid },
      payload: { docId: 'doc-1', message: '触发检索异常' },
    })
    assert.equal(res.statusCode, 500)
    assert.deepEqual(res.json(), { error: 'internal_error' })
    assert.equal(getUserById(user.id)?.message_count, 0)
    assert.equal(getGlobalCount(), 0)
    assert.equal(getMessages(user.id, 'doc-1').length, 0)
    await app.close()
  })

  test('客户端主动断连(abort)时中止上游请求,且不退还已消耗的公共配额', async () => {
    const app = await freshApp()
    const { user, cookie: uid } = loginCookie(app, 13, 'abort-user')

    let upstreamAborted = false
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const encoder = new TextEncoder()
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: '第一段' } }] })}\n\n`))
          init?.signal?.addEventListener('abort', () => {
            upstreamAborted = true
            controller.error(new DOMException('Aborted', 'AbortError'))
          })
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as typeof fetch

    const addr = await app.listen({ port: 0, host: '127.0.0.1' })
    const port = Number(new URL(addr).port)
    try {
      await new Promise<void>((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1',
          port,
          path: '/api/chat/stream',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: `uid=${encodeURIComponent(uid)}`,
          },
        }, (res) => {
          res.once('data', () => {
            // 收到首个 SSE 块后立刻主动断开连接
            req.destroy()
            setTimeout(resolve, 120)
          })
        })
        req.on('error', (err) => {
          if ((err as NodeJS.ErrnoException).code === 'ECONNRESET') return
          reject(err)
        })
        req.end(JSON.stringify({ docId: 'doc-1', message: '发完就断连白嫖测试' }))
      })

      assert.equal(upstreamAborted, true, '客户端断连应通过 AbortSignal 传播到上游 streamChat')
      // 客户端主动 abort 不退还已扣配额
      assert.equal(getUserById(user.id)?.message_count, 1)
      assert.equal(getGlobalCount(), 1)
      // 未正常完成的流不落库消息
      assert.equal(getMessages(user.id, 'doc-1').length, 0)
    } finally {
      globalThis.fetch = originalFetch
      await app.close()
    }
  })
})
