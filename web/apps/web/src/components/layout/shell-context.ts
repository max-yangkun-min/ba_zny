import { createContext, useContext } from "react"

export const InShellContext = createContext(false)

export function useIsInShell() {
  return useContext(InShellContext)
}
