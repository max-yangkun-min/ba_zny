import { BladeProvider } from "@blade-hq/agent-react"
import "@blade-hq/agent-react/style.full.css"
import "./layout.css"
import { createRoot } from "react-dom/client"
import { App } from "./App"
// ./blade 是最小版单例，只为开箱能跑；正式项目用 connect-blade-agent-frontend 的
// references/react.md 那一版替换掉它。
import { client } from "./blade.tsx"

createRoot(document.querySelector("#root")!).render(
  // client 为空（地址没配好）时不要渲染 BladeProvider，仍渲染 App 让用户能改地址
  client ? (
    <BladeProvider client={client}>
      <App />
    </BladeProvider>
  ) : (
    <App />
  ),
)
