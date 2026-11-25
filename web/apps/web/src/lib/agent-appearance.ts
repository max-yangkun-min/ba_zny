export interface AgentAppearance {
  name: string
  productName: string
  browserTitle: string
  logoUrl: string
  faviconUrl: string
  softwareFactoryTitle: string
  softwareFactoryLogoUrl: string
  skillEditorTitle: string
  skillEditorLogoUrl: string
  theme: string
}

export const DEFAULT_AGENT_APPEARANCE: AgentAppearance = {
  name: "领铄智能",
  productName: "Blade AI",
  browserTitle: "Blade Agent",
  logoUrl: "/images/logo-icon.png",
  faviconUrl: "/images/scenes/assistant.png",
  softwareFactoryTitle: "软件工厂",
  softwareFactoryLogoUrl: "/images/scenes/software-factory.png",
  skillEditorTitle: "技能开发",
  skillEditorLogoUrl: "/images/scenes/skill-editor.png",
  theme: "blue",
}
