import type { MemoriesResource } from "../../client/resources/memories"
import { getClient } from "./client"
export type * from "../../client/resources/memories"
const r = (): MemoriesResource => getClient().memories
export const createMemory = (...args: Parameters<MemoriesResource["createMemory"]>) => r().createMemory(...args)
export const listMemories = (...args: Parameters<MemoriesResource["listMemories"]>) => r().listMemories(...args)
export const getMemory = (...args: Parameters<MemoriesResource["getMemory"]>) => r().getMemory(...args)
export const updateMemory = (...args: Parameters<MemoriesResource["updateMemory"]>) => r().updateMemory(...args)
export const patchMemory = (...args: Parameters<MemoriesResource["patchMemory"]>) => r().patchMemory(...args)
export const deleteMemory = (...args: Parameters<MemoriesResource["deleteMemory"]>) => r().deleteMemory(...args)
export const batchMemories = (...args: Parameters<MemoriesResource["batchMemories"]>) => r().batchMemories(...args)
