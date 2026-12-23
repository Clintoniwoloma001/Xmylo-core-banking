import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/reddit-sans';
import '@fontsource-variable/bricolage-grotesque';
import './styles.css';
import { App } from './App';
import { startPwa } from './pwa';

startPwa();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
