// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { SqlitePreview } from '@blade-hq/ui/previews/SqlitePreview'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const tables = [{ name: 'sales', type: 'table', row_count: null }]
let dispose: (() => void) | undefined

afterEach(() => { dispose?.(); document.body.replaceChildren() })

it('独立宿主无需 QueryClient 即可选表、分页和查看结构', async () => {
  const load = vi.fn(async (url: string) => {
    const offset = new URL(url, 'http://test').searchParams.get('offset')
    return offset === null ? { tables } : { tables, columns: ['amount'], rows: [[offset === '0' ? '42' : '99']], total: 51, create_sql: 'CREATE TABLE sales (amount INTEGER)' }
  })
  const node = document.createElement('div'); document.body.append(node)
  const root = createRoot(node)
  dispose = () => { act(() => root.unmount()) }
  await act(async () => { root.render(<SqlitePreview apiPath="/db" load={load} />) })
  await act(async () => { node.querySelector('button')!.click() })
  expect(node.textContent).toContain('42')
  const button = (label: string) => Array.from(node.querySelectorAll('button')).find(el => el.textContent === label)!
  await act(async () => { button('下一页').click() })
  expect(load).toHaveBeenLastCalledWith('/db?table=sales&offset=50&limit=50')
  expect(node.textContent).toContain('99')
  await act(async () => { button('看表结构').click() })
  expect(node.querySelector('pre')?.textContent).toBe('CREATE TABLE sales (amount INTEGER)')
})
