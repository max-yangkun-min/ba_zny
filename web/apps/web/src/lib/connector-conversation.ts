import { getBootstrappedClient, registerCreatedSession } from "@/agent"
import type { AccountConnector } from "@blade-hq/agent-client/internal"

export async function startConnectorConversation(
  connector: Pick<AccountConnector, "name" | "display_name"> | undefined,
  onCreated: (sessionId: string) => void,
): Promise<boolean> {
  const result = await getBootstrappedClient().connectors.startGeneration({ connector, initiator: "ui", onCreated: ({ session_id, intent }) => {
    const now = new Date().toISOString()
    registerCreatedSession({ id: session_id, intent, solution_id: "connector_generate", status: "created", created_at: now, updated_at: now, is_persistent: true, initiator: "ui" })
    onCreated(session_id)
  } })
  return result.sent
}
