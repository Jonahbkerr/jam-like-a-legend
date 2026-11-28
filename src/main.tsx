import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { syncSettings } from './state/library'
import { PROGRESS_KEY, mergeProgressText } from './state/progress'

// progress and kit settings come from the song library first, so every port and
// build of the app starts from the same ones (this browser's progress is merged in)
void syncSettings({ [PROGRESS_KEY]: mergeProgressText }).finally(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
})
