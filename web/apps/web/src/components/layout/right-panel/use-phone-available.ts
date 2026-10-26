import { getClient } from "@/agent/api/client"
import { useUiStore } from "@/agent/stores/ui-store"
import { useQuery } from "@tanstack/react-query"

/**
 * 本会话有没有"已启用且在线或曾经启用"的手机——决定右侧「手机」页签存不存在。
 *
 * 判定只问一次会话手机列表，不在前端另算一遍"哪台算启用"：那是 `phoneState`
 * 的活，而它只在 SDK 里有一份。
 *
 * 这里刻意**不**要求手机此刻在线：手机掉线时页签应该留着，用户点进去能看到
 * "手机没连上"的原因，而不是页签凭空消失。
 */
export function usePhoneAvailable(activeSessionId: string | null | undefined): boolean {
  // 用户点过「显示」就够让页签出现，不需要同时勾选。
  // 这两个动作问的是不同的问题：勾选是"智能体能不能操作这台手机"，显示是
  // "我想不想看一眼屏幕"。要求先勾选才能看画面，等于逼用户把控制权也交出去。
  const selectedForPreview = useUiStore((state) =>
    Boolean(activeSessionId && state.phoneSelectedSessionId === activeSessionId),
  )
  const { data = false } = useQuery({
    queryKey: ["phone-available", activeSessionId ?? ""],
    queryFn: async () => {
      if (!activeSessionId) return false
      const phones = await getClient().phones.listForSession(activeSessionId)
      return phones.phones.some((phone) => phone.enabled)
    },
    enabled: Boolean(activeSessionId),
    staleTime: 30_000,
    // 用户在输入框里勾上手机之后，页签应该立刻出现。
    refetchOnWindowFocus: true,
  })
  return selectedForPreview || data
}
