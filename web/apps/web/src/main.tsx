import { configureClient, initSocket, useAuthStore } from "@agent/core"
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { App } from "./App"
import "./app.css"

// Embed mode: accept backend_url from URL params
const params = new URLSearchParams(location.search)
const backendUrl = params.get("backend_url") ?? import.meta.env.VITE_BACKEND_URL ?? ""
configureClient({ baseUrl: backendUrl })

// Zustand persist hydrates synchronously with localStorage.
// After store module is imported, token is already available if user was logged in.
const socketUrl = backendUrl || window.location.origin

// Check auth, then init socket (whether auth succeeds or not, socket must be created)
useAuthStore
  .getState()
  .checkAuth()
  .finally(() => {
    initSocket(socketUrl)
  })

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
