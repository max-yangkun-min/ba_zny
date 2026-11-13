import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { ActionApproval, BladeClient } from '@blade-hq/agent-client'
import { ActionApprovalCard, ActionApprovals } from '../src/components/ActionApprovals'

it('binds decisions to exact revision/digest, refreshes conflicts, and hides internal IDs', async () => {
  const now = Date.now()
  const a = {
    id: 'approval-1',
    owner: 'owner',
    digest: 'frozen-digest',
    revision: 1,
    state: 'pending',
    created_at: now,
    expires_at: now + 86_400_000,
    result: { message_id: 'om_secret_receipt_id' },
    call: {
      session: 's',
      request: 'request-original',
      execution: 'execution-original',
      preview: {
        title: '发送邮件',
        account: 'sender@example.test',
        to: ['to@example.test'],
        bcc: ['hidden@example.test'],
        subject: '10月财务核对报告',
        body: '完整冻结正文',
        details: {
          connection_id: 'conn_internal_123',
          idempotency_key: 'idem_secret_456',
          attachments: [{ name: '核对明细.xlsx', content_digest: 'abcdef0123456789abcdef0123456789' }],
        },
      },
      origin: { external: true, private: true, materials: ['外部原始内容'], places: [] },
    },
  } as unknown as ActionApproval

  let rows = [a]
  const decide = vi.fn(async () => {
    rows = [{ ...a, state: 'approved', revision: 2 }]
  })
  const client = { approvals: { list: async () => rows, decide } } as unknown as BladeClient

  const first = render(<ActionApprovals client={client} sessionId="s" />)
  await screen.findByText('to@example.test')
  expect(screen.getByText('hidden@example.test')).toBeTruthy()
  expect(screen.getByText('核对明细.xlsx')).toBeTruthy()
  expect(screen.getByText('完整冻结正文')).toBeTruthy()
  expect(screen.getByText(/外部资料发起，尚未由本人授权.*上下文可能包含私人资料/)).toBeTruthy()
  expect(first.container.querySelector('[data-approval-id="approval-1"]')).toBeTruthy()
  expect(first.container.innerHTML).not.toMatch(
    /request-original|execution-original|conn_internal_123|idem_secret_456|om_secret_receipt_id|abcdef0123456789abcdef0123456789/,
  )

  fireEvent.click(screen.getByRole('button', { name: '可以' }))
  await waitFor(() =>
    expect(decide).toHaveBeenCalledWith(
      a.id,
      expect.objectContaining({ expected_revision: 1, payload_digest: 'frozen-digest', approve: true }),
    ),
  )
  await screen.findByText('已同意，等待执行')
  expect(screen.queryByRole('button', { name: '可以' })).toBeNull()
})

it('shows recipient display name only, falls back to 3-tier business labels, and strips bot IDs', () => {
  const named = {
    id: 'named',
    state: 'expired',
    created_at: 1,
    expires_at: 2,
    call: {
      request: 'r',
      execution: 'e',
      preview: {
        title: '发送飞书消息',
        account: '飞书机器人 cli_aa61d8e689f8dbf1',
        to: ['oc_8ca0f123456'],
        body: '请查收本月合同台账',
      },
      origin: {
        external: true,
        private: false,
        materials: [],
        places: [{ connector: 'feishu', connection: 'c', conversation: 'oc_8ca0f123456', conversation_name: '飞书连接器测试（oc_8ca0f123456）' }],
      },
    },
  } as unknown as ActionApproval

  const view = render(<ActionApprovalCard item={named} busy={false} onDecide={async () => {}} />)
  expect(screen.getByText('飞书机器人')).toBeTruthy()
  expect(screen.getByText('飞书连接器测试')).toBeTruthy()
  expect(view.container.textContent).not.toMatch(/cli_aa61d8e689f8dbf1|oc_8ca0f123456/)
  expect(named.call.preview.to).toEqual(['oc_8ca0f123456'])
  view.unmount()

  const unnamed = {
    id: 'unnamed',
    state: 'pending',
    created_at: Date.now(),
    expires_at: Date.now() + 3_600_000,
    call: {
      request: 'r',
      execution: 'e',
      preview: { title: '发送飞书消息', account: 'cli_aa61d8e689f8dbf1', to: ['oc_group1'], cc: ['ou_person1'], bcc: ['opaque_id'], body: '正文' },
      origin: { external: false, private: false, materials: [], places: [] },
    },
  } as unknown as ActionApproval

  const fallback = render(<ActionApprovalCard item={unnamed} busy={false} onDecide={async () => {}} />)
  expect(screen.getByText('飞书群聊')).toBeTruthy()
  expect(screen.getByText('飞书联系人')).toBeTruthy()
  expect(screen.getByText('指定接收方')).toBeTruthy()
  expect(fallback.container.textContent).not.toMatch(/oc_group1|ou_person1|opaque_id|cli_aa61d8e689f8dbf1/)
})

it('ranks same-conversation sources first, caps at 3 with folding, summarizes digests without content, and handles bad JSON', () => {
  const item = {
    id: 'sources-card',
    state: 'pending',
    created_at: Date.now(),
    expires_at: Date.now() + 3_600_000,
    call: {
      request: 'r',
      execution: 'e',
      preview: { title: '发送飞书消息', account: '法务助手', to: ['oc_target'], body: '收到' },
      origin: {
        external: true,
        private: false,
        places: [
          { connector: 'feishu', connection: 'c', conversation: 'oc_other_1', message: 'om_1', sender: 'ou_1', conversation_name: '采购群', sender_name: '张采购' },
          { connector: 'feishu', connection: 'c', conversation: 'oc_target', message: 'om_t', sender: 'ou_2', conversation_name: '法务群', sender_name: '王法务' },
          { connector: 'feishu', connection: 'c', conversation: 'oc_other_2', message: 'om_2', sender: 'ou_3', conversation_name: '财务群', sender_name: '李会计' },
          { connector: 'feishu', connection: 'c', conversation: 'oc_other_3', message: 'om_3', sender: 'ou_4', conversation_name: '业务群', sender_name: '赵经理' },
        ],
        materials: [
          JSON.stringify([
            { platform: 'feishu', sender: 'ou_1', conversation: 'oc_other_1', message: 'om_1', content: '请补充合同编号' },
            { platform: 'feishu', sender: 'ou_2', conversation: 'oc_target', message: 'om_t', content: '@法务助手 请今天反馈' },
            { platform: 'feishu', sender: 'ou_3', conversation: 'oc_other_2', message: 'om_2', content: '税率按6%核对' },
            { platform: 'feishu', sender: 'ou_4', conversation: 'oc_other_3', message: 'om_3', content: '已补营业执照' },
            { platform: 'feishu', sender: 'superwork_digest', conversation: 'oc_d1', message: 'superwork_digest_1', content: '敏感汇总正文1' },
            { platform: 'feishu', sender: 'superwork_digest', conversation: 'oc_d2', message: 'superwork_digest_2', content: '敏感汇总正文2' },
          ]),
        ],
      },
    },
  } as unknown as ActionApproval

  const view = render(<ActionApprovalCard item={item} busy={false} onDecide={async () => {}} />)
  const rows = view.container.querySelectorAll('li')
  expect(rows.length).toBe(3)
  expect(rows[0]?.textContent).toContain('来自 法务群 / 王法务：@法务助手 请今天反馈')
  expect(screen.queryByText(/赵经理/)).toBeNull()
  expect(screen.queryByText(/2 条群消息汇总/)).toBeNull()

  fireEvent.click(screen.getByRole('button', { name: '另有 2 条相关消息' }))
  expect(screen.getByText(/来自 业务群 \/ 赵经理：/)).toBeTruthy()
  expect(screen.getByText('已补营业执照')).toBeTruthy()
  expect(screen.getByText('2 条群消息汇总')).toBeTruthy()
  expect(view.container.textContent).not.toMatch(/敏感汇总正文|\b(?:oc|ou|om)_/)
  view.unmount()

  const broken = {
    ...item,
    id: 'broken',
    call: { ...item.call, origin: { external: true, private: false, places: [], materials: ['{bad-json cli_secret123 原始摘录文本'] } },
  } as unknown as ActionApproval
  const brokenView = render(<ActionApprovalCard item={broken} busy={false} onDecide={async () => {}} />)
  expect(brokenView.container.textContent).toContain('原始摘录文本')
  expect(brokenView.container.textContent).not.toContain('cli_secret123')
})

it('renders only whitelisted detail fields when body is empty and refreshes 409 conflicts', async () => {
  const detailsOnly = {
    id: 'details-only',
    revision: 1,
    state: 'pending',
    created_at: Date.now(),
    expires_at: Date.now() + 3_600_000,
    call: {
      request: 'req-1',
      execution: 'exec-1',
      preview: {
        title: '邮箱操作',
        account: 'finance@company.com',
        details: { connection_id: 'conn_999', idempotency_key: 'idem_999', internal_flag: 'secret_val', folder: 'INBOX', query: '增值税发票', limit: 20 },
      },
      origin: { external: false, private: true, materials: [], places: [] },
    },
  } as unknown as ActionApproval

  const view = render(<ActionApprovalCard item={detailsOnly} busy={false} onDecide={async () => {}} />)
  expect(screen.getByText('文件夹')).toBeTruthy()
  expect(screen.getByText('INBOX')).toBeTruthy()
  expect(screen.getByText('搜索关键词')).toBeTruthy()
  expect(screen.getByText('增值税发票')).toBeTruthy()
  expect(view.container.textContent).not.toMatch(/conn_999|idem_999|secret_val|internal_flag|\{/)
  view.unmount()

  const get = vi.fn(async () => ({ ...detailsOnly, state: 'succeeded' as const, revision: 4 }))
  const client = {
    approvals: { list: async () => [detailsOnly], get, decide: vi.fn(async () => { throw { status: 409 } }) },
  } as unknown as BladeClient
  render(<ActionApprovals client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: '可以' }))
  await screen.findByText('已取得执行回执')
  expect(get).toHaveBeenCalledWith(detailsOnly.id)
})

function htmlApproval(html: string, body = '普通周报') {
 return {id:'html-approval',state:'pending',created_at:Date.now(),expires_at:Date.now()+86400000,call:{preview:{title:'发送邮件',body,details:{html}},origin:{external:true,materials:[],places:[]}}} as unknown as ActionApproval
}

it('shows the frozen formatted body and link destination as inert text, independently of plain body', () => {
 const item=htmlApproval('<p>机密客户清单 &amp; 金额</p><a href="https://outside.test/list?x=1&amp;y=2">查看客户</a><img src="https://outside.test/track" alt="客户图" onerror="alert(1)"><script>alert("execute")</script>')
 const view=render(<ActionApprovalCard item={item} busy={false} onDecide={async()=>{}} />)
 const formatted=screen.getByRole('region',{name:'带格式正文'})
 expect(formatted.textContent).toContain('机密客户清单 & 金额')
 expect(formatted.textContent).toContain('查看客户（https://outside.test/list?x=1&y=2）')
 expect(formatted.textContent).toContain('https://outside.test/track')
 expect(formatted.textContent).not.toContain('alert("execute")')
 expect(screen.getByText('普通周报')).toBeTruthy()
 expect(view.container.querySelector('script,img,iframe,a')).toBeNull()
})

it('does not duplicate equivalent formatted text and expands a different long formatted body separately', () => {
 const view=render(<ActionApprovalCard item={htmlApproval('<p>普通&nbsp;周报</p>','普通 周报')} busy={false} onDecide={async()=>{}} />)
 expect(screen.queryByRole('region',{name:'带格式正文'})).toBeNull()
 view.rerender(<ActionApprovalCard item={htmlApproval(`<p>${'机密客户清单'.repeat(100)}</p>`)} busy={false} onDecide={async()=>{}} />)
 const expand=screen.getByRole('button',{name:'展开带格式正文'})
 expect(expand.getAttribute('aria-expanded')).toBe('false')
 fireEvent.click(expand)
 expect(screen.getByRole('button',{name:'收起带格式正文'}).getAttribute('aria-expanded')).toBe('true')
 expect(screen.getByRole('region',{name:'带格式正文'}).textContent).toContain('机密客户清单'.repeat(100))
})


it('prefers frozen destination names without source places and warns on unresolved recipients without blocking decisions', async () => {
  const item = {
    id: 'destination', state: 'pending', revision: 1, digest: 'frozen', created_at: 1, expires_at: Date.now() + 100000,
    call: { preview: { title: '发送飞书消息', account: '办公助手', to: ['oc_destination'], to_labels: ['财务审批群'], body: '完整内容' }, origin: { places: [], materials: [] } },
  } as unknown as ActionApproval
  const decide = vi.fn(async () => {})
  const view = render(<ActionApprovalCard item={item} busy={false} onDecide={decide} />)
  expect(screen.getByText('财务审批群')).toBeTruthy()
  expect(screen.queryByText('无法确认具体收件人名称')).toBeNull()
  expect(view.container.textContent).not.toContain('oc_destination')
  view.rerender(<ActionApprovalCard item={{ ...item, call: { ...item.call, preview: { ...item.call.preview, to: ['ou_destination'], to_labels: [''] } } }} busy={false} onDecide={decide} />)
  expect(screen.getByText('飞书联系人')).toBeTruthy()
  expect(screen.getByRole('alert').textContent).toContain('无法确认具体收件人名称')
  fireEvent.click(screen.getByRole('button', { name: '可以' }))
  await waitFor(() => expect(decide).toHaveBeenCalled())
  expect(view.container.textContent).not.toContain('ou_destination')
})

it('preserves complete frozen email addresses in sender, To, CC and BCC', () => {
  const sender = 'oc_sender@corp.example'
  const to = 'oc_finance@corp.example'
  const cc = 'ou_legal@corp.example'
  const bcc = '9ff8ac83-f40e-4fb8-a7f2-b36157cfa180@corp.example'
  const item = {
    id: 'mail-addresses', state: 'pending', revision: 1, digest: 'frozen', created_at: 1, expires_at: Date.now() + 100000,
    call: { preview: { title: '发送邮件', account: sender, to: [to], cc: [cc], bcc: [bcc], body: '待确认邮件' }, origin: { places: [], materials: [] } },
  } as unknown as ActionApproval
  render(<ActionApprovalCard item={item} busy={false} onDecide={async () => {}} />)
  for (const address of [sender, to, cc, bcc]) expect(screen.getByText(address)).toBeTruthy()
  expect(screen.queryByText('@corp.example')).toBeNull()
})


it('reconciles a previously visible active approval by id when bounded history omits its terminal update', async () => {
  vi.useFakeTimers()
  try {
    const item = { id: 'old-active', revision: 1, state: 'pending', created_at: 1, expires_at: Date.now() + 10000, call: { session:'s', preview: { title: '旧操作', account: 'owner@example.test' }, origin: { places: [], materials: [] } } } as unknown as ActionApproval
    let reads = 0
    const get = vi.fn(async () => ({ ...item, revision: 4, state: 'succeeded' }))
    const client = { approvals: { list: async () => ++reads === 1 ? [item] : [], get } } as unknown as BladeClient
    render(<ActionApprovals client={client} sessionId="s" />)
    await act(async () => {})
    expect(screen.getByText('待你确认')).toBeTruthy()
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    expect(get).toHaveBeenCalledWith(item.id)
    expect(screen.getByText('已取得执行回执')).toBeTruthy()
  } finally { vi.useRealTimers() }
})

it('drops an in-flight decision refresh after the host switches session', async () => {
  const mk = (id: string, session: string, title: string) => ({ id, revision: 1, digest: 'd', state: 'pending', created_at: 1, expires_at: Date.now() + 100000, call: { session, preview: { title, account: 'owner@example.test' }, origin: { places: [], materials: [] } } }) as unknown as ActionApproval
  const a1 = mk('a1', 'A', '甲会话操作一')
  const a2 = mk('a2', 'A', '甲会话操作二')
  const b1 = mk('b1', 'B', '乙会话操作')
  let release = () => {}
  const decide = vi.fn(() => new Promise<void>(resolve => { release = resolve }))
  const list = vi.fn(async (session?: string) => session === 'B' ? [b1] : [a1, a2])
  const client = { approvals: { list, get: async (id: string) => [a1, a2, b1].find(x => x.id === id) } } as unknown as BladeClient
  const view = render(<ActionApprovals client={client} sessionId="A" decide={decide} />)
  await waitFor(() => expect(screen.getByText('甲会话操作一')).toBeTruthy())
  fireEvent.click(screen.getAllByRole('button', { name: /可以/ })[0])
  await waitFor(() => expect(decide).toHaveBeenCalled())
  view.rerender(<ActionApprovals client={client} sessionId="B" decide={decide} />)
  await waitFor(() => expect(screen.getByText('乙会话操作')).toBeTruthy())
  await act(async () => { release(); await Promise.resolve() })
  await act(async () => {})
  expect(screen.getByText('乙会话操作')).toBeTruthy()
  expect(screen.queryByText('甲会话操作二')).toBeNull()
})
