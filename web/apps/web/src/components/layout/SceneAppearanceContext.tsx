import type { AgentAppearance } from "@/agent/api/public-config"
import { applyAgentAppearance, type AppScene } from "@/lib/app-scene"
import { createContext, type ReactNode, useContext } from "react"

const SceneAppearanceContext = createContext<AgentAppearance | null>(null)

export function SceneAppearanceProvider({
  appearance,
  children,
}: {
  appearance: AgentAppearance
  children: ReactNode
}) {
  return (
    <SceneAppearanceContext.Provider value={appearance}>
      {children}
    </SceneAppearanceContext.Provider>
  )
}

export function useConfiguredScene(scene: AppScene): AppScene {
  const appearance = useContext(SceneAppearanceContext)
  return appearance ? applyAgentAppearance(scene, appearance) : scene
}
