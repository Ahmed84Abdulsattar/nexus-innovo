import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App';
import './styles/tailwind.css';
import { applyTheme, initialTheme } from './app/theme';

applyTheme(initialTheme(), false);

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root element');

async function start(rootElement: HTMLElement) {
  // Dev only: MSW answers /v1/config (always without a map key), /v1/projects and /v1/projects/summary
  // with sample data, so the app runs with no API. The real map key comes only from the API's /v1/config.
  // `import.meta.env.DEV` is false in a build, so this branch, MSW and the sample data are dropped.
  // VITE_USE_MOCKS=false (dev only, docs/04) turns the mocks off so the real local API answers.
  if (import.meta.env.DEV && import.meta.env.VITE_USE_MOCKS !== 'false') {
    try {
      const { startMockWorker } = await import('./test/browser');
      await startMockWorker();
    } catch (error) {
      // The app still renders; requests then go to the real API base, which may not exist yet.
      console.warn('Dev mock API (MSW) could not start:', error);
    }
  }
  createRoot(rootElement).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void start(root);
