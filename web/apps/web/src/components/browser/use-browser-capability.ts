import type { BrowserCapability } from "@blade-hq/agent-client"
import { apiFetch } from "@/agent"
import { useQuery } from "@tanstack/react-query"

export function useBrowserCapability(sessionId: string | null | undefined) {
  return useQuery({
    queryKey: ["browser-capability", sessionId],
    queryFn: () => apiFetch<BrowserCapability>(`/api/sessions/${encodeURIComponent(sessionId!)}/browser/capability`, { method: "GET" }),
    enabled: Boolean(sessionId),
    // This is a read-only policy refresh, never a Chrome health/wake request.
    refetchInterval: 5000,
    staleTime: 3000,
    retry: 1,
  })
}
