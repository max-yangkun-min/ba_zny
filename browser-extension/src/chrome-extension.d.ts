/// <reference types="vite/client" />

declare namespace chrome {
  namespace runtime {
    const onMessage: {
      addListener(listener: (message: any, sender?: any, sendResponse?: any) => void): void
      removeListener(listener: (message: any, sender?: any, sendResponse?: any) => void): void
    }
    function sendMessage(message: any): Promise<any>
  }
  namespace tabs {
    interface Tab {
      id?: number
      windowId?: number
      title?: string
      url?: string
    }
    function query(queryInfo: any): Promise<Tab[]>
  }
}
