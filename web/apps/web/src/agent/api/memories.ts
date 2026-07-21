import { MemoriesResource } from "./resources/memories"
import { getClient } from "./client"
export type * from "./resources/memories"
let inst: MemoriesResource | null = null
const r = (): MemoriesResource => {
  inst ??= new MemoriesResource(getClient())
  return inst
}
export const createMemory = (...args: Parameters<MemoriesResource["createMemory"]>) => r().createMemory(...args)
export const listMemories = (...args: Parameters<MemoriesResource["listMemories"]>) => r().listMemories(...args)
export const getMemory = (...args: Parameters<MemoriesResource["getMemory"]>) => r().getMemory(...args)
export const updateMemory = (...args: Parameters<MemoriesResource["updateMemory"]>) => r().updateMemory(...args)
export const patchMemory = (...args: Parameters<MemoriesResource["patchMemory"]>) => r().patchMemory(...args)
export const deleteMemory = (...args: Parameters<MemoriesResource["deleteMemory"]>) => r().deleteMemory(...args)
export const batchMemories = (...args: Parameters<MemoriesResource["batchMemories"]>) => r().batchMemories(...args)
