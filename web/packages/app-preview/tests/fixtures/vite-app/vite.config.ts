import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

import { bladeAppPreview } from "../../../src/vite"

export default defineConfig({
  plugins: [react(), bladeAppPreview()],
})
