import { clsx, type ClassValue } from "clsx"

/** 合并 className（SDK 内不引入 tailwind-merge，按序拼接即可）。 */
export function cn(...inputs: ClassValue[]): string {
  return clsx(inputs)
}

/** 复制文本到剪贴板，返回是否成功。 */
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}
