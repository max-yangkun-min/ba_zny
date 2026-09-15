import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

/**
 * 合并 className：clsx 处理条件写法，twMerge 消掉互相冲突的 Tailwind 工具类。
 *
 * tailwind-merge 用 3.x：本包的样式由 Tailwind 4 编译，2.x 只认 3.x 的类名词表，
 * v4 新增或改过语义的类（`outline-hidden`、`rounded-4xl`、`size-*`）它看不出冲突，
 * 会两条都留下、再交给 CSS 输出顺序决定——那正是 cn 要消掉的东西。
 *
 * 只有 clsx 时，接入方传进来的 `p-0` 与组件内部的 `p-4` 会同时落在元素上，
 * 谁生效取决于 CSS 输出顺序——SDK 自己编译的那份里 p-4 在前、宿主的那份里
 * 又反过来，同一个类名组合在不同宿主里表现不一致。twMerge 按"后者胜"在
 * 类名层就定下来，接入方的类于是稳定覆盖 SDK 默认样式。
 *
 * 因此 SDK 内所有 className 拼接都必须走 cn，且接入方的类放在最后一个参数。
 */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs))
}

/** 复制文本到剪贴板，返回是否成功。
 * 与 apps/web/src/lib/utils.ts 保持同名同签名和相同降级语义。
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
