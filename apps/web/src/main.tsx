import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './index.css';
import { initializeLocale } from './i18n.ts';

const disposeLocale = await initializeLocale();
if (import.meta.hot) import.meta.hot.dispose(disposeLocale);

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root in index.html');
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
