import type { ChatMessage, MemoryRefInfo } from "../../schemas/message"

export function collectMemoryRefs(messages: ChatMessage[]): MemoryRefInfo[] {
  const refsById = new Map<MemoryRefInfo["id"], MemoryRefInfo>()
  for (const message of messages) {
    if (!Array.isArray(message.memory_refs)) continue
    for (const ref of message.memory_refs) {
      if (!refsById.has(ref.id)) refsById.set(ref.id, ref)
    }
  }
  return [...refsById.values()]
}
