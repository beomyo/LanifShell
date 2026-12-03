import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ErrorBoundary } from './components/common/ErrorBoundary'
import App from './App'
import { installDebugForwarding } from './lib/debugForward'
import { bootLocale, applyLanguage } from './lib/i18n'
import './styles/global.css'
// After global.css on purpose: the dialog footer alignment and the compact
// empty state override rules there and have to win on source order.
import './styles/dialogs.css'
import './styles/monitorNav.css'
import '@xterm/xterm/css/xterm.css'

// Before the tree mounts, so an error thrown during the first render is
// already being forwarded when it happens. Main drops these unless debug mode
// is on.
installDebugForwarding()

// Apply the last theme the renderer saw BEFORE React's first render. The saved
// theme itself lives in the data file behind an async IPC round trip, so
// waiting for it meant every launch painted the default dark palette first and
// flipped to light a moment later.
try {
  const savedTheme = localStorage.getItem('lanifshell-theme')
  if (savedTheme === 'light' || savedTheme === 'dark') {
    document.documentElement.setAttribute('data-theme', savedTheme)
  }
} catch {
  /* private mode: the default palette stands until the data file arrives */
}

// One IPC round trip before the first render, so that render is already in the
// chosen language instead of flashing English. bootLocale never throws.
await bootLocale()
// Chinese is the only language this build ships; bootLocale may have loaded a
// different pack from an older data file.
await applyLanguage('zh-CN')

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>
)
