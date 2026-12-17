# Environment variable reference

Template: `.env.example` in the repository root. Copy it to `.env` on the server and restrict permissions.
Compose reads `.env` for interpolation and passes it to `meeting-api` through `env_file`.
Never commit real values or paste secrets into reports/chat.

Compose sets these for the API regardless of `.env`: `NODE_ENV=production`, `DB_HOST=meeting-db`, `DB_PORT=3306`, `LIVEKIT_URL` (from `.env`, default `wss://meet.sellspark.in/livekit`), `LIVEKIT_API_URL=http://livekit:7880`, `RECORDINGS_ENABLED=false`, `RECORDINGS_DIR=/recordings`.

## Required before first startup

| Variable | What it controls | Notes |
|---|---|---|
| `MYSQL_ROOT_PASSWORD` | MySQL root password inside `meeting-db` | Generate a strong random value. Used by the DB healthcheck. |
| `DB_NAME` | Dedicated database name | Keep `allatone_connect` for application compatibility. |
| `DB_USER` | Database user for the API | Created by MySQL on first start. |
| `DB_PASSWORD` | Database user password | Strong random value. |
| `JWT_ACCESS_SECRET` | Signs short-lived access tokens | New random value; `openssl rand -hex 48`. |
| `JWT_REFRESH_SECRET` | Signs refresh tokens | New random value, different from access secret. |
| `CONNECT_SHARED_SECRET` | Shared secret for `/api/integration/*` calls | The API refuses to start without it. Same value must be set in HRMS `.env`; `openssl rand -hex 48`. |
| `CONNECT_PUBLIC_URL` | Full links in emails/notifications | `https://meet.sellspark.in` |
| `CLIENT_URL` | Allowed CORS origin and Socket.IO origin | `https://meet.sellspark.in` |
| `FRONTEND_URL` | Meeting links and redirects | `https://meet.sellspark.in` |
| `LIVEKIT_API_KEY` | LiveKit API key shared by the `livekit` service and `meeting-api` | Generate a new strong value on the server (see below); never use an example value in production. |
| `LIVEKIT_API_SECRET` | LiveKit API secret shared by the `livekit` service and `meeting-api` | Generate a separate strong value, at least 32 characters. Never put it in client build vars. |

Optional startup settings: `BACKEND_PORT` (default 3200), `FRONTEND_PORT` (default 8092), `LIVEKIT_API_PORT` (default 7880, loopback only), `DB_POOL_SIZE` (20), `TZ` (`Asia/Kolkata`), `TRUST_PROXY` (1), `JWT_ACCESS_EXPIRES_IN` (3d), `JWT_REFRESH_EXPIRES_IN` (30d).

## Required before HRMS integration

| Variable | What it controls |
|---|---|
| `HRMS_API_URL` | HRMS backend base URL reachable from `meeting-api`. Production internal target: `http://sells-hrms-app:8080` (assuming `sells-hrms-app` is attached to `sellshrms_hrms-network` and listens on port 8080 inside the container). No path suffix: code appends `/api/integrations/connect/...`, `/api/hrms/directory-snapshot` and auth paths. |
| `CONNECT_SHARED_SECRET` | Must match HRMS's value. |
| `HRMS_DIRECTORY_KEY` (or the scoped service credential) | Key for the dedicated HRMS directory-read service. |
| `HRMS_HANDOFF_*` (optional until handoff is used) | HRMS handoff verification public key and key id. |

Network requirement: HRMS must reach `meeting-api` and `meeting-api` must reach `sells-hrms-app:8080`. Use the optional override `deploy/compose.hrms-network.yaml`, which joins the existing external network `sellshrms_hrms-network` and adds the alias `connect_service` to `meeting-api`. Do not create or modify that network.
The override is optional for starting the stack, but `HRMS_API_URL=http://sells-hrms-app:8080` resolves only when the override is used. The old default `http://hrms_service:3000` in the code is stale and must not be relied on.
HRMS-side configuration (`CONNECT_MODE`, `CONNECT_API_URL`, `CONNECT_SHARED_SECRET`) is owned by HRMS and is not changed by this repository.
HRMS MySQL container `sells-hrms-mysql` and its data are not mounted or used by this stack.

## Required before CRM integration

| Variable | What it controls |
|---|---|
| `CRM_DIRECTORY_EXPORT_URL` | CRM directory export endpoint. |
| `CRM_DIRECTORY_EXPORT_KEY` | CRM export API key. |
| `CRM_HANDOFF_CURRENT_KID`, `CRM_HANDOFF_CURRENT_PUBLIC_KEY_PATH` | CRM handoff verification key. |

CRM service credentials are issued separately with `server/scripts/integration-credential.js`; they are never stored in frontend code or shared with HRMS. CRM must be able to reach the Connect API (public HTTPS `/api/service/*` or an internal network route) and may need its own network decision; this is not defined by the repository.

## LiveKit meetings and media

Group meetings use the self-hosted `livekit` service (pinned `livekit/livekit-server:v1.14.1`) in this Compose project. Direct 1:1 and small-group chat calls still use native WebRTC over Socket.IO and do not use LiveKit.

| Variable | What it controls |
|---|---|
| `LIVEKIT_URL` | Browser-facing secure WebSocket URL. Temporary shared hostname: `wss://meet.sellspark.in/livekit` (no extra DNS or certificate needed). Permanent dedicated hostname after migration: `wss://livekit.sellspark.in` (DNS `livekit.sellspark.in` must point to the server). Returned to browsers in the meeting pass. |
| `LIVEKIT_API_URL` | Backend HTTP API URL. Compose sets `http://livekit:7880` (internal Docker DNS service name and port) for `meeting-api`. Never use the public URL for backend API calls. |
| `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | Matching API key/secret pair for the `livekit` service and `meeting-api`. Used to sign meeting passes, control rooms/participants, send meeting data and verify webhook signatures. |
| `CHAT_TURN_URLS`, `CHAT_TURN_SECRET`, `CHAT_TURN_USERNAME`, `CHAT_TURN_PASSWORD`, `CHAT_STUN_URLS` | TURN/STUN servers for direct 1:1 and small group calls, if used. Separate from LiveKit. Default STUN is `stun:stun.l.google.com:19302` when `CHAT_STUN_URLS` is unset. |

The `livekit` service also uses `LIVEKIT_API_PORT` (host loopback port, default `7880`, used by host Nginx) and maps WebRTC media on host TCP `7881` and UDP `7882`. Firewall/security group must allow inbound TCP 7881 and UDP 7882; TCP 7880 stays loopback only. `rtc.use_external_ip: true` advertises the server public IP via STUN. Host Nginx serves LiveKit signalling through `location ^~ /livekit/` on `meet.sellspark.in` (temporary), and the separate `livekit.sellspark.in` templates stay available for the later dedicated-hostname migration. Media ports do not change during migration. See `deploy/README.md` section 13 for temporary/permanent endpoints, firewall, webhook, health checks and troubleshooting.

Generate new LiveKit credentials on the server and store only in root `.env`:

```bash
printf 'LIVEKIT_API_KEY=lk_%s\n' "$(openssl rand -hex 12)"
printf 'LIVEKIT_API_SECRET=%s\n' "$(openssl rand -hex 48)"
```

Use hex/alphanumeric values without spaces, quotes, `:` or `#` (the config is YAML inside `LIVEKIT_CONFIG`). The secret must be at least 32 characters. The secret is used only by backend/LiveKit services; it must never reach the browser.

Recording (disabled in this phase; Egress and OCI storage are handled separately):

| Variable | What it controls |
|---|---|
| `RECORDINGS_ENABLED` | Fixed to `false` in Compose for `meeting-api` and kept `false` in `.env.example`. Do not enable until Egress, shared recording storage and OCI storage are verified. |
| `RECORDINGS_DIR` | Container folder where `meeting-api` reads finished MP4 files (fixed to `/recordings` in Compose). |
| `EGRESS_OUTPUT_DIR` | Folder a future Egress worker would see (default `/out`). No Egress service is included now. |
| `RECORDINGS_BUCKET` | OCI bucket for uploaded recordings (default `hrms-recordings`). |
| `OCI_CONFIG_DIR`, `OCI_NAMESPACE`, `OCI_REGION`, `OCI_COMPARTMENT_ID` | Oracle Cloud Object Storage settings for a future recording phase. No OCI config folder is mounted by default. |

The LiveKit webhook is configured in `docker-compose.yml` to `https://meet.sellspark.in/api/meet/webhook` and signs with `LIVEKIT_API_KEY`. Live meetings work without Egress. See `deploy/README.md` section 13.

## Database migrations

Migrations are not run automatically at container start. `scripts/migrate.js` applies `sql/schema.sql` (repeatable) and then each new file in `sql/migrations/` once, recorded in `schema_migrations`. It is not transactional and MySQL commits DDL immediately; a failed multi-statement file can leave partial changes that are not recorded. Take a backup before migrating and see `deploy/README.md` section 6 for the first-start sequence and recovery limits.

## Optional features

| Variable | Purpose |
|---|---|
| `VITE_HRMS_URL` | Build-time public HRMS URL for links that leave Connect. Supply the real HRMS public URL. |
| `VITE_API_URL` | Leave empty for same-origin `/api`. |
| `VITE_CONNECT_SETUP_URL` | Windows installer link override. |
| `ATTACHMENTS_STORAGE` | `local` (default, uses `meeting_uploads` volume) or `oci`. |
| `ATTACHMENTS_BUCKET`, `OCI_CONFIG_DIR`, `OCI_NAMESPACE`, `OCI_REGION`, `OCI_COMPARTMENT_ID` | Oracle Cloud Object Storage for files/recordings. Requires an OCI config folder mounted read-only into the container; no HRMS path is mounted by default. |
| `CHAT_QUOTA_MB` | Chat file quota (default 5120). |
| `EXTRA_ORIGINS` | Extra comma-separated browser origins allowed by CORS/Socket.IO. |
| `MONITOR_ALERT_SENDER`, `MONITOR_ALERT_CHANNEL` | Monitor alert message settings. |
| `JOBS`, `JOBS_CRM_EXPORT` | Background jobs; leave unset for normal operation, `off` to disable. |
| `HRMS_DB_*` | One-time `scripts/import-from-hrms.js` only. Grant read access only. |

## Generating secrets safely

Run on the server, store only in `.env` (mode 600) or in the existing secret store:

```bash
openssl rand -hex 48
```

Generate a separate value for each secret. Do not generate or reuse them automatically in application code. `CONNECT_SHARED_SECRET` must match the HRMS value. LiveKit credentials (`LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`) are new values for this self-hosted `livekit` service: generate them on the server and use the same pair in root `.env` for `livekit` and `meeting-api`. TURN/OCI values remain separate integrations.
