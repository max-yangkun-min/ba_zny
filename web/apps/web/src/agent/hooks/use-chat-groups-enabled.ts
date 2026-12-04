import { usePackProfileStore } from "../stores/pack-profile-store"

export function useChatGroupsEnabled(): boolean {
  return usePackProfileStore((state) => !state.profile?.hidden.includes("chat.groups"))
}
