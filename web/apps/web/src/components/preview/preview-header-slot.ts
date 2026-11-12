import { createContext, useContext } from "react"

export const PreviewHeaderToolsContext = createContext<HTMLDivElement | null>(null)

export function usePreviewHeaderToolsHost() {
  return useContext(PreviewHeaderToolsContext)
}
