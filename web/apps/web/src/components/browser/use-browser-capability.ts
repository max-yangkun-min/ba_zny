import type { BrowserCapability } from "@blade-hq/agent-client"
import { apiFetch } from "@/agent"
import { useQuery } from "@tanstack/react-query"

export function useBrowserCapability(sessionId: string | null | undefined, permitted: boolean, isStreaming: boolean) {
  return useQuery({
    queryKey: ["browser-capability", sessionId],
    queryFn: () => apiFetch<BrowserCapability>(`/api/sessions/${encodeURIComponent(sessionId!)}/browser/capability`, { method: "GET" }),
    enabled: Boolean(sessionId) && permitted,
    // This is a read-only policy refresh, never a Chrome health/wake request.
    refetchInterval: isStreaming ? 5000 : false,
    refetchOnWindowFocus: true,
    staleTime: 3000,
    retry: 1,
  })
}
