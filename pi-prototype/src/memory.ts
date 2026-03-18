import { readFile } from "node:fs/promises"
import { join } from "node:path"

import type { PiExtensionFactory as ExtensionFactory } from "./pi-shim.js"

/**
 * Reads MEMORY.md index and returns formatted content for injection,
 * or undefined if the file doesn't exist or is empty.
 */
export async function readMemoryIndex(memoryDir: string): Promise<string | undefined> {
  try {
    const content = await readFile(join(memoryDir, "MEMORY.md"), "utf8")
    const trimmed = content.trim()
    return trimmed.length > 0 ? trimmed : undefined
  } catch {
    return undefined
  }
}

/**
 * Formats MEMORY.md content as a `<system-reminder>` block for injection
 * into the first user message.
 */
export function formatMemoryReminder(memoryContent: string): string {
  return `<system-reminder>\n以下是你的长期记忆索引：\n\n${memoryContent}\n</system-reminder>`
}

/**
 * Reads MEMORY.md and returns a formatted reminder string, or undefined.
 */
export async function injectMemoryReminder(memoryDir: string): Promise<string | undefined> {
  const content = await readMemoryIndex(memoryDir)
  return content ? formatMemoryReminder(content) : undefined
}

/**
 * Extension that injects MEMORY.md content into the first user prompt
 * via a system-reminder message at session start.
 */
export function createMemoryInjectionExtension(memoryDir: string): ExtensionFactory {
  return (pi) => {
    let injected = false

    pi.on("before_agent_start", async () => {
      if (injected) {
        return
      }
      injected = true

      const reminder = await injectMemoryReminder(memoryDir)
      if (!reminder) {
        return
      }

      return {
        message: {
          customType: "memory-injection",
          content: reminder,
          display: false,
        },
      }
    })
  }
}
