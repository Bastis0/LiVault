import react from "@vitejs/plugin-react"
import pkg from "./package.json"
import { defineConfig } from "vite"


// Desktop frontend only: the Tauri CLI drives dev/build and expects
// a Vite dev server on the default port (5173).
// Single source for the version shown in the sidebar: package.json.
export default defineConfig({
  plugins: [react()],
  define: { __APP_VERSION__: JSON.stringify(`v${pkg.version}`) },
  // app/src/shared is used from here too: always take this project's React, never app/node_modules.
  resolve: { dedupe: ["react", "react-dom"] },
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
  },
  build: {
    outDir: "dist",
  },
})
