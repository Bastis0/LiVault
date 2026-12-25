import React from "react"
import ReactDOM from "react-dom/client"
import { LockGate } from "./components/LockGate"
import "@fontsource-variable/instrument-sans"
import "@fontsource-variable/albert-sans"
import "./index.css"

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <LockGate />
  </React.StrictMode>,
)
