// @vitest-environment jsdom
import { StrictMode } from 'react'
import { render, cleanup } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { ContextRegistry } from '@blade-hq/agent-context'
import { ContextProvider, useContextSource } from '../src/index'
afterEach(cleanup)
function Page({ content }: {content: string}) {
  useContextSource({ id: 'page', label: 'Page', content })
  return null
}
it('publishes one source through StrictMode, changes and unmount/remount', async () => {
  const registry = new ContextRegistry('user:session')
  const view = (content: string) => <StrictMode><ContextProvider registry={registry}><Page content={content}/></ContextProvider></StrictMode>
  const root = render(view('first'))
  expect((await registry.collect()).sources).toHaveLength(1)
  const first = await registry.collect()
  root.rerender(view('second'))
  expect(first.sources[0].content).toBe('first')
  expect(registry.getSnapshot()[0].content).toBe('second')
  root.unmount()
  expect((await registry.collect()).sources[0].action).toBe('remove')
  render(view('third'))
  expect((await registry.collect()).sources[0]).toMatchObject({ action: 'restore', content: 'third' })
})
