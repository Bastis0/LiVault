import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Toaster } from 'sonner'
import '@fontsource-variable/instrument-sans'
import '@fontsource-variable/albert-sans'
import './index.css'
import App from './App.tsx'
import { applyDesign } from './shared/design'
import { storedDesign } from './lib/utils'

// Last design used in this browser, so the login page already matches.
applyDesign(storedDesign())

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
    <Toaster 
      position="bottom-right" 
      richColors
      closeButton
    />
  </StrictMode>,
)
