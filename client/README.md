# Allatone Connect — web client

Chat, calls and meetings as a standalone app, extracted from the Allatone HRMS client
(`allatone-hrms-client`). Vite + React + Tailwind. Connect is the whole app: sign-in,
`/chatapp`, `/meet/:code`, `/meet-window`, `/meeting-response/:token` and `/alert-call/:id`.
Any other path opens in Allatone HRMS (`HRMS_URL` + path) in a new tab.

## Run

```bash
npm install
npm run dev       # http://localhost:5190 — /api and /api/socket (WebSocket) go to http://localhost:3200
npm run build     # → dist/
npm run preview
```

The dev proxy expects the Allatone Connect server on port 3200.

## Environment (build time, all optional)

| Variable | Default | What it does |
|---|---|---|
| `VITE_HRMS_URL` | `https://hrms.allatone.in` | Where Allatone HRMS lives. Non-Connect links, "Open HRMS" and the Windows/Helper installers go there. |
| `VITE_API_URL` | `/api` | API base when the Connect server is not on this site's `/api`. |
| `VITE_CONNECT_SETUP_URL` | `HRMS_URL/downloads/connect/Allatone-Connect-Setup.exe` | "Windows app" download link. Set it to `/downloads/connect/Allatone-Connect-Setup.exe` once the installer is published with this site (`public/downloads/connect/`). |

See `.env.example`.

## API

Same paths the HRMS app uses: `/api/auth/*` (including `/api/auth/forgot-password/*`), `/api/chat/*`,
`/api/meet/*`, `/api/presence/*`, `/api/alert-calls/*`, `/api/reminders`, socket.io at path `/api/socket`.
People's photos: `${baseURL}/people/:userId/photo` (`peopleApi.photoUrl`). Today no Connect screen
shows photos, because avatars are initials.

## Docker

`Dockerfile` builds the app and serves `dist/` with nginx (`nginx.conf`). `index.html` is never cached,
`/assets/` is cached for a year, there is an SPA fallback, and `/downloads/` is set up for the Windows installer.
The host nginx proxies `/api` and `/api/socket` to the Connect server. This container does not.

## Removed or stubbed HRMS features

| What | Why / now |
|---|---|
| `/s/:token` file share page | File share links stay in HRMS. |
| Connect → Calendar section (`TimeCalendar`: roster shifts, attendance, to-dos, holidays) | HRMS-only APIs. Removed from the sections, and the Calendar page is in HRMS. Meetings tab unchanged. |
| Schedule a meeting → "For a client / project" picker (`todosApi.options`) | HRMS-only. A `projectId` / `companyId` / `ticketId` passed in is still saved. |
| Word / Excel / PowerPoint chat files in the Office viewer (`/editor?chat=…`) | The Office editor is in HRMS. These files now download (and "Open on this PC" in the desktop app). PDF, pictures, video and text still open in the floating viewer. |
| HRMS bell count in the tab badge (`notificationsApi`) | The tab badge counts Connect unread only. |
| Personal settings sync (`utils/prefsSync`, `/api/ui-prefs`) | HRMS API. Connect's own local settings (e.g. open chat folders) stay per browser. |
| Android push registration (`native/push`, `/api/push/devices`, stop on sign-out) | This web app is not the Android app. Other `native/*` helpers are kept (they do nothing on the web). |
| Menu prefs reload (`layouts/menuPrefs`, `menuApi`), `setStartPage` in AuthContext | HRMS menus / start page. |
| Theme + desktop style (`ThemeContext`, `/api/settings/appearance`, `themes.css`, `os.css`, 3D `layoutMode`, `ZoomControl`) | HRMS appearance settings. Connect always uses the default light look. |
| "Back to <app>" trail (`utils/appTrail`) | Nothing to go back to. "Open HRMS" opens `HRMS_URL`. |
| `DesktopUpdatePanel`, `BrowserAppStatus` | Those are for HRMS My settings. The "update ready" banner is kept and says "Allatone Connect" in the Connect desktop app. |
| `meet/ItemMeetings.jsx`, `meet/UpcomingMeetings.jsx` | HRMS page widgets (project/ticket meetings, Home tile). No Connect screen uses them. |
| API methods only used by HRMS Settings: `alertCallsApi.settings/saveSettings/test`, `meetApi.saveSettings`, `chatApi.shareText/shareDriveFile` | Settings → Meetings, To-dos and Drive live in HRMS. |
| Helper / Allatone for Windows installer links | Now `HRMS_URL/downloads/...`, where they are published. |
