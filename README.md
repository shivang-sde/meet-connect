# Allatone Connect

Chat, calls and meetings as their own product. Connect has its own codebase, server, database, website and Windows app, and stays linked to Allatone HRMS for people and sign-in.

| Folder       | What it is                                                                          | Runs as                                                                                                |
| ------------ | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `server/`  | API (Node / Express / socket.io / LiveKit), own MySQL database `allatone_connect` | `ashish2429/connect-backend` · container `connect_service` :3200                                  |
| `client/`  | Website (React / Vite)                                                              | `ashish2429/connect-frontend` · container `connect_frontend` :8090 → https://connect.allatone.in |
| `desktop/` | Allatone Connect for Windows (Electron)                                             | `Allatone-Connect-Setup.exe`, updates from `connect.allatone.in/downloads/`                        |

## What stays in HRMS

Connect keeps no passwords and no HR data.

- **Sign-in.** HRMS checks the email, password and authenticator code, and applies its lockout, deactivation and audit log (`/api/integrations/connect/login`). Connect then keeps its own session and cookies.
- **People.** Connect keeps a read-only copy of people (with role and permissions), profiles, client companies, projects and their teams, tickets and approved leave (`server/src/services/directory.js`). It refreshes this every 2 minutes, and immediately when HRMS reports a change. If someone is deactivated in HRMS, they're signed out of Connect.
- **Handed back to HRMS:**

  - the bell
  - phone pushes (HRMS has the phones)
  - emails (templates and switches in HRMS)
  - day-log lines for meetings and calls
  - reminders
  - forgot password
  - profile photos
- **Started by HRMS, done by Connect:**

  - project team chats
  - URL-monitor alerts in #allatone-alert and their alert calls
  - urgent broadcasts that ring
  - "Share to chat" from tickets
  - "Send to chat" from Drive
  - interview meetings
  - meeting figures for monthly performance

  HRMS reaches these through `services/connectBridge.js` → Connect's `/api/integration/*`.

Both directions use the shared secret `CONNECT_SHARED_SECRET`, set to the same value in both `.env` files, over Docker's internal network.

## HRMS switch: `CONNECT_MODE`

- `local` (default): Connect still runs inside HRMS, exactly as before. Deploying the new HRMS changes nothing.
- `remote`: HRMS uses the Connect server. HRMS's own chat, meeting, presence and alert-call APIs answer "moved" (`CONNECT_MOVED`), so its old copy of the data is never written again.

## First deployment (Connect running next to HRMS, HRMS still `local`)

1. **DNS.** Add an A record for `connect.allatone.in` pointing to the same server.
2. **Database.** `CREATE DATABASE allatone_connect CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;` and give the DB user access.
3. **Files.** Put this folder at `/root/connect` and copy `server/.env.example` to `server/.env`. Fill it in, copying the LiveKit, TURN, OCI and bucket values from HRMS's `.env`.
   - New random values: `JWT_*`, `CONNECT_SHARED_SECRET` (`openssl rand -hex 48`).
4. **HRMS `.env`.** Add `CONNECT_SHARED_SECRET` (the same value) and `CONNECT_API_URL=http://connect_service:3200`, and keep `CONNECT_MODE=local`. Restart HRMS's backend.
5. **Tables.** `docker compose run --rm connect-backend node scripts/migrate.js --run`
6. **Start.** `docker compose up -d`, then check that people arrived: `docker logs connect_service`.
7. **nginx.** `sudo certbot certonly --nginx -d connect.allatone.in`, add `nginx-host.conf` to the host nginx, then `sudo nginx -t && sudo systemctl reload nginx`.

## Switch-over (a quiet moment, a few minutes)

1. In HRMS's `.env`, set `CONNECT_MODE=remote`, then `docker compose up -d backend` in `/root/hrms`. HRMS stops writing chats and meetings.
2. Copy the existing chats, calls and meetings across once:
   `docker compose run --rm connect-backend node scripts/import-from-hrms.js` (counts only), then the same command with `--run`.
   It needs `HRMS_DB_*` in `server/.env` (read access is enough). It's safe to run again.
3. Tell everyone to use **connect.allatone.in** or the **Allatone Connect** Windows app. Files and recordings stay in the same bucket.

HRMS's old Connect tables stay as they were. Remove them only once you're happy.

## Development and tests

- server: `cd server && npm install && npm run dev` (needs `.env`; test DB `allatone_connect_e2e`)
- client: `cd client && npm install && npm run dev` (http://localhost:5190, proxies `/api` to :3200)
- desktop: `cd desktop && npm install && npm run dev` (loads http://localhost:5190). Build: `npx electron-builder --win nsis --x64 --publish never`, then copy `dist/Allatone-Connect-Setup.exe`, `.blockmap` and `latest.yml` to `client/public/downloads/` before building the website image.

## Not done yet

- **HRMS screens after the switch.** HRMS's own chat pages, call pop-ups and meeting widgets must open connect.allatone.in instead (until then they show "moved" errors in remote mode). This is the next step before switching.
- **Allatone for Android.** The phone app shows HRMS. Calls and chat need it to open Connect, or a Connect APK.
- **Data retention for Connect data.** HRMS's nightly clean-up skips Connect in remote mode; Connect needs its own job reading HRMS's Settings → Data retention.
- **Opening Word, Excel and PowerPoint chat files** in Allatone Office. Connect downloads them for now.
