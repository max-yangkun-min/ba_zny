import { type ClassValue, clsx } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

/** Kept signature-compatible with @blade-hq/agent-react/src/lib/utils.ts; keep implementations in sync. */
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
