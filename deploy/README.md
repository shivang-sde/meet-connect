# Meeting platform deployment guide

Self-contained Docker Compose deployment for `https://meet.sellspark.in`.
This guide uses the actual host layout: host Nginx includes `/etc/nginx/conf.d/*.conf`.

Compose builds both application images from this repository and runs four services:

| Service | Image | Container | Host access |
|---|---|---|---|
| API | `meeting-api:1.0.0` | `meeting-api` | `127.0.0.1:${BACKEND_PORT:-3200}` |
| Web | `meeting-web:1.0.0` | `meeting-web` | `127.0.0.1:${FRONTEND_PORT:-8092}` |
| Database | `mysql:8.0` | `meeting-db` | internal only |
| LiveKit | `livekit/livekit-server:v1.14.1` (pinned) | `meeting-livekit` | `127.0.0.1:${LIVEKIT_API_PORT:-7880}` (API/WSS behind Nginx), `7881/tcp` and `7882/udp` (WebRTC media) |

Compose project name: `meeting-platform`. Private network: `meeting-platform-internal`.

## 1. Files to copy to the server

Copy the repository (or at least these paths, keeping the same layout):

- `docker-compose.yml`
- `.env.example` (copy to `.env` on the server; never copy a local `.env` with real values)
- `server/` (Dockerfile, `.dockerignore`, package files, `src/`, `scripts/`, `sql/`)
- `client/` (Dockerfile, `.dockerignore`, `nginx.conf`, package files, `src/`, `public/`, Vite files)
- `deploy/` (this guide, env reference, checklist, Nginx configs, optional HRMS-network override)

Do not copy `node_modules/`, `dist/`, `server/uploads/`, `server/recordings/`, `.git/` or `.verify/`.
The build contexts exclude `.env`, private keys, certificates, logs, uploads, recordings and tests.

## 2. Configure `.env`

```bash
cp .env.example .env
chmod 600 .env
```

Fill in the values described in `deploy/ENVIRONMENT.md`. Do not commit `.env`.
Never put real secrets in source files or Docker build arguments.

## 3. Data and directories created automatically

Named volumes (Connect-owned, never shared with HRMS/CRM by default):

- `meeting_mysql_data` → `/var/lib/mysql`
- `meeting_uploads` → `/app/uploads`
- `meeting_recordings` → `/recordings`

The MySQL container creates the database `DB_NAME` and user `DB_USER` on first start with a fresh volume.
The API creates missing upload/recording directories at startup. Schema migrations do **not** run automatically.

The stack does not mount HRMS upload directories, the HRMS MySQL container or the HRMS database data.
HRMS MySQL (`sells-hrms-mysql`) is not used by this stack.
LiveKit keeps no persistent volume in this phase. Recording stays disabled (`RECORDINGS_ENABLED=false`).

## 4. Ports to check before startup

Published ports:

| Port | Protocol | Bind | Purpose | Open in firewall? |
|---|---|---|---|---|
| `${BACKEND_PORT:-3200}` | TCP | loopback | Connect API (host Nginx) | No |
| `${FRONTEND_PORT:-8092}` | TCP | loopback | Connect web (host Nginx) | No |
| `${LIVEKIT_API_PORT:-7880}` | TCP | loopback | LiveKit API/WebSocket (host Nginx: temporary `/livekit/` on `meet.sellspark.in`, later `livekit.sellspark.in`) | No |
| `7881` | TCP | all interfaces | LiveKit WebRTC ICE/TCP fallback | Yes (inbound from browsers) |
| `7882` | UDP | all interfaces | LiveKit WebRTC ICE/UDP mux (all media) | Yes (inbound from browsers) |
| `80`, `443` | TCP | host Nginx | HTTPS/WSS for `meet.sellspark.in` (including temporary `/livekit/`), and later `livekit.sellspark.in` | Yes (already for Nginx) |

The database and LiveKit's container port 7880 are not published publicly. No MySQL host port is opened.
Do not open LiveKit port 7880 (TCP) or the LiveKit API on the firewall. Only host Nginx reaches it over loopback.

Run this read-only check before startup:

```bash
ss -ltn | grep -E ':(3200|8092|7880|7881)\b' || true
ss -lunp | grep -E ':7882\b' || true
docker ps --format '{{.Names}}\t{{.Ports}}'
```

If a loopback port is used, change `BACKEND_PORT` / `FRONTEND_PORT` / `LIVEKIT_API_PORT` in `.env` and update the matching `upstream` port in the Nginx config (`meet.sellspark.in.conf`, including `livekit_loopback`, or `livekit.sellspark.in.conf`).
If host port 7881/tcp or 7882/udp is used by another process, stop and choose a different deployment plan; do not silently change the LiveKit media ports without updating `docker-compose.yml`, firewall rules and this guide.
Do not assume the previously free ports are still free.

Firewall requirements (server administrator, not run by this repository): allow inbound TCP 7881 and UDP 7882 from the internet to this host. Also allow inbound TCP 80/443 for Nginx. In cloud environments, add both host firewall and cloud security-group/network rules.
Normal firewall/security groups do not expose the loopback ports, but check `docker ps` to confirm the bind addresses.

## 5. HRMS network connection

The default Compose stack does **not** attach to `sellshrms_hrms-network`. It stays self-contained.

Production facts used for the internal target:

- Existing Docker network: `sellshrms_hrms-network`
- HRMS API container: `sells-hrms-app`
- HRMS port mapping: host `8080` → container `8080`
- Existing HRMS MySQL container: `sells-hrms-mysql` (not used by Connect)

The Connect code uses `HRMS_API_URL` as a base URL and appends:

- `/api/integrations/connect/...` (shared-secret calls)
- `/api/hrms/directory-snapshot` (directory credential call)
- auth reset paths through the same base

The value must have no path suffix. With the optional override enabled, set:

```dotenv
HRMS_API_URL=http://sells-hrms-app:8080
```

This assumes `sells-hrms-app` is attached to `sellshrms_hrms-network` and listens on port `8080` on the shared container network. The host mapping `8080:8080` supports port `8080`; confirm the network attachment on the server before relying on this value:

```bash
docker inspect -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}' sells-hrms-app
docker port sells-hrms-app 8080
```

Enable the optional override only if HRMS/CRM must reach the API by container name, for example HRMS `CONNECT_API_URL=http://connect_service:3200`:

```bash
docker compose -f docker-compose.yml -f deploy/compose.hrms-network.yaml up -d --build
```

The override joins the existing external network `sellshrms_hrms-network` and adds the alias `connect_service` to `meeting-api`.
It does not create or modify the HRMS network, the HRMS containers or HRMS data.
When the override is enabled, include both `-f` files in later `docker compose up` commands too.

## 6. First deployment, migrations and recovery

### First-start sequence

Run migrations before starting the API on a new database. The API can start with an empty database, but its startup directory sync and data routes fail until the tables exist. `/api/health` only checks that the server answers; it does not check that migrations ran.

```bash
# 1. Build both images (no containers started)
docker compose build

# 2. Start only the database and wait until it is healthy
docker compose up -d meeting-db
docker compose ps

# 3. Review pending migrations (dry run; changes nothing)
docker compose run --rm meeting-api node scripts/migrate.js

# 4. Create schema and apply pending migrations
docker compose run --rm meeting-api node scripts/migrate.js --run

# 5. Start the API, web client and LiveKit
docker compose up -d
```

When the HRMS override is enabled, add `-f deploy/compose.hrms-network.yaml` to step 5 and to later `docker compose up` commands:

```bash
docker compose -f docker-compose.yml -f deploy/compose.hrms-network.yaml up -d
```

### How `scripts/migrate.js` behaves

- It runs `sql/schema.sql` first. Every statement in it uses `CREATE TABLE IF NOT EXISTS`, so this part is safe to repeat.
- It reads applied file names from `schema_migrations`. New files in `sql/migrations/` run once each, in sorted filename order, and the file name is recorded after the file succeeds.
- A dry run (`node scripts/migrate.js` without `--run`) only lists what would run.
- Re-running the command after all files are recorded is a no-op for migrations and safe.
- Migrations are **not transactional**. The script does not start a transaction, and MySQL commits data-definition statements immediately. Each file is sent as one multi-statement query.
- Partial failure is possible. If a file has several statements and one fails, earlier statements in that file remain applied, but the file name is not recorded in `schema_migrations`. Some migrations are not idempotent (for example `002_workspace_columns.sql` and `011_external_lifecycle_and_invitations.sql` add columns with `ALTER TABLE ... ADD COLUMN`). A rerun can then fail on the already-applied statement.
- A failed migration can therefore leave the database half-updated. Recovery options are: restore the backup taken before the migration, or manually inspect and finish/repair that file's changes before retrying. There is no automatic down-migration or rollback.
- Take a database backup before every migration (see section 10). Do not run migrations against production or an existing database from this preparation package.

## 7. Health checks

```bash
docker compose ps
curl -fsS http://127.0.0.1:3200/api/health
curl -I http://127.0.0.1:8092/
docker compose logs --tail=100 meeting-api
```

To confirm migrations are recorded:

```bash
docker compose exec -T meeting-db sh -c 'mysql -u root -p"$MYSQL_ROOT_PASSWORD" "$MYSQL_DATABASE" -e "SELECT name, applied_at FROM schema_migrations ORDER BY name;"'
```

The API health route is `/api/health`. Socket.IO is at `/api/socket`.

The LiveKit health check is `GET http://127.0.0.1:7880/` and returns `OK`:

```bash
curl -fsS http://127.0.0.1:7880/ && echo
docker compose ps livekit
docker compose logs --tail=100 livekit
```

The Compose health check for `livekit` uses the image's `wget` against the same endpoint.

## 8. Logs

```bash
docker compose logs -f --tail=200 meeting-api
docker compose logs -f --tail=200 meeting-web
docker compose logs -f --tail=200 meeting-db
docker compose logs -f --tail=200 livekit
```

Docker log rotation is configured for each service (`max-size` / `max-file`).

## 9. Safe restart and update

```bash
# Restart one service without touching data
docker compose restart meeting-api

# Restart only LiveKit (meeting-api, database and web stay running)
docker compose restart livekit

# Replace only LiveKit after changing its config/env
# (container environment is fixed at create time, so restart is not enough)
docker compose up -d --force-recreate livekit

# Rebuild and replace containers
docker compose up -d --build

# Run pending migrations after an update, then restart the API
docker compose run --rm meeting-api node scripts/migrate.js
docker compose run --rm meeting-api node scripts/migrate.js --run
docker compose restart meeting-api
```

Do not run destructive cleanup commands. Containers, networks or volumes of HRMS, CRM, Invoice, PashuCare or this stack must not be pruned or removed.

## 10. Backup requirements

Back up before every update and on a schedule:

- MySQL database: dump `DB_NAME` from `meeting-db` (use `--single-transaction`).
- Upload volume: archive `meeting_uploads`.
- Recording volume: archive `meeting_recordings` if recordings are enabled.
- Server `.env` (stored securely, never in chat or Git).

Example database dump:

```bash
docker compose exec -T meeting-db sh -c \
  'mysqldump -u root -p"$MYSQL_ROOT_PASSWORD" --single-transaction --routines --triggers "$MYSQL_DATABASE"' \
  > backup-meeting-$(date +%F).sql
```

Test a restore before relying on the backup. Store backups outside the Docker volumes.

## 11. Rollback procedure and limits

Before an update, tag the current image:

```bash
docker image tag meeting-api:1.0.0 meeting-api:rollback-$(date +%F)
docker image tag meeting-web:1.0.0 meeting-web:rollback-$(date +%F)
```

Rollback:

1. Keep the current `.env` and data volumes.
2. Restore the previous code version (same layout) and rebuild with `docker compose up -d --build`.
3. Database migrations are forward-only: there is no automatic down-migration. If the new release changed the schema incompatibly, restore the database backup instead.
4. If the update fails before migrations, rebuilding the previous code is enough.

Limitations: both images use the fixed tag `1.0.0`; the rollback tag is the only local copy of the previous build. Persistent volumes are not rolled back by code rollback.

## 12. Host Nginx and SSL steps

These are server-side steps for you. They are not executed by this repository.
Do not edit any existing virtual host.

### Nginx configuration audit

The server block is `deploy/nginx/meet.sellspark.in.conf`. It is a new file for `/etc/nginx/conf.d/meet.sellspark.in.conf`.

| Item | Value in this configuration |
|---|---|
| Frontend upstream | `meet_sellspark_web` → `127.0.0.1:8092`; `location /` |
| API upstream | `meet_sellspark_api` → `127.0.0.1:3200`; `location /api` |
| Blocked internal route | `location /api/integration` returns `404` from outside |
| Other API routes | `/api/service` and `/api/remote` stay under `/api`; they have their own credential/signature checks |
| Socket.IO / WebSocket | `location /api/socket/`; matches client path `/api/socket`; sets `Upgrade` and `Connection "upgrade"`; read/send timeout `3600s` |
| Temporary LiveKit signalling | `location ^~ /livekit/`; upstream `livekit_loopback` → `127.0.0.1:7880`; trailing slash strips `/livekit/` so `/livekit/rtc` becomes `/rtc`; query string kept; HTTP/1.1, `Upgrade`, `Connection "upgrade"`, buffering off, read/send timeout `3600s`; prefix priority over `location /`. No media proxy. |
| Forwarded headers | `Host`, `X-Real-IP`, `X-Forwarded-For`, `X-Forwarded-Proto` (plus `X-Forwarded-Host` for LiveKit) on proxy locations; API uses `TRUST_PROXY=1` |
| Request body limit | `client_max_body_size 260M` (covers up to 10 chat files × 25 MB); API JSON limit `100kb`; chat/meeting files `25 MB` each; integration upload `26 MB` |
| API timeout | `proxy_read_timeout 300s`; request buffering off |
| Certificate paths | `/etc/letsencrypt/live/meet.sellspark.in/fullchain.pem` and `privkey.pem` |
| TLS | `TLSv1.2` and `TLSv1.3` |
| HTTP port 80 | Serves `/.well-known/acme-challenge/` from `/var/www/certbot`; redirects other requests to HTTPS |

The configuration does not reference certificates in the temporary ACME file, so first installation can pass `nginx -t` before a certificate exists.

Before installing, run these read-only checks on the server to confirm no existing virtual host or upstream uses the same name:

```bash
sudo grep -RnE 'server_name[^;]*meet\.sellspark\.in|upstream (meet_sellspark_api|meet_sellspark_web)|SSL_meet_sellspark' \
  /etc/nginx/conf.d /etc/nginx/nginx.conf 2>/dev/null || true
```

If any line is returned, stop and resolve the duplicate name before copying the file.
Existing server blocks for other domains on ports 80 and 443 do not conflict; Nginx routes by `server_name`.

### A. First installation when no certificate exists

Run only after DNS `A` for `meet.sellspark.in` points to the server and the Compose stack is running.

```bash
# 1. Check for conflicting virtual hosts / upstream names (read-only)
sudo grep -RnE 'server_name[^;]*meet\.sellspark\.in|upstream (meet_sellspark_api|meet_sellspark_web)|SSL_meet_sellspark' \
  /etc/nginx/conf.d /etc/nginx/nginx.conf 2>/dev/null || true

# 2. Check certificate files are absent before the first issuance
sudo ls -l /etc/letsencrypt/live/meet.sellspark.in/ 2>/dev/null || true

# 3. Install the temporary HTTP-only ACME configuration
sudo mkdir -p /var/www/certbot
sudo cp deploy/nginx/meet.sellspark.in.acme.conf /etc/nginx/conf.d/meet.sellspark.in.conf
sudo nginx -t && sudo systemctl reload nginx

# 4. Issue the certificate with the webroot method
sudo certbot certonly --webroot -w /var/www/certbot -d meet.sellspark.in

# 5. Confirm the certificate files now exist
sudo ls -l /etc/letsencrypt/live/meet.sellspark.in/fullchain.pem \
  /etc/letsencrypt/live/meet.sellspark.in/privkey.pem

# 6. Replace the temporary block with the HTTPS configuration
sudo cp deploy/nginx/meet.sellspark.in.conf /etc/nginx/conf.d/meet.sellspark.in.conf
sudo nginx -t && sudo systemctl reload nginx
```

Check public routing:

```bash
curl -I https://meet.sellspark.in/
curl -fsS https://meet.sellspark.in/api/health
```

Certificate renewal: the HTTPS config's port 80 server block keeps the webroot path `/.well-known/acme-challenge/` available, so `certbot renew` can use the webroot method. Check `/etc/letsencrypt/renewal/meet.sellspark.in.conf` to confirm the renewal method before relying on it.

### B. Normal update when the certificate already exists

```bash
sudo ls -l /etc/letsencrypt/live/meet.sellspark.in/fullchain.pem \
  /etc/letsencrypt/live/meet.sellspark.in/privkey.pem
sudo cp deploy/nginx/meet.sellspark.in.conf /etc/nginx/conf.d/meet.sellspark.in.conf
sudo nginx -t && sudo systemctl reload nginx
```

If `sudo nginx -t` fails because the certificate files are missing, stop and use procedure A first.

### Temporary LiveKit route on `meet.sellspark.in` (current setup)

`deploy/nginx/meet.sellspark.in.conf` contains the LiveKit signalling route `location ^~ /livekit/` → `livekit_loopback` (`127.0.0.1:7880/`). It reuses the existing `meet.sellspark.in` certificate, so no extra DNS record or certificate is needed now.

The browser endpoint is `wss://meet.sellspark.in/livekit`. LiveKit's client adds `/rtc` and query parameters, so `/livekit/rtc?...` reaches Nginx, which strips `/livekit/` and forwards `/rtc?...` to LiveKit. Existing Connect routes (`/`, `/api`, `/api/socket/`) stay unchanged. Media still uses direct TCP `7881` and UDP `7882`; Nginx does not proxy media.

After installing or updating `meet.sellspark.in.conf` (procedure A or B), check:

```bash
curl -fsS https://meet.sellspark.in/livekit/ && echo   # should print OK
curl -fsS https://meet.sellspark.in/api/health
```

### C. Permanent LiveKit hostname `livekit.sellspark.in` (later migration)

The LiveKit server block is a separate file kept for the permanent setup: `deploy/nginx/livekit.sellspark.in.conf`, installed as `/etc/nginx/conf.d/livekit.sellspark.in.conf`. It uses upstream `livekit_sellspark_ws` → `127.0.0.1:7880` and does not modify `meet.sellspark.in.conf`.

Migration from the temporary endpoint to the permanent dedicated hostname:

1. Add the `livekit.sellspark.in` DNS A record and complete procedure C below (certificate and Nginx file).
2. Change only `LIVEKIT_URL` in `.env` to `wss://livekit.sellspark.in`.
3. Recreate `meeting-api` so it returns the new browser URL: `docker compose up -d --force-recreate meeting-api`. Do not change `LIVEKIT_API_URL=http://livekit:7880`, the LiveKit container, or the RTC settings (`7881/tcp`, `7882/udp`, `rtc.use_external_ip: true`).
4. Keep `meet.sellspark.in.conf` and its Connect routes. The `/livekit/` location can stay or be removed later; it is not required for the permanent endpoint.

DNS prerequisite: the server administrator must add an `A` record for `livekit.sellspark.in` pointing to the same production server public IP as `meet.sellspark.in`. This repository does not change DNS.

Before installing, check for conflicts (read-only):

```bash
sudo grep -RnE 'server_name[^;]*livekit\.sellspark\.in|upstream livekit_sellspark_ws|SSL_livekit_sellspark' \
  /etc/nginx/conf.d /etc/nginx/nginx.conf 2>/dev/null || true
```

First installation when no certificate exists for `livekit.sellspark.in` (never point `nginx -t` at the HTTPS file before the certificate exists):

```bash
# 1. Confirm certificate files are absent before first issuance
sudo ls -l /etc/letsencrypt/live/livekit.sellspark.in/ 2>/dev/null || true

# 2. Install temporary HTTP-only ACME configuration
sudo mkdir -p /var/www/certbot
sudo cp deploy/nginx/livekit.sellspark.in.acme.conf /etc/nginx/conf.d/livekit.sellspark.in.conf
sudo nginx -t && sudo systemctl reload nginx

# 3. Issue the certificate with the webroot method
sudo certbot certonly --webroot -w /var/www/certbot -d livekit.sellspark.in

# 4. Confirm certificate files exist
sudo ls -l /etc/letsencrypt/live/livekit.sellspark.in/fullchain.pem \
  /etc/letsencrypt/live/livekit.sellspark.in/privkey.pem

# 5. Replace with the HTTPS/WebSocket configuration
sudo cp deploy/nginx/livekit.sellspark.in.conf /etc/nginx/conf.d/livekit.sellspark.in.conf
sudo nginx -t && sudo systemctl reload nginx
```

Normal update when the certificate already exists:

```bash
sudo ls -l /etc/letsencrypt/live/livekit.sellspark.in/fullchain.pem \
  /etc/letsencrypt/live/livekit.sellspark.in/privkey.pem
sudo cp deploy/nginx/livekit.sellspark.in.conf /etc/nginx/conf.d/livekit.sellspark.in.conf
sudo nginx -t && sudo systemctl reload nginx
```

Check public HTTPS and WebSocket routing after reload:

```bash
curl -I https://livekit.sellspark.in/
curl -fsS https://livekit.sellspark.in/ && echo
```

The root path should answer `OK` (proxied from LiveKit on loopback). WebRTC media is not carried by Nginx: it uses TCP 7881 and UDP 7882 directly on the host, so firewall rules are also required.

Certificate renewal: the HTTPS block keeps the port 80 webroot path `/.well-known/acme-challenge/` available, so `certbot renew` can use the webroot method. Confirm `/etc/letsencrypt/renewal/livekit.sellspark.in.conf` uses webroot. Renew both `meet.sellspark.in` and `livekit.sellspark.in` certificates; `certbot renew --dry-run` is a safe check.

## 13. Self-hosted LiveKit, TURN and recording

The Compose project now includes a dedicated `livekit` service (`livekit/livekit-server:v1.14.1`). Group meetings use `/meet/:code` with LiveKit as before. Direct 1:1 and small-group chat calls still use native WebRTC over Socket.IO and are **not** changed; `CHAT_STUN_URLS` and `CHAT_TURN_*` remain separate from LiveKit.

### Architecture and URLs

The four services are `meeting-db`, `meeting-api`, `meeting-web` and `livekit`, all on network `meeting-platform-internal`. The `livekit` service is independently manageable (`docker compose restart livekit`).

| Variable | Value | Used by | Meaning |
|---|---|---|---|
| `LIVEKIT_URL` | `wss://meet.sellspark.in/livekit` (temporary); `wss://livekit.sellspark.in` (permanent, after migration) | `meeting-api` (returned to browsers in the meeting pass) | Public secure WebSocket URL. Temporary route uses host Nginx on `meet.sellspark.in` at `/livekit/`; permanent route uses DNS `livekit.sellspark.in`. |
| `LIVEKIT_API_URL` | `http://livekit:7880` (set by Compose for `meeting-api`) | `meeting-api` only | Internal Docker service DNS and LiveKit API port. Never sent to browsers. |
| `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET` | generated on the server | `livekit` and `meeting-api` | Same key/secret pair on both sides. Never add to client build args; the secret never reaches the browser. |

The LiveKit container passes its non-secret settings and the key pair through the official `LIVEKIT_CONFIG` environment variable in `docker-compose.yml`. Compose substitution reads the key pair from root `.env`; no credential is stored in Compose, Dockerfiles, source or Nginx files.

Browser flow (temporary): browser joins `wss://meet.sellspark.in/livekit` → host Nginx `location ^~ /livekit/` (TCP 443), path rewritten `/livekit/rtc` → `/rtc` → `127.0.0.1:7880` → `meeting-livekit`. Browser flow (permanent, later): `wss://livekit.sellspark.in` → host Nginx `livekit.sellspark.in.conf` → `127.0.0.1:7880` → `meeting-livekit`. Backend flow: `meeting-api` → `http://livekit:7880` on the internal Docker network (never the public URL). LiveKit webhook flow: `meeting-livekit` → `https://meet.sellspark.in/api/meet/webhook`.

### Temporary and permanent endpoints

Temporary shared-hostname setup (current): `LIVEKIT_URL=wss://meet.sellspark.in/livekit`. It needs only the `meet.sellspark.in` certificate and `meet.sellspark.in.conf` with the `/livekit/` location. No `livekit.sellspark.in` DNS or certificate is required.

Permanent dedicated-hostname setup (later): `LIVEKIT_URL=wss://livekit.sellspark.in`. It requires the `livekit.sellspark.in` DNS A record, its certificate, and `deploy/nginx/livekit.sellspark.in.conf` as `/etc/nginx/conf.d/livekit.sellspark.in.conf` (procedure C in section 12).

Only `LIVEKIT_URL` changes during migration. Keep `LIVEKIT_API_URL=http://livekit:7880`, the RTC media settings (`7881/tcp`, `7882/udp`, `rtc.use_external_ip: true`), and the webhook URL unchanged. After editing `.env`, recreate `meeting-api` (`docker compose up -d --force-recreate meeting-api`); LiveKit does not need a media configuration change. The `livekit.sellspark.in` templates are kept in `deploy/nginx/` for this migration.

The `/livekit` path applies to signalling only. WebRTC media continues to connect directly to the server public IP on TCP `7881` and UDP `7882`.

### Credentials generation

Generate independent strong values on the server; put them only in root `.env` (mode 600). Do not reuse HRMS values, and do not use weak defaults.

```bash
printf 'LIVEKIT_API_KEY=lk_%s\n' "$(openssl rand -hex 12)"
printf 'LIVEKIT_API_SECRET=%s\n' "$(openssl rand -hex 48)"
```

Use hex/alphanumeric values without spaces, quotes, `:` or `#` (the config is YAML inside `LIVEKIT_CONFIG`). The API secret must be at least 32 characters. Copy the same two values into root `.env`. `meeting-api` receives them through `env_file: ./.env`; `livekit` receives them through Compose interpolation. Do not add either value to `VITE_*` variables or client build args.

### Webhook configuration

The `livekit` service config already sets the webhook to the existing Connect route:

```yaml
webhook:
  api_key: ${LIVEKIT_API_KEY}
  urls:
    - https://meet.sellspark.in/api/meet/webhook
```

No manual dashboard step is needed. The endpoint is `POST https://meet.sellspark.in/api/meet/webhook`; it stays public because LiveKit must reach it, and the route checks the LiveKit signature with the same key/secret. The code handles `room_started`, `participant_joined`, `participant_left`, `room_finished`, `egress_started`, `egress_updated`, `egress_ended`. If the webhook is wrong or unreachable, meeting status, attendance and recording completion do not update.

### Ports and firewall

| Port | Protocol | Config | Exposed to internet? | Purpose |
|---|---|---|---|---|
| 7880 | TCP | `port: 7880` | No (loopback `127.0.0.1:${LIVEKIT_API_PORT:-7880}` only) | LiveKit HTTP API and WebSocket signalling; host Nginx terminates TLS on 443 for `/livekit/` on `meet.sellspark.in` now, or `livekit.sellspark.in` later |
| 7881 | TCP | `rtc.tcp_port: 7881` | Yes | WebRTC ICE over TCP fallback for networks that block UDP |
| 7882 | UDP | `rtc.udp_port: 7882` | Yes | WebRTC ICE/UDP mux; all audio/video/data media uses this single UDP port |
| 443 | TCP | host Nginx | Yes (already) | HTTPS/WSS for `meet.sellspark.in` (including temporary `/livekit/`), and later `livekit.sellspark.in` |

`rtc.use_external_ip: true` makes LiveKit discover and advertise the server's public IP through STUN, which is correct for a cloud server where the container does not see the public IP. If STUN discovery is not correct on this server, set the public IP through `rtc.node_ip` in `LIVEKIT_CONFIG` and set `use_external_ip: false`; do not commit a real IP or invent one here. The server administrator must confirm the advertised IP with `docker compose logs livekit` (look for `nodeIP`/external candidate) after startup.

Server firewall / cloud security group: allow inbound TCP 7881 and UDP 7882 (plus 80/443 for Nginx). Do **not** allow inbound TCP 7880 from the internet. Use only the documented ports; do not open arbitrary ranges.

TURN for LiveKit (embedded TURN on 3478/5349 with a separate TURN hostname and certificate) is **not** enabled in this phase. It is separate from the existing `CHAT_TURN_*` settings used by direct 1:1 calls. Add LiveKit TURN later only if testing shows browser networks that block both UDP and ICE/TCP.

### Recording stays disabled

`RECORDINGS_ENABLED=false` is set explicitly in Compose for `meeting-api` and in `.env.example`. No Egress service is included and no recording/OCI configuration is added in this phase. Live meetings work without Egress. Recording requires a future phase with a LiveKit Egress worker, shared recording storage mounted at the same path in Egress and `meeting-api`, and Oracle Cloud Object Storage (`OCI_COMPARTMENT_ID` plus an OCI config file). Keep `RECORDINGS_ENABLED=false` until those are verified.

### First-time startup and health checks

Use the general first-start sequence in section 6. `livekit` starts with the final `docker compose up -d` and requires `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` in `.env`; Compose fails fast if they are missing.

```bash
docker compose ps
docker compose logs --tail=100 livekit
curl -fsS http://127.0.0.1:7880/ && echo                     # should print OK
curl -fsS https://meet.sellspark.in/livekit/ && echo         # temporary route after Nginx reload
curl -fsS https://livekit.sellspark.in/ && echo              # permanent route after migration
curl -fsS http://127.0.0.1:3200/api/meet/config # authenticated route; browser config also uses LIVEKIT_URL
```

`docker compose ps` should show `meeting-livekit` healthy. Then create a test meeting and join from a browser; check the browser network tab shows a WebSocket to `wss://meet.sellspark.in/livekit/rtc?...` (temporary; or `wss://livekit.sellspark.in/rtc?...` after migration) and UDP/TCP traffic to the media ports.

### Troubleshooting browser WebSocket and media connectivity

- **Meeting page says meetings are not set up (503):** `meeting-api` lacks `LIVEKIT_URL`, `LIVEKIT_API_KEY` or `LIVEKIT_API_SECRET`, or the values did not reload. Check `docker compose config` and recreate `meeting-api` after `.env` changes: `docker compose up -d --force-recreate meeting-api`.
- **Signalling fails / WebSocket does not connect:** temporary endpoint: check `curl https://meet.sellspark.in/livekit/` and confirm `meet.sellspark.in.conf` has the `/livekit/` location. Permanent endpoint: check `curl https://livekit.sellspark.in/` and its DNS A record. Also check the Nginx error log and `livekit` logs. Confirm the browser receives the configured `LIVEKIT_URL` (temporary `wss://meet.sellspark.in/livekit`, permanent `wss://livekit.sellspark.in`), not `http://livekit:7880`.
- **Participant joins but no audio/video:** an HTTPS/WebSocket connection alone is not enough. Confirm firewall/security group allows inbound TCP 7881 and UDP 7882, and that `docker ps` shows `0.0.0.0:7881->7881/tcp` and `0.0.0.0:7882->7882/udp`. In LiveKit logs, confirm the advertised external IP is the server public IP. Test from an external network, not only the server's LAN.
- **Only some networks fail media:** UDP may be blocked. ICE/TCP 7881 is already enabled; if corporate networks also block that, LiveKit TURN (separate hostname/certificate) is the next step. Direct 1:1 calls use their own `CHAT_TURN_*` settings and are unaffected.
- **Webhook errors / meeting status does not update:** confirm `livekit` logs can reach `https://meet.sellspark.in/api/meet/webhook`, and that both containers use the same key/secret pair.
- **Login works but API calls fail from the container:** internal calls must use `http://livekit:7880`, not the public URL. Compose enforces this for `meeting-api`.

### Restarting and updating LiveKit safely

```bash
# Restart only LiveKit; API, database and web stay up
docker compose restart livekit

# Recreate only LiveKit after a config/env change
docker compose up -d --force-recreate livekit

docker compose logs --tail=100 livekit
```

To update the pinned version safely:

1. Read the LiveKit Server release notes and check compatibility with `livekit-server-sdk 2.20.0`, `@livekit/protocol 1.53.0` and `livekit-client 2.15.5`.
2. Change the `image:` tag in `docker-compose.yml` from `livekit/livekit-server:v1.14.1` to the new pinned tag (do not use `latest`).
3. Test locally/staging first: `docker compose pull livekit`, then `docker compose up -d --force-recreate livekit`.
4. Verify health, one real meeting from an external network, webhooks and meeting status.
5. Keep the previous tag noted for rollback; rollback by restoring the old tag and recreating only `livekit`.

Building the images does not verify real audio, video, webhooks or media connectivity. Test a real meeting from an external network after deployment.
