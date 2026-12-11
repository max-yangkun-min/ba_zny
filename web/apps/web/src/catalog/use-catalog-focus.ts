import { useMemo, useState } from "react"
import { tallyCounts, type CatalogFocus, type CatalogGroup } from "./taxonomy"

export function useCatalogFocus(groups: CatalogGroup[], idLists: string[][]) {
  const [focus, setFocus] = useState<CatalogFocus | null>(null)
  const [openId, setOpenId] = useState("")
  const counts = useMemo(() => tallyCounts(groups, idLists), [groups, idLists])
  const safeFocus = focus && counts[focus.groupId] && (counts[focus.groupId]?.total ?? 0) > 0 ? focus : null
  const safeOpen = openId && (counts[openId]?.total ?? 0) > 0 ? openId : ""
  return { focus: safeFocus, openId: safeOpen, counts, setFocus, setOpenId }
}
