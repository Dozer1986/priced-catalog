import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { TrackerApp } from './tracker/TrackerApp';
import { alertUnhandled } from './tracker/unhandled';
import { registerServiceWorker } from './tracker/serviceWorker';

// A scope is a URL prefix, so each standalone tool needs its own registration to open offline.
window.addEventListener('load', () => registerServiceWorker('tracker', 'handrail-measure.html', 'room-design.html', 'backsplash.html'));
window.addEventListener('unhandledrejection', alertUnhandled);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <TrackerApp />
  </StrictMode>
);
