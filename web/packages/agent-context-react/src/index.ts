import { createContext, createElement, useContext, useLayoutEffect, useRef, type ReactNode } from 'react'
import type { ContextRegistry, ContextSource } from '@blade-hq/agent-context'

const RegistryContext = createContext<ContextRegistry | null>(null)

export function ContextProvider({ registry, children }: { registry: ContextRegistry; children: ReactNode }) {
  return createElement(RegistryContext.Provider, { value: registry }, children)
}

export function useContextRegistry(): ContextRegistry {
  const registry = useContext(RegistryContext)
  if (!registry) throw new Error('useContextRegistry needs ContextProvider')
  return registry
}

/** Publish complete facts on commit, without collecting changes or sending inputs. */
export function useContextSource(source: ContextSource | null): void {
  const registry = useContextRegistry()
  const current = useRef(source)
  const id = source?.id
  useLayoutEffect(() => {
    if (!id) return
    return registry.register(id, () => current.current!)
  }, [registry, id])
  useLayoutEffect(() => {
    current.current = source
    if (source) registry.set(source)
  })
}
