import { describe, expect, it } from 'vitest'
import { ContextRegistry } from '../src/index'
import { snapshotContextAttachments } from '../../agent-client/src/schemas/context-attachments'

const fact = (content: string) => ({ id: 'page', label: 'Page', content, updateFormat: 'diff' as const })
describe('input batches', () => {
  it('freezes values and empty membership, preserving independently read cursors', async () => {
    const registry = new ContextRegistry('app:user:session')
    const empty = await registry.collect()
    registry.set(fact('first'))
    const journal = [{ sequence: 1, content: 'changed' }]
    const read = (after: number) => ({ through: journal.at(-1)!.sequence, source: { id: 'changes', label: 'Changes', content: JSON.stringify(journal.filter(item => item.sequence > after)) } })
    const first = await registry.collect({ changes: { after: 0, read } })
    registry.set(fact('second')); journal.push({ sequence: 2, content: 'later' })
    expect(empty.sources).toEqual([])
    expect(first.sources[0].content).toBe('first')
    expect(first.changes).toEqual({ after: 0, through: 1 })
    expect((await registry.collect({ changes: { after: 0, read } })).sources[1].content).toContain('changed')
    expect(first.sources[1].content).not.toContain('later')
    expect(snapshotContextAttachments(first.sources.map(({ updateFormat, ...s }) => ({ ...s, update_format: updateFormat })))[0].content).toBe('first')
  })
  it('expresses removal and restoration, ignores stale cleanup, surfaces reader failures', async () => {
    const registry = new ContextRegistry('app:user:session')
    const stale = registry.register('page', () => fact('old'))
    const cleanup = registry.register('page', () => fact('new'))
    stale()
    expect((await registry.collect()).sources[0].content).toBe('new')
    cleanup()
    expect((await registry.collect()).sources[0].action).toBe('remove')
    registry.register('page', () => fact('restored'))
    expect((await registry.collect()).sources[0].action).toBe('restore')
    registry.register('failure', () => { throw new Error('source unavailable') })
    await expect(registry.collect()).rejects.toThrow('source unavailable')
  })
})

it('captures synchronous reader values and object cursors before yielding', async () => {
  const registry = new ContextRegistry('scope')
  const source = fact('before')
  registry.register('page', () => source)
  let resolve!: (value: {through: {sequence: number}}) => void
  const returned = new Promise<{through:{sequence:number}}>(done => {resolve=done})
  const after = {sequence:0}
  const pending = registry.collect({changes:{after,read: cursor => {
    expect(cursor.sequence).toBe(0)
    cursor.sequence = 7 // The reader cannot mutate the saved lower bound either.
    return returned
  }}})
  source.content = 'after'
  after.sequence = 9
  resolve({through:{sequence:1}})
  const batch = await pending
  expect(batch.sources[0].content).toBe('before')
  expect(batch.changes).toEqual({after:{sequence:0},through:{sequence:1}})
})
it('restores complete sources without requiring an optional update format', async () => {
  const registry = new ContextRegistry('scope')
  registry.remove('page','Page')
  registry.set({id:'page',label:'Page',content:'restored'})
  let batch = await registry.collect()
  expect(batch.sources[0]).toMatchObject({action:'restore',updateFormat:'snapshot'})
  registry.remove('page','Page')
  registry.register('page',()=>({id:'page',label:'Page',content:'dynamic'}))
  batch = await registry.collect()
  expect(()=>snapshotContextAttachments(batch.sources.map(({updateFormat,...s})=>({...s,update_format:updateFormat})))).not.toThrow()
})
