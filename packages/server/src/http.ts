// 全部 HTTP 路由。index.ts 和 OpenAPI 导出脚本共用这一份，避免文档漏挂。
import type { FastifyInstance } from 'fastify'
import { registerOpenApi } from './openapi/plugin.js'
import { describeRoute } from './openapi/doc.js'
import { authRoutes } from './routes/auth.js'
import { documentRoutes } from './routes/documents.js'
import { chatRoutes } from './routes/chat.js'
import { traceRoutes } from './routes/traces.js'
import { evalRoutes } from './routes/eval.js'
import { llmConfigRoutes } from './routes/llmConfig.js'
import { siteSettingsRoutes } from './routes/siteSettings.js'
import { signalRoutes } from './routes/signals.js'
import { etfMonitorRoutes } from './routes/etfMonitor.js'
import { holdingsRoutes } from './routes/holdings.js'
import { whaleRoutes } from './routes/whales.js'
import { mcpRoutes } from './routes/mcp.js'
import { seoRoutes } from './routes/seo.js'

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

function appUrl(): string {
  return (process.env.APP_URL ?? 'http://localhost:5173').replace(/\/$/, '')
}

function allowedOrigins(): Set<string> {
  const origins = new Set<string>()
  try {
    const parsed = new URL(appUrl())
    origins.add(parsed.origin)
    if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
      origins.add('http://localhost:5173')
      origins.add('http://localhost:4173')
    }
  } catch {
    origins.add('http://localhost:5173')
    origins.add('http://localhost:4173')
  }
  return origins
}

function singleHeader(val: string | string[] | undefined): string | undefined {
  if (val === undefined) return undefined
  if (Array.isArray(val)) return val.length === 1 ? val[0] : '__multiple__'
  return val
}

function isCsrfExemptPath(rawUrl: string): boolean {
  const pathname = rawUrl.split('?', 1)[0]
  return (
    pathname === '/api/mcp' || pathname.startsWith('/api/mcp/') ||
    pathname === '/api/holdings' || pathname.startsWith('/api/holdings/')
  )
}

export async function registerHttpRoutes(app: FastifyInstance): Promise<void> {
  // Cookie 写接口的 CSRF 防护(校验 Sec-Fetch-Site / Origin / Referer)。
  // 排除 /api/mcp 与 /api/holdings 这两个非 Cookie 接口;
  // 当三者均不存在时(如服务端 app.inject 单测)放行以保持兼容。
  app.addHook('onRequest', async (request, reply) => {
    if (!MUTATING_METHODS.has(request.method.toUpperCase())) return
    if (isCsrfExemptPath(request.url)) return

    const secFetchSite = singleHeader(request.headers['sec-fetch-site'])?.toLowerCase()
    if (secFetchSite !== undefined && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
      return reply.status(403).send({ error: 'csrf_rejected' })
    }

    const origin = singleHeader(request.headers.origin)
    const referer = singleHeader(request.headers.referer)
    if (origin !== undefined) {
      if (origin === 'null' || !allowedOrigins().has(origin)) {
        return reply.status(403).send({ error: 'csrf_rejected' })
      }
    } else if (referer !== undefined) {
      let refOrigin: string
      try {
        refOrigin = new URL(referer).origin
      } catch {
        return reply.status(403).send({ error: 'csrf_rejected' })
      }
      if (!allowedOrigins().has(refOrigin)) {
        return reply.status(403).send({ error: 'csrf_rejected' })
      }
    }
  })

  // 必须在业务路由之前，swagger 才能收到后面注册的路由。
  await registerOpenApi(app)
  await app.register(authRoutes, { prefix: '/api' })
  await app.register(documentRoutes, { prefix: '/api' })
  await app.register(chatRoutes, { prefix: '/api' })
  await app.register(traceRoutes, { prefix: '/api' })
  await app.register(evalRoutes, { prefix: '/api' })
  await app.register(llmConfigRoutes, { prefix: '/api' })
  await app.register(siteSettingsRoutes, { prefix: '/api' })
  await app.register(signalRoutes, { prefix: '/api' })
  await app.register(etfMonitorRoutes, { prefix: '/api' })
  await app.register(holdingsRoutes, { prefix: '/api' })
  await app.register(whaleRoutes, { prefix: '/api' })
  await app.register(mcpRoutes, { prefix: '/api' })
  await app.register(seoRoutes, { prefix: '/api' })

  app.get('/health', describeRoute(
    ['meta'],
    '健康检查',
    '进程在听。返回 `{ status: "ok", timestamp }`。不查数据库。',
  ), async () => ({ status: 'ok', timestamp: new Date().toISOString() }))
}
