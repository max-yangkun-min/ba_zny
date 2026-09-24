import { describe, expect, it } from "vitest"
import type { ChatMessage, MemoryRefInfo } from "../../schemas/message"
import { collectMemoryRefs } from "@blade-hq/agent-react/internal"

const firstRef: MemoryRefInfo = {
  id: 1,
  content_preview: "第一次经验",
}
const secondRef: MemoryRefInfo = {
  id: 2,
  content_preview: "第二次经验",
  skill_name: "报告分析",
}

function assistantMessage(memory_refs?: MemoryRefInfo[]): ChatMessage {
  return { role: "assistant", content: "回复", memory_refs }
}

describe("历史经验引用", () => {
  it("合并同一助手轮次不同消息片段中的经验", () => {
    expect(
      collectMemoryRefs([
        assistantMessage(),
        assistantMessage([firstRef]),
        assistantMessage([secondRef]),
      ]),
    ).toEqual([firstRef, secondRef])
  })

  it("按经验 ID 去重并保留首次出现顺序", () => {
    expect(
      collectMemoryRefs([
        assistantMessage([firstRef, secondRef]),
        assistantMessage([{ ...firstRef, content_preview: "重复经验" }]),
      ]),
    ).toEqual([firstRef, secondRef])
  })
})
