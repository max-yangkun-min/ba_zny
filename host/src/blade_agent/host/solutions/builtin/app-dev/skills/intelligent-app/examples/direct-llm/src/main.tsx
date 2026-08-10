import { createRoot } from "react-dom/client"
import { App } from "./App"
import "./layout.css"

createRoot(document.querySelector("#root")!).render(<App />)
