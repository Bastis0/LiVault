import path from "path"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"
import { inspectAttr } from 'kimi-plugin-inspect-react'

// https://vite.dev/config/
export default defineConfig({
  base: './',
  plugins: [inspectAttr(), react()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  build: {
    chunkSizeWarningLimit: 700,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return;
          const parts = id.split('node_modules/')[1]?.split('/');
          if (!parts || parts.length === 0) return;
          const scope = parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];
          if (scope === 'detect-node-es') return;
          return `vendor/${scope.replace('@', '').replace('/', '-')}`;
        },
      },
    },
  },
  server: {
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true,
        timeout: 600000, // 10 Minuten
        proxyTimeout: 600000,
      },
    },
  },
});
