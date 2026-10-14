import type { BladeClient, MessageRef } from "@blade-hq/agent-client"
import { onInputCachesReset } from "../../chat/runtime/input-cache-reset"
import type { PluginSuggestionItem, PluginSuggestionError } from "../extensions/plugin-mention"

// Account packages are prepared on the cold catalog path, never on each prefix.
const accountPreparation = new WeakMap<BladeClient, { token: string | null | undefined; ready: Promise<unknown> }>()
const registeredClients = new WeakSet<BladeClient>()

// An empty field is a clear operation only when the previous turn selected items.
export function pluginRefsForSend(refs: MessageRef[], turns: readonly { role: string; refs?: MessageRef[] | null }[] = []): MessageRef[] | undefined {
  const latest = [...turns].reverse().find((turn) => turn.role === "user")
  return refs.length || latest?.refs?.length ? refs : undefined
}

function prepareAccount(client: BladeClient): Promise<unknown> {
  if (!registeredClients.has(client)) {
    registeredClients.add(client)
    onInputCachesReset(client, () => accountPreparation.delete(client))
  }
  const current = accountPreparation.get(client)
  if (current && current.token === client.token) return current.ready
  const ready = client.plugins.catalog().catch((error) => {
    accountPreparation.delete(client)
    throw error
  })
  accountPreparation.set(client, { token: client.token, ready })
  return ready
}

export async function getPluginSuggestionItems(client: BladeClient, session: string | null | undefined, query: string, pendingPlugins: readonly string[] = []): Promise<Array<PluginSuggestionItem | PluginSuggestionError>> {
  if (!session && pendingPlugins.length === 0) return []
  const path = session ? `/api/sessions/${encodeURIComponent(session)}/plugin-tools/mentions` : "/api/plugin-mentions/mentions"
  try {
  if (!session) await prepareAccount(client)
  const data = await client.json<{ items: Omit<PluginSuggestionItem, "kind" | "name">[]; errors: string[] }>("POST", path, { arguments: { query, cursor: "" }, ...(!session ? { plugin_selection: pendingPlugins } : {}) })
  return [...data.items.map((item) => ({ ...item, kind: "plugin" as const, name: item.label })), ...data.errors.map((message) => ({ kind: "pluginError" as const, message }))]
  } catch { return [{ kind: "pluginError", message: "插件条目暂时无法加载，请重新输入 @ 重试" }] }
}
