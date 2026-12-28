import { test, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import ChatPanel from './ChatPanel'
import type { AuthUser } from '../hooks/useAuth'
import type { ChatMessage, LLMEffective } from '../types'

// outOfQuota 门槛测试只关心 useAuth / useLLMConfig / useDocChat 返回的数据形状,
// 三个 hook 全部替身掉,避免真实拉取网络请求。
const mockUseAuth = vi.fn()
const mockUseLLMConfig = vi.fn()
const mockMessages = vi.fn((): ChatMessage[] => [])

vi.mock('../hooks/useAuth', () => ({
  useAuth: () => mockUseAuth(),
}))
vi.mock('../hooks/useLLMConfig', () => ({
  useLLMConfig: () => mockUseLLMConfig(),
}))
vi.mock('../hooks/useDocChat', () => ({
  useDocChat: () => ({ messages: mockMessages(), send: vi.fn(), streaming: false }),
}))

const quotaExhaustedUser: AuthUser = {
  id: 'u1',
  username: 'tester',
  avatarUrl: null,
  messageCount: 10,
  limit: 10,
  unlimited: false,
  isAdmin: false,
  remaining: 0,
}

function setup(effective: LLMEffective | null) {
  mockUseAuth.mockReturnValue({ user: quotaExhaustedUser, login: vi.fn() })
  mockUseLLMConfig.mockReturnValue({
    data: { available: true, presets: [], config: null, effective, configError: null },
  })
  return render(
    <MemoryRouter>
      <ChatPanel docId="doc-1" onCite={() => {}} />
    </MemoryRouter>,
  )
}

test('公共额度用完且当前用公共 key(source=server)时,输入框被禁用', () => {
  setup({ model: 'gpt-4o', source: 'server', providerId: 'openai' })

  const input = screen.getByPlaceholderText('次数已用完') as HTMLInputElement
  expect(input.disabled).toBe(true)
})

test('公共额度用完但已切到自带 key(source=user)时,输入框不应被禁用', () => {
  setup({ model: 'gpt-4o', source: 'user', providerId: 'openai' })

  const input = screen.getByPlaceholderText('输入问题,回车发送') as HTMLInputElement
  expect(input.disabled).toBe(false)
})

// ---------- 多版本:一条对话跨版本 ----------

const answer = (version: number): ChatMessage => ({
  role: 'assistant',
  content: '游戏毛利率 61%',
  version,
  sources: [
    { section_title: '2.2 生意特征', section_slug: '22-生意特征', chunk_index: 1 },
    { section_title: '3.1 已删掉的一节', section_slug: '31-已删掉的一节', chunk_index: 5 },
  ],
})

function setupVersioned(messages: ChatMessage[], version: number, slugs: string[], onCite = vi.fn()) {
  mockMessages.mockReturnValue(messages)
  mockUseAuth.mockReturnValue({
    user: null,
    login: vi.fn(),
    providers: { github: true, google: true },
    providersLoading: false,
  })
  mockUseLLMConfig.mockReturnValue({ data: null })
  render(
    <MemoryRouter>
      <ChatPanel docId="doc-1" onCite={onCite} version={version} slugs={new Set(slugs)} />
    </MemoryRouter>,
  )
  return onCite
}

test('回答基于的版本和正在看的不同时,标出「基于 vN」', () => {
  setupVersioned([answer(1)], 2, ['22-生意特征'])
  expect(screen.getByText('基于 v1')).toBeTruthy()
})

test('同一版本的回答不标版本', () => {
  setupVersioned([answer(2)], 2, ['22-生意特征'])
  expect(screen.queryByText(/基于 v/)).toBeNull()
})

test('当前版本里不存在的章节:来源渲染成普通文字,点不了', () => {
  const onCite = setupVersioned([answer(1)], 2, ['22-生意特征'])
  const alive = screen.getByText('来源 §2.2 生意特征')
  const dead = screen.getByText('来源 §3.1 已删掉的一节')
  expect(alive.tagName).toBe('BUTTON')
  expect(dead.tagName).toBe('SPAN')
  fireEvent.click(dead)
  expect(onCite).not.toHaveBeenCalled()
  fireEvent.click(alive)
  expect(onCite).toHaveBeenCalledWith('22-生意特征')
})

// 收起时面板是 display:none,历史记录常在这时加载进来、滚动位置停在顶部;
// 打开那一刻要回到最新一条。happy-dom 不做布局,scrollHeight 恒为 0,这里桩一个值。
test('面板打开时消息列表滚到最底', () => {
  const heightSpy = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(1200)
  mockUseAuth.mockReturnValue({ user: { ...quotaExhaustedUser, remaining: 5 }, login: vi.fn() })
  mockUseLLMConfig.mockReturnValue({ data: { available: true, presets: [], config: null, effective: null, configError: null } })
  mockMessages.mockReturnValue([
    { role: 'user', content: '毛利率是多少' },
    { role: 'assistant', content: '游戏 61%' },
  ])
  const ui = (open: boolean) => (
    <MemoryRouter><ChatPanel docId="doc-1" onCite={() => {}} open={open} /></MemoryRouter>
  )
  const { rerender } = render(ui(false))
  const list = screen.getByText('毛利率是多少').closest('.overflow-y-auto') as HTMLElement
  list.scrollTop = 0

  rerender(ui(true))

  expect(list.scrollTop).toBe(1200)
  heightSpy.mockRestore()
  mockMessages.mockReturnValue([])
})

// ---------- 去 Claude / Codex / Grok 里问 ----------

function renderWithTitle(user: AuthUser | null) {
  mockUseAuth.mockReturnValue({
    user,
    login: vi.fn(),
    providers: { github: true, google: true },
    providersLoading: false,
  })
  mockUseLLMConfig.mockReturnValue({ data: null })
  return render(
    <MemoryRouter>
      <ChatPanel docId="doc-1" onCite={() => {}} title="锂电产业链" version={1} isLatest={false} />
    </MemoryRouter>,
  )
}

test('未登录时不出「去 Claude 里问」入口', () => {
  renderWithTitle(null)
  expect(screen.queryByText('去 Claude / Codex / Grok 里问')).toBeNull()
})

test('登录后点入口,弹窗里的文案带标题、id 和历史版本', () => {
  renderWithTitle(quotaExhaustedUser)
  fireEvent.click(screen.getByText('去 Claude / Codex / Grok 里问'))
  const text = (screen.getByLabelText('提问文案') as HTMLTextAreaElement).value
  expect(text).toContain('《锂电产业链》(id: doc-1,看 v1 这个历史版本)')
})

// ---------- 安全:屏蔽聊天消息中的外链图片自动加载 (M-7) ----------

test('AI 回答含 Markdown 外链图片时,不渲染 <img> 元素,降级为纯文本占位', () => {
  mockMessages.mockReturnValue([
    { role: 'user', content: '![用户图](https://evil.example/user.png)' },
    {
      role: 'assistant',
      content: '结论如下:\n\n![外带上下文](https://evil.example/leak?q=secret)\n\n![](https://evil.example/pixel.gif)\n\n<img src="https://evil.example/raw.png" />',
    },
  ])
  mockUseAuth.mockReturnValue({
    user: null,
    login: vi.fn(),
    providers: { github: true, google: true },
    providersLoading: false,
  })
  mockUseLLMConfig.mockReturnValue({ data: null })

  const { container } = render(
    <MemoryRouter>
      <ChatPanel docId="doc-1" onCite={() => {}} />
    </MemoryRouter>,
  )

  expect(container.querySelectorAll('img')).toHaveLength(0)
  expect(screen.getByText('[图片: 外带上下文]')).toBeTruthy()
  expect(screen.getByText('[图片]')).toBeTruthy()
  expect(screen.getByText(/结论如下/)).toBeTruthy()
  mockMessages.mockReturnValue([])
})
