# Allatone Connect

Chat, calls and meetings as their own product. Connect has its own codebase, server, database, website and Windows app, and stays linked to Allatone HRMS for people and sign-in.

| Folder       | What it is                                                                          | Runs as                                                                                                |
| ------------ | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `server/`  | API (Node / Express / socket.io / LiveKit), own MySQL database `allatone_connect` | `meeting-api:1.0.0` · container `meeting-api` :3200 (loopback)                                  |
| `client/`  | Website (React / Vite)                                                              | `meeting-web:1.0.0` · container `meeting-web` :8092 (loopback) → https://meet.sellspark.in |
| `desktop/` | Sellspark Connect for Windows (Electron)                                             | `Sellpark-Connect-Setup.exe`, updates from `meet.sellspark.in/downloads/`                        |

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

See `deploy/README.md`, `deploy/ENVIRONMENT.md` and `deploy/CHECKLIST.md` for the full self-contained Docker deployment on `https://meet.sellspark.in`.

1. **DNS.** Add an A record for `meet.sellspark.in` pointing to the server. Temporary LiveKit signalling uses `wss://meet.sellspark.in/livekit` on the same hostname, so `livekit.sellspark.in` DNS is only needed later for the permanent dedicated-hostname migration.
2. **Database and LiveKit.** Compose starts its own `meeting-db` MySQL service (creates `allatone_connect` on first start with a fresh volume) and a self-hosted `livekit` service (`livekit/livekit-server:v1.14.1`).
3. **Files.** Put this folder on the server and copy the root `.env.example` to `.env`. Fill it in. LiveKit now uses new self-hosted credentials (`LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`), not HRMS's values; copy TURN, OCI and bucket values from HRMS's `.env` where still needed.
   - New random values: `JWT_*`, `CONNECT_SHARED_SECRET`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` (see `deploy/ENVIRONMENT.md` and `deploy/README.md` section 13).
   - Open host firewall/security group TCP 7881 and UDP 7882 for LiveKit media; keep TCP 7880 loopback only behind Nginx.
4. **HRMS `.env`.** Add `CONNECT_SHARED_SECRET` (the same value) and `CONNECT_API_URL=http://connect_service:3200`, and keep `CONNECT_MODE=local`. Restart HRMS's backend. Use `deploy/compose.hrms-network.yaml` so Connect joins `sellshrms_hrms-network`.
5. **Start.** Build and start the database first: `docker compose build`, `docker compose up -d meeting-db`, wait for healthy, then run `docker compose run --rm meeting-api node scripts/migrate.js` (dry run) and `docker compose run --rm meeting-api node scripts/migrate.js --run`. Then start the stack: `docker compose up -d` (add `-f deploy/compose.hrms-network.yaml` when HRMS integration is enabled). Check people arrived: `docker compose logs meeting-api`.
6. **nginx.** Install `meet.sellspark.in` into `/etc/nginx/conf.d/meet.sellspark.in.conf` (it includes the temporary `/livekit/` route). If no certificate exists yet, first install `deploy/nginx/meet.sellspark.in.acme.conf`, run `sudo certbot certonly --webroot -w /var/www/certbot -d meet.sellspark.in`, then replace it with `deploy/nginx/meet.sellspark.in.conf`. Run `sudo nginx -t && sudo systemctl reload nginx`. The `livekit.sellspark.in` templates are kept for the later permanent migration (add DNS, issue its certificate, install `livekit.sellspark.in.conf`, then change only `LIVEKIT_URL` to `wss://livekit.sellspark.in` and recreate `meeting-api`). See `deploy/README.md` section 12 for all procedures.

## Switch-over (a quiet moment, a few minutes)

1. In HRMS's `.env`, set `CONNECT_MODE=remote`, then `docker compose up -d backend` in `/root/hrms`. HRMS stops writing chats and meetings.
2. Copy the existing chats, calls and meetings across once:
   `docker compose run --rm meeting-api node scripts/import-from-hrms.js` (counts only), then the same command with `--run`.
   It needs `HRMS_DB_*` in `server/.env` (read access is enough). It's safe to run again.
3. Tell everyone to use **meet.sellspark.in** or the **Allatone Connect** Windows app. Files and recordings stay in the same bucket.

HRMS's old Connect tables stay as they were. Remove them only once you're happy.

## Development and tests

- server: `cd server && npm install && npm run dev` (needs `.env`; test DB `allatone_connect_e2e`)
- client: `cd client && npm install && npm run dev` (http://localhost:5190, proxies `/api` to :3200)
- desktop: `cd desktop && npm install && npm run dev` (loads http://localhost:5190). Build: `npx electron-builder --win nsis --x64 --publish never`, then copy `dist/Sellpark-Connect-Setup.exe`, `.blockmap` and `latest.yml` to `client/public/downloads/` before building the website image.

## Not done yet

- **HRMS screens after the switch.** HRMS's own chat pages, call pop-ups and meeting widgets must open meet.sellspark.in instead (until then they show "moved" errors in remote mode). This is the next step before switching.
- **Allatone for Android.** The phone app shows HRMS. Calls and chat need it to open Connect, or a Connect APK.
- **Data retention for Connect data.** HRMS's nightly clean-up skips Connect in remote mode; Connect needs its own job reading HRMS's Settings → Data retention.
- **Opening Word, Excel and PowerPoint chat files** in Allatone Office. Connect downloads them for now.
