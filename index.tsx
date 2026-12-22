import React from 'react';
import { hydrateRoot, createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import AppShell from './AppRouter';
import { installChunkPreloadRecovery } from './utils/chunkReload';
import './styles.css';
import './styles/adsense-fix.css'; // after styles.css: it overrides some of its ad rules

// A lazy chunk's JS or CSS that fails to preload (stale hashes after a deploy)
// reloads the page once instead of surfacing an error.
installChunkPreloadRecovery(window);

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error("Could not find root element to mount to");
}

const app = (
  <React.StrictMode>
    <BrowserRouter>
      <AppShell />
    </BrowserRouter>
  </React.StrictMode>
);

// The "/" route is served with the homepage prerendered into #root, so hydrate
// it; every other route is served with an empty #root, so render fresh.
if (rootElement.firstElementChild) {
  hydrateRoot(rootElement, app);
} else {
  createRoot(rootElement).render(app);
}
