import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './lib/monacoSetup'
import './styles/fonts.css'
import './index.css'
import App from './App.tsx'
import { applyThemeToDocument, getStoredThemeId, getTheme } from './theme'

// Apply the persisted palette before the first React paint to avoid a flash.
applyThemeToDocument(getTheme(getStoredThemeId()))

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
