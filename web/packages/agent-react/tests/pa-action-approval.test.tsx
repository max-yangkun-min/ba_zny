import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import type { ActionApproval } from '@blade-hq/agent-client'
import type { ComponentType } from 'react'

const hostModule='../../../../apps/personal-agent/web/ActionApprovalCard'
const { ActionApprovalCard }=await vi.importActual<{ActionApprovalCard:ComponentType<{messageId:string;approval:ActionApproval}>}>(hostModule)

const calls = vi.hoisted(() => ({ decide: vi.fn(), get: vi.fn() }))
vi.mock('../../../../apps/personal-agent/web/api', () => ({ api: {
 decideAction: { mutate: calls.decide }, actionApproval: { query: calls.get },
} }))
const pending = { id:'approval-1', revision:1, digest:'frozen', state:'pending', created_at:Date.now(), expires_at:Date.now()+86400000,
 call:{preview:{title:'发送邮件',account:'sender@example.test',body:'冻结正文'},request:'r',execution:'e',origin:{external:true,private:false,materials:[]}} } as unknown as ActionApproval
const conflict = { data: { code:'CONFLICT', httpStatus:409 } }
beforeEach(() => vi.resetAllMocks())

it('keeps both choices disabled while saving and displays the returned saved state before the next timeline poll', async () => {
 let complete!: (value: unknown) => void
 calls.decide.mockReturnValue(new Promise(resolve => { complete=resolve }))
 render(<ActionApprovalCard messageId="card" approval={pending} />)
 fireEvent.click(screen.getByRole('button',{name:'可以'}))
 expect(screen.getAllByRole('button').every(button => (button as HTMLButtonElement).disabled)).toBe(true)
 expect(screen.getByRole('status').textContent).toContain('正在保存')
 await act(async()=>complete({messageId:'decision',approval:{...pending,state:'approved',revision:2}}))
 await screen.findByText('已同意，等待执行')
 expect(screen.getByText('发送邮件')).toBeTruthy()
 expect(screen.queryByRole('button',{name:'可以'})).toBeNull()
 expect(calls.decide).toHaveBeenCalledTimes(1)
})

it.each(['approved','executing','succeeded'] as const)('refreshes the exact card after 409 and accepts an already %s approval without an error', async state => {
 calls.decide.mockRejectedValue(conflict)
 calls.get.mockResolvedValue({...pending,state,revision:4})
 render(<ActionApprovalCard messageId="card" approval={pending} />)
 fireEvent.click(screen.getByRole('button',{name:'可以'}))
 await waitFor(()=>expect(calls.get).toHaveBeenCalledWith({approvalId:pending.id}))
 await waitFor(()=>expect(screen.queryByRole('button',{name:'可以'})).toBeNull())
 expect(screen.queryByRole('alert')).toBeNull()
 expect(calls.decide).toHaveBeenCalledTimes(1)
})

it('distinguishes a conflicting owner decision from lack of owner authority', async () => {
 calls.decide.mockRejectedValue(conflict)
 calls.get.mockResolvedValue({...pending,state:'rejected',revision:2})
 render(<ActionApprovalCard messageId="card" approval={pending} />)
 fireEvent.click(screen.getByRole('button',{name:'可以'}))
 expect((await screen.findByRole('alert')).textContent).toContain('已被处理')
 expect(screen.getByRole('alert').textContent).not.toContain('本人')
})

it('only attributes an authority failure to the owner for a real forbidden response', async () => {
 calls.decide.mockRejectedValue({data:{code:'FORBIDDEN',httpStatus:403}})
 render(<ActionApprovalCard messageId="card" approval={pending} />)
 fireEvent.click(screen.getByRole('button',{name:'可以'}))
 expect((await screen.findByRole('alert')).textContent).toContain('所有者本人')
 expect(calls.get).not.toHaveBeenCalled()
})

it('does not report a network error as an authority failure and clears it when a newer persisted state arrives', async () => {
 calls.decide.mockRejectedValue(new Error('network unavailable'))
 const view=render(<ActionApprovalCard messageId="card" approval={pending} />)
 fireEvent.click(screen.getByRole('button',{name:'可以'}))
 expect((await screen.findByRole('alert')).textContent).not.toContain('本人')
 view.rerender(<ActionApprovalCard messageId="card" approval={{...pending,state:'succeeded',revision:4}} />)
 await waitFor(()=>expect(screen.queryByRole('alert')).toBeNull())
})
