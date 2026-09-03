import { chatProjectsApi } from "@/agent"
import { toast } from "sonner"

/** 创建项目的桌面和移动端入口共用，失败时保留已输入名称并提供重试。 */
export async function promptCreateChatProject(refresh: () => Promise<unknown>): Promise<void> {
  let name = window.prompt("项目名称")?.trim()
  while (name) {
    try {
      await chatProjectsApi.createChatProject({ name })
      try {
        await refresh()
      } catch (error) {
        console.error("[chat-projects] failed to refresh after creation", error)
      }
      return
    } catch (error) {
      const message = error instanceof Error ? error.message : "请稍后再试"
      toast.error(`创建项目失败：${message}`)
      name = window.prompt("创建项目失败，请重试", name)?.trim()
    }
  }
}
