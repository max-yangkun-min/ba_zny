// @vitest-environment jsdom

import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { originalProfile } from "@/agent/test/pack-profile-fixture"
import type { ProfileComponent } from "@blade-hq/agent-client"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { Route, Router, useSearch } from "wouter"
import { memoryLocation } from "wouter/memory-location"
import { RouteTransition } from "../layout/RouteTransition"
import { MobileMiniappMenu } from "./MobileMiniappMenu"

vi.mock("@/components/pack/PackFrame", () => ({
  PackFrame: ({ component, sessionId }: { component: ProfileComponent; sessionId: string }) =>
    <iframe title={component.title} data-session-id={sessionId} />,
}))

it("lists the conversation's miniapps and opens the right_panel deep link in a sheet", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  const profile = originalProfile()
  profile.regions.right.push({
    id: "todo.panel", pack: "todo", title: "待办助手", kind: "iframe", regions: ["right"],
  })
  const route = memoryLocation({ path: "/chat/s1?file=notes.txt", record: true })
  function Conversation() {
    const rightTarget = new URLSearchParams(useSearch()).get("right_panel")
    return <MobileMiniappMenu sessionId="s1" rightTarget={rightTarget} />
  }
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  try {
    usePackProfileStore.setState({ profile })
    await act(async () => {
      root.render(<Router hook={route.hook}><Conversation /></Router>)
    })
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="对话小程序"]')
    expect(trigger).not.toBeNull()
    await act(async () => {
      trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    })
    const entries = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    expect(entries.map((item) => item.textContent)).toEqual(["待办助手"])
    await act(async () => { entries[0].click() })
    expect(route.history?.at(-1)).toBe("/chat/s1?file=notes.txt&right_panel=todo.panel")
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"] iframe[title="待办助手"]')?.getAttribute("data-session-id")).toBe("s1"))

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-slot="sheet-close"]')?.click()
    })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(route.history?.at(-1)).toBe("/chat/s1?file=notes.txt")

    await act(async () => { route.navigate("/chat/s1?right_panel=todo.panel") })
    expect(document.querySelector('[role="dialog"] iframe[title="待办助手"]')).not.toBeNull()
  } finally {
    act(() => root.unmount())
    container.remove()
    usePackProfileStore.setState({ profile: null })
    vi.unstubAllGlobals()
  }
})

it("keeps the pending destination when closing the old conversation's sheet", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  const profile = originalProfile()
  profile.regions.right.push({
    id: "todo.panel", pack: "todo", title: "待办助手", kind: "iframe", regions: ["right"],
  })
  const route = memoryLocation({ path: "/chat/s1?right_panel=todo.panel", record: true })
  const destination = "/pack/todo/todo.board"
  const pending = Promise.withResolvers<void>()
  const load = vi.fn(() => pending.promise)
  const loaders = [{ paths: [destination], component: () => null, isLoaded: () => false, load }]
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  try {
    usePackProfileStore.setState({ profile })
    await act(async () => {
      root.render(
        <Router hook={route.hook}>
          <RouteTransition loaders={loaders}>
            <Route path="/chat/s1"><MobileMiniappMenu sessionId="s1" rightTarget="todo.panel" /></Route>
            <Route path={destination}>待办看板</Route>
          </RouteTransition>
        </Router>,
      )
    })

    await act(async () => { route.navigate(destination) })
    expect(load).toHaveBeenCalledOnce()
    const close = document.querySelector<HTMLButtonElement>('[data-slot="sheet-close"]')
    expect(close).not.toBeNull()
    await act(async () => { close?.click() })
    expect(route.history?.at(-1)).toBe(destination)

    await act(async () => { pending.resolve() })
    expect(container.textContent).toBe("待办看板")
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  } finally {
    act(() => root.unmount())
    container.remove()
    usePackProfileStore.setState({ profile: null })
    vi.unstubAllGlobals()
  }
})
