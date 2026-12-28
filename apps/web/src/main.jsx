import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './tokens.css';
import './styles.css';
import './mobility.css';
import './scenes.css';
import './micro.css';
import './page-motion.css';
// Professional palette & component refinement for the app (the landing page has its own styles).
import './refine.css';
import './micro.js';

// The worker caches nothing, so it is safe in development too, where push can then be tried.
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
}

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
