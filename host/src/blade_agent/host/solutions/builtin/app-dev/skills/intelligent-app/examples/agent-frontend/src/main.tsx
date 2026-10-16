import { BladeProvider } from "@blade-hq/agent-react"
import "@blade-hq/agent-react/style.full.css"
import "./layout.css"
import { createRoot } from "react-dom/client"
import { App } from "./App"
import { client } from "./blade.tsx"

createRoot(document.querySelector("#root")!).render(
  client ? (
    <BladeProvider client={client}>
      <App />
    </BladeProvider>
  ) : (
    <App />
  ),
)
