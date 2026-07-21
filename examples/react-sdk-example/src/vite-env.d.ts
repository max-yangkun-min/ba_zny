/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Blade Agent 后端地址；本地开发留空走 Vite 代理 */
  readonly VITE_BACKEND_URL?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
