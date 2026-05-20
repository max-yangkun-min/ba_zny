/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_BACKEND_URL?: string
  readonly VITE_BLADE_AGENT_TOKEN?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
