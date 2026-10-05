import { useLayoutEffect, useRef } from "react"
import type { BladeClient } from "@blade-hq/agent-client"
import { onInputCachesReset } from "../chat/runtime/input-cache-reset"
import { useEffectEvent } from "../lib/use-effect-event"
import { createReferenceCandidateController, type ReferenceCandidateSources } from "./lib/reference-candidates"

/** One controller per editor; source callbacks always use the current host services. */
export function useReferenceCandidates(getScope: () => readonly [BladeClient, unknown, unknown, unknown], sources: ReferenceCandidateSources) {
  const readScope = useEffectEvent(getScope)
  const plugins = useEffectEvent((query: string) => sources.plugins?.(query) ?? Promise.resolve([]))
  const kbs = useEffectEvent(sources.kbs)
  const topics = useEffectEvent(sources.topics)
  const files = useEffectEvent(sources.files)
  const ref = useRef<ReturnType<typeof createReferenceCandidateController> | null>(null)
  if (!ref.current) ref.current = createReferenceCandidateController(readScope, { plugins, kbs, topics, files })
  const controller = ref.current
  const [client, identity, session, topic] = getScope()
  // Cookie-auth hosts may change identity without changing client.token.
  useLayoutEffect(() => onInputCachesReset(client, controller.cancel), [client, controller])
  // Fixed host scope tuple: client, auth identity, session and topic.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Scope changes invalidate requests even when controller stays stable.
  useLayoutEffect(() => () => controller.cancel(), [controller, client, identity, session, topic])
  return controller
}
