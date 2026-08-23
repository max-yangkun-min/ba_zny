// @vitest-environment jsdom

import { QueryClient, useQueryClient } from "@tanstack/react-query"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it } from "vitest"
import {
  AuthQueryClientProvider,
  getActiveQueryClient,
  replaceAuthenticatedQueryClient,
} from "./auth-query-cache"

it("更换身份缓存时让 Provider 中所有消费者切到新的 QueryClient", async () => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const previous = new QueryClient()
  ;(globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient = previous
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  let observed: QueryClient | undefined

  function Probe() {
    observed = useQueryClient()
    return null
  }

  await act(async () => {
    root.render(
      <AuthQueryClientProvider>
        <Probe />
      </AuthQueryClientProvider>,
    )
  })
  expect(observed).toBe(previous)

  act(() => replaceAuthenticatedQueryClient())

  expect(observed).toBe(getActiveQueryClient())
  expect(observed).not.toBe(previous)

  act(() => root.unmount())
  getActiveQueryClient().clear()
  container.remove()
})
