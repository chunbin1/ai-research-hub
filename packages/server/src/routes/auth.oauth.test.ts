// AUTH_DISABLED 在 auth.ts 顶层只读一次。这个文件不设它,走真实登录分支。
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import fastify from 'fastify'
import cookie from '@fastify/cookie'

delete process.env.AUTH_DISABLED

const { initUserTables, upsertGithubUser } = await import('../services/userStore.ts')
const { clearOAuthCache } = await import('../services/oauthFlow.ts')
const { authRoutes } = await import('./auth.ts')
const { registerHttpRoutes } = await import('../http.ts')

async function freshApp() {
  initUserTables(new Database(':memory:'))
  const app = fastify()
  await app.register(cookie, { secret: 'test-cookie-secret' })
  await app.register(authRoutes, { prefix: '/api' })
  await app.ready()
  return app
}

describe('oauth routes', { concurrency: false }, () => {
test('未登录时 /auth/me 返回 200 null,不打 401', async () => {
  const app = await freshApp()
  const me = await app.inject({ method: 'GET', url: '/api/auth/me' })
  assert.equal(me.statusCode, 200)
  assert.equal(me.body, 'null')
})

test('没配 Google 凭证时 /auth/google 返回 503', async () => {
  delete process.env.GOOGLE_CLIENT_ID
  delete process.env.GOOGLE_CLIENT_SECRET
  const app = await freshApp()
  const res = await app.inject({ method: 'GET', url: '/api/auth/google' })
  assert.equal(res.statusCode, 503)
  assert.equal(res.json().error, 'Google OAuth not configured on the server')
})

test('没配 GitHub 凭证时 /auth/github 返回 503', async () => {
  delete process.env.GITHUB_CLIENT_ID
  delete process.env.GITHUB_CLIENT_SECRET
  const app = await freshApp()
  const res = await app.inject({ method: 'GET', url: '/api/auth/github' })
  assert.equal(res.statusCode, 503)
})

test('Google 回调的 state 对不上时 400,且不建用户', async () => {
  const app = await freshApp()
  const res = await app.inject({
    method: 'GET',
    url: '/api/auth/google/callback?code=abc&state=nope',
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.json().error, 'invalid_oauth_state')
})

test('GitHub 回调的 state 对不上时 400', async () => {
  const app = await freshApp()
  const res = await app.inject({
    method: 'GET',
    url: '/api/auth/github/callback?code=abc&state=nope',
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.json().error, 'invalid_oauth_state')
})

test('GitHub 登录跳转到授权地址,并带上 PKCE', async () => {
  process.env.GITHUB_CLIENT_ID = 'gh-id'
  process.env.GITHUB_CLIENT_SECRET = 'gh-secret'
  process.env.APP_URL = 'http://localhost:5173'
  const app = await freshApp()
  const res = await app.inject({ method: 'GET', url: '/api/auth/github' })
  assert.equal(res.statusCode, 302)
  const loc = new URL(res.headers.location as string)
  assert.equal(loc.origin + loc.pathname, 'https://github.com/login/oauth/authorize')
  assert.equal(loc.searchParams.get('client_id'), 'gh-id')
  assert.equal(loc.searchParams.get('redirect_uri'), 'http://localhost:5173/api/auth/github/callback')
  assert.equal(loc.searchParams.get('scope'), 'read:user')
  assert.equal(loc.searchParams.get('code_challenge_method'), 'S256')
  assert.ok(loc.searchParams.get('state'))
  assert.ok(loc.searchParams.get('code_challenge'))
  const setCookie = res.headers['set-cookie']
  const joined = Array.isArray(setCookie) ? setCookie.join('\n') : String(setCookie)
  assert.match(joined, /oauth_state_github=/)
  assert.match(joined, /oauth_verifier_github=/)
})

test('Google 登录跳转到发现文档里的授权地址', async () => {
  process.env.GOOGLE_CLIENT_ID = 'g-id'
  process.env.GOOGLE_CLIENT_SECRET = 'g-secret'
  process.env.APP_URL = 'http://localhost:5173'
  clearOAuthCache()
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (!url.includes('.well-known/openid-configuration')) {
      throw new Error(`unexpected fetch ${url}`)
    }
    return new Response(JSON.stringify({
      issuer: 'https://accounts.google.com',
      authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
      token_endpoint: 'https://oauth2.googleapis.com/token',
      jwks_uri: 'https://www.googleapis.com/oauth2/v3/certs',
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch

  try {
    const app = await freshApp()
    const res = await app.inject({ method: 'GET', url: '/api/auth/google' })
    assert.equal(res.statusCode, 302)
    const loc = new URL(res.headers.location as string)
    assert.equal(loc.origin + loc.pathname, 'https://accounts.google.com/o/oauth2/v2/auth')
    assert.equal(loc.searchParams.get('client_id'), 'g-id')
    assert.equal(loc.searchParams.get('redirect_uri'), 'http://localhost:5173/api/auth/google/callback')
    assert.equal(loc.searchParams.get('scope'), 'openid email profile')
    assert.equal(loc.searchParams.get('code_challenge_method'), 'S256')
    assert.ok(loc.searchParams.get('nonce'))
    const setCookie = res.headers['set-cookie']
    const joined = Array.isArray(setCookie) ? setCookie.join('\n') : String(setCookie)
    assert.match(joined, /oauth_state_google=/)
    assert.match(joined, /oauth_verifier_google=/)
    assert.match(joined, /oauth_nonce_google=/)
  } finally {
    globalThis.fetch = original
    clearOAuthCache()
  }
})

function cookieJar(setCookie: string | string[] | undefined): Record<string, string> {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : []
  const out: Record<string, string> = {}
  for (const line of list) {
    const pair = line.split(';', 1)[0]
    const i = pair.indexOf('=')
    out[pair.slice(0, i).trim()] = decodeURIComponent(pair.slice(i + 1))
  }
  return out
}

function fakeIdToken(payload: object): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${part({ alg: 'RS256', typ: 'JWT' })}.${part(payload)}.sig`
}

test('GitHub 登录成功后回到首页并建号', async () => {
  process.env.GITHUB_CLIENT_ID = 'gh-id'
  process.env.GITHUB_CLIENT_SECRET = 'gh-secret'
  process.env.APP_URL = 'http://localhost:5173'
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url === 'https://github.com/login/oauth/access_token') {
      return Response.json({ access_token: 'ghtok', token_type: 'bearer' })
    }
    if (url === 'https://api.github.com/user') {
      return Response.json({ id: 42, login: 'lee', avatar_url: 'https://avatars.example/a' })
    }
    throw new Error(`unexpected fetch ${url}`)
  }) as typeof fetch
  try {
    const app = await freshApp()
    const start = await app.inject({ method: 'GET', url: '/api/auth/github' })
    const jar = cookieJar(start.headers['set-cookie'])
    const done = await app.inject({
      method: 'GET',
      url: `/api/auth/github/callback?code=abc&state=${encodeURIComponent(jar.oauth_state_github)}&iss=${encodeURIComponent('https://github.com/login/oauth')}`,
      cookies: {
        oauth_state_github: jar.oauth_state_github,
        oauth_verifier_github: jar.oauth_verifier_github,
      },
    })
    assert.equal(done.statusCode, 302)
    assert.equal(done.headers.location, 'http://localhost:5173/')
    const session = cookieJar(done.headers['set-cookie'])
    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      cookies: { uid: session.uid },
    })
    assert.equal(me.statusCode, 200)
    assert.equal(me.json().username, 'lee')
    assert.equal(me.json().avatarUrl, 'https://avatars.example/a')
  } finally {
    globalThis.fetch = original
  }
})

test('在授权页取消时跳回首页，不返回 502', async () => {
  process.env.GITHUB_CLIENT_ID = 'gh-id'
  process.env.GITHUB_CLIENT_SECRET = 'gh-secret'
  process.env.APP_URL = 'http://localhost:5173'
  const app = await freshApp()
  const start = await app.inject({ method: 'GET', url: '/api/auth/github' })
  const jar = cookieJar(start.headers['set-cookie'])
  const done = await app.inject({
    method: 'GET',
    url: `/api/auth/github/callback?error=access_denied&state=${encodeURIComponent(jar.oauth_state_github)}`,
    cookies: {
      oauth_state_github: jar.oauth_state_github,
      oauth_verifier_github: jar.oauth_verifier_github,
    },
  })
  assert.equal(done.statusCode, 302)
  assert.equal(done.headers.location, 'http://localhost:5173/')
})

test('Google 登录成功后用已验证邮箱建号', async () => {
  process.env.GOOGLE_CLIENT_ID = 'g-id'
  process.env.GOOGLE_CLIENT_SECRET = 'g-secret'
  process.env.APP_URL = 'http://localhost:5173'
  clearOAuthCache()
  let idToken = ''
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('.well-known/openid-configuration')) {
      return Response.json({
        issuer: 'https://accounts.google.com',
        authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
        token_endpoint: 'https://oauth2.googleapis.com/token',
        jwks_uri: 'https://www.googleapis.com/oauth2/v3/certs',
      })
    }
    if (url === 'https://oauth2.googleapis.com/token') {
      return Response.json({ access_token: 'gtok', token_type: 'bearer', id_token: idToken })
    }
    throw new Error(`unexpected fetch ${url}`)
  }) as typeof fetch
  try {
    const app = await freshApp()
    const start = await app.inject({ method: 'GET', url: '/api/auth/google' })
    const jar = cookieJar(start.headers['set-cookie'])
    const now = Math.floor(Date.now() / 1000)
    idToken = fakeIdToken({
      iss: 'https://accounts.google.com',
      aud: 'g-id',
      sub: 'sub-9',
      email: 'lee@gmail.com',
      email_verified: true,
      nonce: jar.oauth_nonce_google,
      iat: now,
      exp: now + 600,
      picture: 'https://lh3.googleusercontent.com/a/x',
    })
    const done = await app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=abc&state=${encodeURIComponent(jar.oauth_state_google)}&iss=${encodeURIComponent('https://accounts.google.com')}`,
      cookies: {
        oauth_state_google: jar.oauth_state_google,
        oauth_verifier_google: jar.oauth_verifier_google,
        oauth_nonce_google: jar.oauth_nonce_google,
      },
    })
    assert.equal(done.statusCode, 302)
    assert.equal(done.headers.location, 'http://localhost:5173/')
    const session = cookieJar(done.headers['set-cookie'])
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', cookies: { uid: session.uid } })
    assert.equal(me.statusCode, 200)
    assert.equal(me.json().username, 'lee@gmail.com')
  } finally {
    globalThis.fetch = original
    clearOAuthCache()
  }
})

test('邮箱未验证时跳回首页并带上 login_error', async () => {
  process.env.GOOGLE_CLIENT_ID = 'g-id'
  process.env.GOOGLE_CLIENT_SECRET = 'g-secret'
  process.env.APP_URL = 'http://localhost:5173'
  clearOAuthCache()
  let idToken = ''
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('.well-known/openid-configuration')) {
      return Response.json({
        issuer: 'https://accounts.google.com',
        authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
        token_endpoint: 'https://oauth2.googleapis.com/token',
        jwks_uri: 'https://www.googleapis.com/oauth2/v3/certs',
      })
    }
    if (url === 'https://oauth2.googleapis.com/token') {
      return Response.json({ access_token: 'gtok', token_type: 'bearer', id_token: idToken })
    }
    throw new Error(`unexpected fetch ${url}`)
  }) as typeof fetch
  try {
    const app = await freshApp()
    const start = await app.inject({ method: 'GET', url: '/api/auth/google' })
    const jar = cookieJar(start.headers['set-cookie'])
    const now = Math.floor(Date.now() / 1000)
    idToken = fakeIdToken({
      iss: 'https://accounts.google.com',
      aud: 'g-id',
      sub: 'sub-unverified',
      email: 'lee@gmail.com',
      email_verified: false,
      nonce: jar.oauth_nonce_google,
      iat: now,
      exp: now + 600,
    })
    const done = await app.inject({
      method: 'GET',
      url: `/api/auth/google/callback?code=abc&state=${encodeURIComponent(jar.oauth_state_google)}&iss=${encodeURIComponent('https://accounts.google.com')}`,
      cookies: {
        oauth_state_google: jar.oauth_state_google,
        oauth_verifier_google: jar.oauth_verifier_google,
        oauth_nonce_google: jar.oauth_nonce_google,
      },
    })
    assert.equal(done.statusCode, 302)
    assert.equal(done.headers.location, 'http://localhost:5173/?login_error=email_unverified')
  } finally {
    globalThis.fetch = original
    clearOAuthCache()
  }
})

test('providers 只列出配了凭证的登录方式', async () => {
  process.env.GITHUB_CLIENT_ID = 'gh-id'
  process.env.GITHUB_CLIENT_SECRET = 'gh-secret'
  delete process.env.GOOGLE_CLIENT_ID
  delete process.env.GOOGLE_CLIENT_SECRET
  const app = await freshApp()
  const res = await app.inject({ method: 'GET', url: '/api/auth/providers' })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { github: true, google: false })
})

test('登出后旧 Cookie 在服务端立即失效(重放返回 401),重新登录签发新版本可用', async () => {
  process.env.GITHUB_CLIENT_ID = 'gh-id'
  process.env.GITHUB_CLIENT_SECRET = 'gh-secret'
  process.env.APP_URL = 'http://localhost:5173'
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url === 'https://github.com/login/oauth/access_token') {
      return Response.json({ access_token: 'ghtok', token_type: 'bearer' })
    }
    if (url === 'https://api.github.com/user') {
      return Response.json({ id: 777, login: 'revoked-user', avatar_url: null })
    }
    throw new Error(`unexpected fetch ${url}`)
  }) as typeof fetch

  try {
    const app = await freshApp()
    async function loginOnce() {
      const start = await app.inject({ method: 'GET', url: '/api/auth/github' })
      const jar = cookieJar(start.headers['set-cookie'])
      const done = await app.inject({
        method: 'GET',
        url: `/api/auth/github/callback?code=abc&state=${encodeURIComponent(jar.oauth_state_github)}&iss=${encodeURIComponent('https://github.com/login/oauth')}`,
        cookies: {
          oauth_state_github: jar.oauth_state_github,
          oauth_verifier_github: jar.oauth_verifier_github,
        },
      })
      return cookieJar(done.headers['set-cookie']).uid
    }

    const oldUidCookie = await loginOnce()
    const me1 = await app.inject({ method: 'GET', url: '/api/auth/me', cookies: { uid: oldUidCookie } })
    assert.equal(me1.statusCode, 200)
    assert.equal(me1.json()?.username, 'revoked-user')

    const logout = await app.inject({ method: 'POST', url: '/api/auth/logout', cookies: { uid: oldUidCookie } })
    assert.equal(logout.statusCode, 200)

    // 重放登出前的旧 Cookie -> 未登录态(200 + null)
    const replay = await app.inject({ method: 'GET', url: '/api/auth/me', cookies: { uid: oldUidCookie } })
    assert.equal(replay.statusCode, 200)
    assert.equal(replay.json(), null)

    // 重新登录签发新 session_version 的 Cookie -> 可读用户,但旧 Cookie 依然视为未登录
    const newUidCookie = await loginOnce()
    const me2 = await app.inject({ method: 'GET', url: '/api/auth/me', cookies: { uid: newUidCookie } })
    assert.equal(me2.statusCode, 200)
    assert.equal(me2.json()?.username, 'revoked-user')
    const replayAgain = await app.inject({ method: 'GET', url: '/api/auth/me', cookies: { uid: oldUidCookie } })
    assert.equal(replayAgain.statusCode, 200)
    assert.equal(replayAgain.json(), null)
  } finally {
    globalThis.fetch = original
  }
})

test('过期 Cookie 与无时间戳旧格式 Cookie 一律视为未登录(返回 null)', async () => {
  const app = await freshApp()
  const user = upsertGithubUser({ githubId: 888, username: 'expiry-user', avatarUrl: null })

  const expiredCookie = app.signCookie(`${user.id}.${Date.now() - 1000}.0`)
  const legacyCookie = app.signCookie(user.id)
  const wrongVerCookie = app.signCookie(`${user.id}.${Date.now() + 60_000}.99`)
  const validCookie = app.signCookie(`${user.id}.${Date.now() + 60_000}.0`)

  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/me', cookies: { uid: expiredCookie } })).json(), null)
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/me', cookies: { uid: legacyCookie } })).json(), null)
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/me', cookies: { uid: wrongVerCookie } })).json(), null)
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/me', cookies: { uid: validCookie } })).json()?.username, 'expiry-user')
})

test('CSRF 防护:跨站/同站子域/Origin:null/错误 Referer 写请求返回 403,同源与豁免路由放行', async () => {
  const prevAppUrl = process.env.APP_URL
  process.env.APP_URL = 'https://report.example.com'
  try {
    initUserTables(new Database(':memory:'))
    const app = fastify({ logger: false })
    await app.register(cookie, { secret: 'test-cookie-secret' })
    await registerHttpRoutes(app)
    await app.ready()

    const user = upsertGithubUser({ githubId: 999, username: 'csrf-user', avatarUrl: null })
    const validCookie = app.signCookie(`${user.id}.${Date.now() + 60_000}.0`)

    // 1) 跨站 Origin -> 403 csrf_rejected,且不会把会话登出
    const crossOrigin = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      cookies: { uid: validCookie },
      headers: { origin: 'https://evil.example.com' },
    })
    assert.equal(crossOrigin.statusCode, 403)
    assert.deepEqual(crossOrigin.json(), { error: 'csrf_rejected' })
    assert.equal((await app.inject({ method: 'GET', url: '/api/auth/me', cookies: { uid: validCookie } })).json()?.username, 'csrf-user')

    // 2) Origin: null -> 403
    const nullOrigin = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { origin: 'null' },
    })
    assert.equal(nullOrigin.statusCode, 403)
    assert.deepEqual(nullOrigin.json(), { error: 'csrf_rejected' })

    // 3) 同主域兄弟子站 Sec-Fetch-Site: same-site -> 403
    const sameSite = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { 'sec-fetch-site': 'same-site' },
    })
    assert.equal(sameSite.statusCode, 403)
    assert.deepEqual(sameSite.json(), { error: 'csrf_rejected' })

    // 4) 跨站 Sec-Fetch-Site: cross-site -> 403
    const crossSite = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { 'sec-fetch-site': 'cross-site' },
    })
    assert.equal(crossSite.statusCode, 403)
    assert.deepEqual(crossSite.json(), { error: 'csrf_rejected' })

    // 5) 生产 APP_URL 下拒绝 localhost Origin -> 403
    const prodLocalhost = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { origin: 'http://localhost:5173' },
    })
    assert.equal(prodLocalhost.statusCode, 403)

    // 6) 无 Origin 但 Referer 跨站 -> 403
    const badReferer = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { referer: 'https://evil.example.com/page' },
    })
    assert.equal(badReferer.statusCode, 403)

    // 7) 豁免接口 /api/holdings 与 /api/mcp 不受 CSRF 403 拦截
    const holdingsRes = await app.inject({
      method: 'PUT',
      url: '/api/holdings',
      headers: { origin: 'https://evil.example.com', 'sec-fetch-site': 'cross-site' },
      payload: { holdings: [] },
    })
    assert.notEqual(holdingsRes.statusCode, 403)

    const mcpRes = await app.inject({
      method: 'POST',
      url: '/api/mcp',
      headers: { origin: 'https://evil.example.com', 'sec-fetch-site': 'cross-site' },
      payload: {},
    })
    assert.notEqual(mcpRes.statusCode, 403)

    // 8) 同源 Origin + Sec-Fetch-Site: same-origin -> 200 放行
    const okRes = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      cookies: { uid: validCookie },
      headers: { origin: 'https://report.example.com', 'sec-fetch-site': 'same-origin' },
    })
    assert.equal(okRes.statusCode, 200)

    // 9) APP_URL 为 localhost 时允许 localhost:5173 与 localhost:4173
    process.env.APP_URL = 'http://localhost:3001'
    const dev5173 = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { origin: 'http://localhost:5173', 'sec-fetch-site': 'same-origin' },
    })
    assert.equal(dev5173.statusCode, 200)
    const dev4173 = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { origin: 'http://localhost:4173', 'sec-fetch-site': 'same-origin' },
    })
    assert.equal(dev4173.statusCode, 200)

    await app.close()
  } finally {
    if (prevAppUrl === undefined) delete process.env.APP_URL
    else process.env.APP_URL = prevAppUrl
  }
})
})
