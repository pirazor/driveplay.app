import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import '@fontsource-variable/manrope';
import './index.css';
import { settingsStore } from './lib/settings';
import { preloadEngine } from './player/createEngine';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// Once the first screen is up, fetch the player code so the first tap starts instantly.
window.setTimeout(() => preloadEngine(settingsStore.get().engine), 600);
