import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ComponentType } from 'react'

const calls = vi.hoisted(() => ({ snapshot: vi.fn(), reset: vi.fn(), settings: vi.fn(), subscribe: vi.fn(), send: vi.fn(), request: vi.fn() }))
vi.mock('../../../../apps/personal-agent/web/api', () => ({
  api: {
    snapshot: { query: calls.snapshot }, reset: { mutate: calls.reset }, changes: { subscribe: calls.subscribe },
    artifacts: { query: async () => ({ items: [] }) }, send: { mutate: calls.send },
    modelSettings: { get: { query: calls.settings } },
    attention: { preferences: { query: async () => ({ quietStart: '00:00', quietEnd: '08:00' }) }, interval: { query: async () => ({ intervalMinutes: 120 }) } },
  }, request: calls.request, setRequestAccount: vi.fn(), login: vi.fn(), time: (s: string) => s,
}))
interface TestClient {
  getQueryData<T>(key: string[]): T | undefined
  invalidateQueries(options: { queryKey: string[] }): Promise<void>
  clear(): void
}
const hostModule = '../../../../apps/personal-agent/tests/reset-recovery-host'
const { createResetRecoveryHost } = await vi.importActual<{ createResetRecoveryHost: () => { client: TestClient; Host: ComponentType } }>(hostModule)

const snapshot = (id: string) => ({ messages: [], tasks: [], works: [], cursor: id === 'old' ? 1 : 2,
  conversations: [{ id, role: 'main', title: '我的助手', status: 'created', taskId: null, error: null, baUrl: null }] })
const settings = { settings: { model: 'test', reasoningLevel: null, thinking: false }, models: [{ id: 'test', label: '测试模型' }] }
let client: TestClient
let Host: ComponentType
let stream: { onData: (event: unknown) => void; onConnectionStateChange: (state: { state: string }) => void }
let current = 'old'
beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  localStorage.clear(); sessionStorage.clear()
  window.history.replaceState(null, '', '/')
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  ;({ client, Host } = createResetRecoveryHost())
  current = 'old'
  calls.snapshot.mockImplementation(async () => snapshot(current))
  calls.reset.mockImplementation(async () => { current = 'new'; return { ok: true } })
  calls.settings.mockRejectedValue(new Error('Authentication service unavailable'))
  calls.subscribe.mockImplementation((_input, callbacks) => { stream = callbacks; return { unsubscribe: vi.fn() } })
  calls.request.mockImplementation(async (url: string) => url === '/api/auth/me' ? { user: { id: 'owner', name: '测试账号', avatar: null, isAdmin: true } } : { changed: false })
})
afterEach(() => { cleanup(); client.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals() })
async function open() {
  render(<Host />)
  const input = await screen.findByRole('textbox', { name: '给助手发消息' })
  await act(async () => fireEvent.click(screen.getAllByRole('button', { name: '设置' })[0]))
  await screen.findByText('账号验证服务暂时不可用，请稍后重试。')
  return input as HTMLTextAreaElement
}

it.each([false, true])('重置通过快照恢复，不依赖 reset 事件（事件到达=%s）', async eventArrives => {
  const input = await open()
  await act(async () => stream.onConnectionStateChange({ state: 'error' }))
  fireEvent.change(input, { target: { value: '重置前的草稿' } })
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '重置助手' })))
  calls.settings.mockResolvedValue(settings)
  if (eventArrives) calls.reset.mockImplementation(async () => { current = 'new'; stream.onData({ data: { kind: 'reset' } }); return { ok: true } })
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '确认重置' })))
  await waitFor(() => expect(client.getQueryData<{ conversations: { id: string }[] }>(['snapshot', 'main'])?.conversations[0].id).toBe('new'))
  await act(async () => fireEvent.click(screen.getAllByRole('button', { name: '设置' })[0]))
  await screen.findByRole('region', { name: '统一模型设置' })
  expect((input as HTMLTextAreaElement).value).toBe('')
  expect(client.getQueryData<{ conversations: { id: string }[] }>(['snapshot', 'main'])?.conversations[0].id).toBe('new')
  expect(client.getQueryData(['profile'])).toBeTruthy()
  expect(screen.queryByRole('button', { name: '登录并开始' })).toBeNull()
  expect(calls.reset).toHaveBeenCalledExactlyOnceWith({ conversationId: 'old' })
  expect(calls.subscribe.mock.calls.length).toBeGreaterThan(1)
})

it('连接恢复会重试设置失败，刷新快照不清空未重置的草稿', async () => {
  const input = await open()
  fireEvent.change(input, { target: { value: '保留我的草稿' } })
  calls.settings.mockResolvedValue(settings)
  await act(async () => stream.onConnectionStateChange({ state: 'pending' }))
  await screen.findByRole('region', { name: '统一模型设置' })
  expect((input as HTMLTextAreaElement).value).toBe('保留我的草稿')
  expect(calls.reset).not.toHaveBeenCalled()
})

it('设置可在当前页面手动重试，等待时显示加载状态', async () => {
  await open()
  let finish!: (value: typeof settings) => void
  calls.settings.mockImplementation(() => new Promise(resolve => { finish = resolve }))
  fireEvent.click(screen.getByRole('button', { name: '重新加载' }))
  await screen.findByText('正在加载模型设置…')
  expect(screen.queryByRole('button', { name: '重新加载' })).toBeNull()
  await act(async () => finish(settings))
  await screen.findByRole('region', { name: '统一模型设置' })
})

it('轮询发现另一窗口重置后，同样清理旧草稿并恢复设置', async () => {
  const input = await open()
  fireEvent.change(input, { target: { value: '旧会话的草稿' } })
  current = 'new'
  calls.settings.mockResolvedValue(settings)
  await act(async () => { await client.invalidateQueries({ queryKey: ['snapshot'] }) })
  await screen.findByRole('region', { name: '统一模型设置' })
  expect(input.value).toBe('')
  expect(calls.reset).not.toHaveBeenCalled()
})

it('从客户端后台恢复时重试失败设置，不必重开应用', async () => {
  await open()
  calls.settings.mockResolvedValue(settings)
  await act(async () => window.dispatchEvent(new Event('pa:resume')))
  await screen.findByRole('region', { name: '统一模型设置' })
  expect(calls.reset).not.toHaveBeenCalled()
})

it('数据已重置但响应失败时，仍按持久快照恢复而不是保留旧页面', async () => {
  const input = await open()
  fireEvent.change(input, { target: { value: '已删除会话的草稿' } })
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '重置助手' })))
  calls.reset.mockImplementation(async () => { current = 'new'; throw new Error('记录已清空，新会话暂时未连接') })
  calls.settings.mockResolvedValue(settings)
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '确认重置' })))
  await waitFor(() => expect(client.getQueryData<{ conversations: { id: string }[] }>(['snapshot', 'main'])?.conversations[0].id).toBe('new'))
  expect(input.value).toBe('')
  expect(screen.queryByRole('dialog', { name: '重置助手？' })).toBeNull()
  expect(client.getQueryData(['profile'])).toBeTruthy()
})
