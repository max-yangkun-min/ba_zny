import type { BladeClient } from "@blade-hq/agent-client"
import { act, fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { SessionMemoryToggle } from "../src/components/SessionMemoryToggle"
import { BladeProvider } from "../src/context"
import { makeFakeClient } from "./helpers"

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function Toggles({
  client,
  sessionId,
  onSaved,
}: {
  client: BladeClient
  sessionId: string
  onSaved: (sessionId: string, enabled: boolean) => void
}) {
  return (
    <BladeProvider client={client}>
      <SessionMemoryToggle sessionId={sessionId} enabled onSaved={onSaved} />
      <SessionMemoryToggle sessionId={sessionId} enabled onSaved={onSaved} />
    </BladeProvider>
  )
}

describe("SessionMemoryToggle", () => {
  it("同一会话的多个入口共享保存锁，切走再返回也不会重复提交", async () => {
    const pending = deferred<{ memory_enabled: boolean }>()
    const updateSessionMemory = vi.fn(() => pending.promise)
    const client = makeFakeClient()
    client.sessions.updateSessionMemory = updateSessionMemory
    const onSaved = vi.fn()
    const view = render(<Toggles client={client} sessionId="session-1" onSaved={onSaved} />)

    const firstSessionInputs = screen.getAllByRole<HTMLInputElement>("checkbox")
    fireEvent.click(firstSessionInputs[0])

    expect(updateSessionMemory).toHaveBeenCalledWith("session-1", false)
    expect(firstSessionInputs.every((input) => input.disabled)).toBe(true)
    fireEvent.click(firstSessionInputs[1])
    expect(updateSessionMemory).toHaveBeenCalledTimes(1)

    view.rerender(<Toggles client={client} sessionId="session-2" onSaved={onSaved} />)
    expect(screen.getAllByRole<HTMLInputElement>("checkbox").every((input) => !input.disabled)).toBe(true)

    view.rerender(<Toggles client={client} sessionId="session-1" onSaved={onSaved} />)
    expect(screen.getAllByRole<HTMLInputElement>("checkbox").every((input) => input.disabled)).toBe(true)

    await act(async () => pending.resolve({ memory_enabled: false }))

    expect(onSaved).toHaveBeenCalledWith("session-1", false)
    expect(screen.getAllByRole<HTMLInputElement>("checkbox").every((input) => !input.disabled)).toBe(true)
  })
})
