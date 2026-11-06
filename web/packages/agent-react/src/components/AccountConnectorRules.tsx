import type { BladeClient } from "@blade-hq/agent-client"
import { useCallback } from "react"
import { ConnectorRulesPanel } from "./ConnectorRulesPanel"

/** One authenticated rules binding for every account authorization type. */
export function AccountConnectorRules({client, name, refresh = 0}: {client: BladeClient; name: string; refresh?: number}) {
  const read = useCallback(() => client.connectors.rules(name), [client, name])
  const update = useCallback((set: Parameters<BladeClient["connectors"]["updateRules"]>[1]) => client.connectors.updateRules(name, set), [client, name])
  return <ConnectorRulesPanel compact key={name} read={read} update={update} refresh={refresh} />
}
