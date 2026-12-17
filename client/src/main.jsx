// ─────────────────────────────────────────────────────────────
// src/main.jsx  —  Sellspark Connect entry point
// ─────────────────────────────────────────────────────────────

import './utils/istTime';   // first: every date / time on screen in India time (IST)
import { installNativeDownloads } from './native/downloads';
import { installDesktopPrint } from './components/ui/printHtml';
import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { Toaster } from 'react-hot-toast';

import App from './App';
import { AuthProvider } from './context/AuthContext';
import { setupPwa } from './pwa';
import './index.css';

setupPwa();                 // installable app + offline page
installNativeDownloads();   // inside the Android app: files made in the page go to Downloads
installDesktopPrint();      // Sellspark for Windows: print preview as a PDF

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    {/* BrowserRouter → AuthProvider (useAuth everywhere) → App */}
    <BrowserRouter>
      <AuthProvider>
        <App />
        {/* Toaster mounts once, notifications work app-wide */}
        <Toaster position="top-right" toastOptions={{ duration: 3000 }} />
      </AuthProvider>
    </BrowserRouter>
  </React.StrictMode>
);
