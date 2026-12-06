// ─────────────────────────────────────────────────────────────
// src/api/axios.js  —  Configured Axios Instance
// ─────────────────────────────────────────────────────────────
// Every API call goes through this file.
//
// KEY SETTINGS:
//   baseURL: '/api'              → works with Vite's proxy in dev
//   withCredentials: true        → sends httpOnly cookies
//
// INTERCEPTOR MAGIC:
//   When any request returns 401 with code TOKEN_EXPIRED,
//   we automatically call /auth/refresh to get a new access
//   token, then retry the original request.
//   The user never sees a logout unless the refresh also fails.
// ─────────────────────────────────────────────────────────────

import axios from 'axios';

const api = axios.create({
  baseURL: import.meta.env.VITE_API_URL || '/api',
  withCredentials: true,
  headers: {
    'Content-Type': 'application/json',
  },
});
// ── Response Interceptor ─────────────────────────────────────
// Runs after EVERY response (success or error).
// We only care about errors here.

let isRefreshing = false;          // prevents multiple refresh calls
let failedQueue = [];              // requests waiting for refresh

const processQueue = (error) => {
  failedQueue.forEach((promise) => {
    if (error) promise.reject(error);
    else promise.resolve();
  });
  failedQueue = [];
};

// Something that changes a badge (a chat read, a message sent …) →
// "allatone:counts", so the red counts refresh now
const COUNTED = /\/chat(\/|$|\?)/;
let countsTimer = null;
function countsMaybeChanged(cfg) {
  const m = (cfg?.method || 'get').toLowerCase();
  const url = String(cfg?.url || '');
  if (!COUNTED.test(url)) return;
  if (m === 'get') return;
  clearTimeout(countsTimer);
  countsTimer = setTimeout(() => { try { window.dispatchEvent(new Event('allatone:counts')); } catch { /* */ } }, 600);
}

api.interceptors.response.use(
  // If response is successful, pass it through (and tell the badges when it may change them)
  (response) => { countsMaybeChanged(response.config); return response; },

  // If response has an error, we might want to handle it
  async (error) => {
    const originalRequest = error.config;

    // The browser sometimes cancels a request before sending it (seen in the
    // dev build when a Command Center page window opens). A GET only reads,
    // so try it once more. Timeouts ("timeout of …") are not retried.
    const aborted = !error.response && error.code === 'ECONNABORTED' && /aborted/i.test(error.message || '');
    if (aborted && originalRequest && !originalRequest._abortRetry && (originalRequest.method || 'get').toLowerCase() === 'get') {
      originalRequest._abortRetry = true;
      await new Promise((resolve) => setTimeout(resolve, 250));
      return api(originalRequest);
    }

    // Only handle 401 with TOKEN_EXPIRED, and only retry once
    const isTokenExpired =
      error.response?.status === 401 &&
      error.response?.data?.code === 'TOKEN_EXPIRED' &&
      !originalRequest._retry;

    if (!isTokenExpired) {
      return Promise.reject(error);
    }

    // If already refreshing, queue this request
    if (isRefreshing) {
      return new Promise((resolve, reject) => {
        failedQueue.push({ resolve, reject });
      })
        .then(() => api(originalRequest))
        .catch((err) => Promise.reject(err));
    }

    originalRequest._retry = true;
    isRefreshing = true;

    try {
      // Try to get a new access token
      await api.post('/auth/refresh');

      processQueue(null);
      // Retry the original request
      return api(originalRequest);
    } catch (refreshError) {
      // Refresh failed → user must log in again
      processQueue(refreshError);
      // Redirect to login
      if (!window.location.pathname.startsWith('/login')) window.location.href = '/login';
      return Promise.reject(refreshError);
    } finally {
      isRefreshing = false;
    }
  }
);
export default api;
