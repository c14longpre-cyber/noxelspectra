import './translationGuard'; // avant React : voir le fichier
import './siteNoxel'; // avant React : ?site= venu de NOXEL SEO, lu puis retiré de l'adresse
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import './noxel-shell.css'
import App from './App.tsx'
import { ConsentedAnalytics } from './components/consent/ConsentedAnalytics'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
    <ConsentedAnalytics />
  </StrictMode>,
)
