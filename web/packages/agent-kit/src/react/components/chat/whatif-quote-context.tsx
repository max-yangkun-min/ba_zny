import { createContext, type ReactNode, useContext, useMemo } from "react"

interface WhatIfQuoteContextValue {
  onJumpToStep?: (stepNumber: number) => void
}

const WhatIfQuoteContext = createContext<WhatIfQuoteContextValue>({})

/**
 * Provide a callback used by `WhatIfUserBubble`'s quote chip to navigate to
 * the corresponding step card. Host apps (ship-attack) mount this provider
 * near the chat view and wire it to their step selector.
 */
export function WhatIfQuoteProvider({
  onJumpToStep,
  children,
}: {
  onJumpToStep?: (stepNumber: number) => void
  children: ReactNode
}) {
  const value = useMemo(() => ({ onJumpToStep }), [onJumpToStep])
  return <WhatIfQuoteContext.Provider value={value}>{children}</WhatIfQuoteContext.Provider>
}

export function useWhatIfQuoteContext(): WhatIfQuoteContextValue {
  return useContext(WhatIfQuoteContext)
}
