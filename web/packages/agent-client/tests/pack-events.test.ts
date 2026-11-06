import { describe, expect, it } from "vitest"
import { ClientProjectionBuilder } from "../src/shared/projection/builder"
import { projectHistory } from "../src/shared/projection/history"
import { packEventTitle } from "../src/shared/pack-events"

describe("pack event provenance", () => {
  it("produces the same source block in live events and persisted history", () => {
    const source = { pack: "cases", version: "1", title: "案件台", event_id: "e1", tag: "case:1234" }
    const history = projectHistory([{ kind: "message", id: "m1", message: {
      role: "user", content: "法院传票", _start_reason: "pack-event", _pack_event: source,
    } }])
    const builder = new ClientProjectionBuilder()
    const updates = builder.processBatch([{ type: "user:message", payload: {
      entry_id: "m1", content: "法院传票", start_reason: "pack-event", pack_event: source,
    } }])
    const live = (updates as Array<{ turn: { blocks: unknown[] } }>)[0].turn
    expect(live.blocks).toEqual(history[0].blocks)
    expect(packEventTitle({ blocks: history[0].blocks })).toBe("来自『案件台』的事件")
  })
})
