import React from "react"
import { createRoot } from "react-dom/client"

import { SaveButton } from "./components/SaveButton"

createRoot(document.querySelector("#root")!).render(<SaveButton version={React.version} />)
