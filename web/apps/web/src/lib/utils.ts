import { type ClassValue, clsx } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

/** 用来决定快捷键提示显示 ⌘ 还是 Ctrl。SSR/无 navigator 环境下按非 Mac 处理。 */
export function isMacPlatform(): boolean {
  return typeof navigator !== "undefined" && /Mac/i.test(navigator.platform)
}

/** 复制文本到剪贴板，返回是否成功；不安全上下文（HTTP 非 localhost）走 execCommand 降级。
 * 与 @blade-hq/agent-react/src/lib/utils.ts 的同名函数保持同签名与相同降级语义。 */
export async function copyToClipboard(text: string): Promise<boolean> {
  const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined
  if (clipboard && typeof clipboard.writeText === "function") {
    try {
      await clipboard.writeText(text)
      return true
    } catch {
      // fall through to textarea fallback
    }
  }
  // Fallback for insecure contexts (HTTP non-localhost)
  if (typeof document === "undefined" || typeof document.execCommand !== "function") {
    return false
  }
  const textarea = document.createElement("textarea")
  textarea.value = text
  textarea.style.position = "fixed"
  textarea.style.opacity = "0"
  document.body.appendChild(textarea)
  textarea.select()
  try {
    return document.execCommand("copy")
  } finally {
    document.body.removeChild(textarea)
  }
}
