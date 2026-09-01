import { clsx, type ClassValue } from "clsx"

/** 合并 className（SDK 内不引入 tailwind-merge，按序拼接即可）。 */
export function cn(...inputs: ClassValue[]): string {
  return clsx(inputs)
}

/** 复制文本到剪贴板，返回是否成功。
 * 与 apps/web/src/agent/lib/utils.ts 保持同名同签名和相同降级语义。
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined
  if (clipboard && typeof clipboard.writeText === "function") {
    try {
      await clipboard.writeText(text)
      return true
    } catch {
      // fall through to the textarea fallback
    }
  }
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
