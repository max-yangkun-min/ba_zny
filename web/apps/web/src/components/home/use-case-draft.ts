import { queryKeys } from "@/lib/query-keys"
import { useCallback, useEffect, useRef } from "react"
import { useQuery } from "@tanstack/react-query"
import { useLocation, useSearch } from "wouter"
import { caseDetailKey, readCase, type HomeCase } from "@/agent/api/home-cases"
import { listInstalledRegistrySkills, type InstalledRegistrySkill } from "@/agent/api/skills"
import { useAuthStore } from "@/agent/stores/auth-store"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import type { HomeSuggestionDraft } from "./HomeInput"

function caseDraft(item: HomeCase, installed: InstalledRegistrySkill[] | undefined): HomeSuggestionDraft {
  const id = item.skills[0]
  const skill = installed?.find((option) => option.id === id)
  return {
    prompt: item.prompt,
    ...(id ? { skill: { id, name: skill?.display_name?.trim() || skill?.name || id.split("/").at(-1) || id, installed: Boolean(skill) } } : {}),
  }
}

export function useHomeCaseDraft(onUse: (draft: HomeSuggestionDraft) => void) {
  const search = useSearch()
  const [location, navigate] = useLocation()
  const id = new URLSearchParams(search).get("use_case")
  const userId = useAuthStore((state) => state.user?.id)
  const caseMode = usePackProfileStore((state) => state.profile?.home?.content === "cases" && !state.profile.hidden.includes("home.suggestions"))
  const installed = useQuery({
    queryKey: [...queryKeys.skills.bladehubInstalled, userId],
    queryFn: ({ signal }) => listInstalledRegistrySkills({ signal }),
    enabled: Boolean(userId) && (Boolean(id) || caseMode),
  })
  const useItem = useCallback((item: HomeCase) => onUse(caseDraft(item, installed.data)), [onUse, installed.data])
  const item = useQuery({
    queryKey: caseDetailKey(id),
    queryFn: ({ signal }) => readCase(id!, signal),
    enabled: Boolean(id),
  })
  const consumed = useRef<string | null>(null)
  useEffect(() => {
    if (!id) {
      consumed.current = null
      return
    }
    if (consumed.current === id || !item.data) return
    consumed.current = id
    useItem(item.data)
    const params = new URLSearchParams(search)
    params.delete("use_case")
    const query = params.toString()
    navigate(query ? `${location}?${query}` : location, { replace: true })
  }, [id, item.data, location, navigate, useItem, search])
  return useItem
}
