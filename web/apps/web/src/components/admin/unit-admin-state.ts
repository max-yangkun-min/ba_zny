import { useQuery } from "@tanstack/react-query"
import { getClient } from "@/agent/api/client"
import { queryKeys } from "@/lib/query-keys"

export function useUnitAdminState(enabled = true) {
  return useQuery({
    queryKey: queryKeys.admin.unit,
    queryFn: ({ signal }) => getClient().admin.unit.get({ signal }),
    enabled,
  })
}
