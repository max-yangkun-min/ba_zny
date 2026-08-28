import { type ClassValue, clsx } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

/** 用来决定快捷键提示显示 ⌘ 还是 Ctrl。SSR/无 navigator 环境下按非 Mac 处理。 */
export function isMacPlatform(): boolean {
  return typeof navigator !== "undefined" && /Mac/i.test(navigator.platform)
}
