import type { PublishedSolutionRef, SessionInfo } from "@/agent"

export function solutionRouteSegment(solutionId: string): string {
  return encodeURIComponent(solutionId.trim())
}

export function solutionIdFromRoute(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

export function solutionSessionListFilter(solutionId: string, registryId: string | null) {
  return registryId
    ? { solution_registry_id: registryId }
    : { solution_id: solutionId }
}

export function hubSolutionRegistryId(solutionRef: SessionInfo["solution_ref"]) {
  return solutionRef?.source === "hub" ? `${solutionRef.org}/${solutionRef.name}` : null
}

export function publishedSolutionRefId(solutionRef: PublishedSolutionRef): string {
  return solutionRef.source === "hub" ? `${solutionRef.org}/${solutionRef.name}` : solutionRef.name
}

export type NewSessionSolutionInput =
  | { kind: "latest"; solutionRef: PublishedSolutionRef }
  | { kind: "session-snapshot"; sourceSessionId: string }

export function newSessionSolutionInput(
  solutionId: string,
  sourceSessionId: string | null,
  sourceRef: SessionInfo["solution_ref"],
): NewSessionSolutionInput {
  if (sourceSessionId && sourceRef == null) {
    return { kind: "session-snapshot", sourceSessionId }
  }
  return {
    kind: "latest",
    solutionRef: sourceRef ?? solutionRefFromRouteId(solutionId),
  }
}

function solutionRefFromRouteId(solutionId: string): PublishedSolutionRef {
  const [org, name, ...rest] = solutionId.trim().split("/")
  if (org && name && rest.length === 0) {
    return { source: "hub", org, name }
  }
  return { source: "builtin", name: solutionId.trim() }
}
