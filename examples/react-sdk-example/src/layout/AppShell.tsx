import { HeaderBar } from "./HeaderBar"
import { SessionSidebar } from "./SessionSidebar"
import { ChatColumn } from "./ChatColumn"
import { InspectorColumn } from "./InspectorColumn"

export function AppShell() {
  return (
    <div className="flex h-full flex-col">
      <HeaderBar />
      <div className="grid min-h-0 flex-1 grid-cols-[240px_1fr_300px]">
        <SessionSidebar />
        <ChatColumn />
        <InspectorColumn />
      </div>
    </div>
  )
}
