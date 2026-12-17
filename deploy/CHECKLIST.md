# Production setup checklist

Use this before and during the first deployment. Do not run anything against production until you approve it.

## Before copying

- [ ] Confirm the target server has the repository updated (no local `.env` in the copy).
- [ ] Confirm `meet.sellspark.in` DNS points to the server.
- [ ] Temporary phase: `livekit.sellspark.in` DNS and certificate are not needed; LiveKit uses `wss://meet.sellspark.in/livekit` on the existing `meet.sellspark.in` hostname. Plan `livekit.sellspark.in` DNS A record and its certificate only for the later permanent migration.
- [ ] Confirm whether a TLS certificate exists for `meet.sellspark.in`. If not, plan procedure A in `deploy/README.md` section 12. Procedure C (`livekit.sellspark.in`) is for the permanent migration.
- [ ] Confirm existing HRMS/CRM/Invoice/PashuCare containers, volumes and networks are untouched.
- [ ] Confirm `docker compose` and `docker` work on the server.

## On the server: read-only pre-checks

- [ ] Check loopback ports are free: `ss -ltn | grep -E ':(3200|8092|7880|7881)\b' || true`
- [ ] Check UDP media port is free: `ss -lunp | grep -E ':7882\b' || true`
- [ ] Check running containers and ports: `docker ps --format '{{.Names}}\t{{.Ports}}'`
- [ ] If a loopback port is busy, change `BACKEND_PORT`/`FRONTEND_PORT`/`LIVEKIT_API_PORT` in `.env` and the matching Nginx upstream.
- [ ] Check for Nginx conflicts:
  `sudo grep -RnE 'server_name[^;]*meet\.sellspark\.in|upstream (meet_sellspark_api|meet_sellspark_web)|SSL_meet_sellspark' /etc/nginx/conf.d /etc/nginx/nginx.conf 2>/dev/null || true`
- [ ] Check LiveKit hostname Nginx conflicts:
  `sudo grep -RnE 'server_name[^;]*livekit\.sellspark\.in|upstream livekit_sellspark_ws|SSL_livekit_sellspark' /etc/nginx/conf.d /etc/nginx/nginx.conf 2>/dev/null || true`
- [ ] Confirm firewall/security group allows inbound TCP 7881 and UDP 7882 from the internet, plus TCP 80/443 for Nginx. Do not expose TCP 7880.
- [ ] Only if HRMS integration is needed: confirm the network and container attachment:
  `docker network ls | grep sellshrms_hrms-network`
  `docker inspect -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}' sells-hrms-app`
  `docker port sells-hrms-app 8080`
- [ ] Confirm `sells-hrms-app` listens on port 8080 on the shared network before using `HRMS_API_URL=http://sells-hrms-app:8080`.

## Environment

- [ ] `cp .env.example .env && chmod 600 .env`
- [ ] Fill required startup values from `deploy/ENVIRONMENT.md` (`MYSQL_ROOT_PASSWORD`, `DB_USER`, `DB_PASSWORD`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `CONNECT_SHARED_SECRET`).
- [ ] Generate new secrets with `openssl rand -hex 48`; do not reuse HRMS JWT secrets.
- [ ] Confirm `CONNECT_PUBLIC_URL`, `CLIENT_URL`, `FRONTEND_URL` are `https://meet.sellspark.in`.
- [ ] Set `HRMS_API_URL=http://sells-hrms-app:8080` when using HRMS integration with `deploy/compose.hrms-network.yaml`.
- [ ] Set `VITE_HRMS_URL` to the real HRMS public URL if needed.
- [ ] Set `LIVEKIT_URL=wss://meet.sellspark.in/livekit` in `.env` for the temporary shared-hostname setup. Compose sets `LIVEKIT_API_URL=http://livekit:7880` for `meeting-api` and uses `http://livekit:7880` internally; do not change this to the public URL.
- [ ] Generate new `LIVEKIT_API_KEY` (`lk_` + `openssl rand -hex 12`) and `LIVEKIT_API_SECRET` (`openssl rand -hex 48`) on the server and put the same pair in root `.env`. Use hex/alphanumeric only; secret at least 32 characters.
- [ ] Confirm the API secret is not in any `VITE_*` value, client build arg, log or chat.
- [ ] Supply TURN/STUN values if direct 1:1 calls need them; keep them separate from LiveKit.
- [ ] Confirm `RECORDINGS_ENABLED=false` is explicit and no Egress service exists. Do not enable recording until a later phase verifies Egress, shared storage and OCI.
- [ ] Do not mount HRMS upload directories, HRMS MySQL data or `sells-hrms-mysql`.

## First deployment and migration

- [ ] Run `docker compose build`
- [ ] Run `docker compose up -d meeting-db`; wait until `meeting-db` is healthy with `docker compose ps`
- [ ] Run `docker compose run --rm meeting-api node scripts/migrate.js` (dry run; confirm the list)
- [ ] Take a database backup before any later migration on a populated database (see `deploy/README.md` section 10)
- [ ] Run `docker compose run --rm meeting-api node scripts/migrate.js --run`
- [ ] Run `docker compose up -d` (add `-f deploy/compose.hrms-network.yaml` if HRMS integration is enabled); this starts `meeting-api`, `meeting-web` and `livekit`
- [ ] Check `curl -fsS http://127.0.0.1:3200/api/health`
- [ ] Check `curl -I http://127.0.0.1:8092/`
- [ ] Check `curl -fsS http://127.0.0.1:7880/` returns `OK` and `docker compose ps` shows `meeting-livekit` healthy
- [ ] Check `schema_migrations` has the applied file names
- [ ] Check `docker compose logs --tail=100 meeting-api` and `docker compose logs --tail=100 livekit`
- [ ] Confirm `docker ps` shows LiveKit media ports `0.0.0.0:7881->7881/tcp` and `0.0.0.0:7882->7882/udp`, and port 7880 only on `127.0.0.1`

## Nginx and TLS

Procedure A: no certificate exists yet (never run `nginx -t` against the HTTPS file before the certificate exists).

- [ ] Install temporary ACME config as `/etc/nginx/conf.d/meet.sellspark.in.conf`:
  `sudo mkdir -p /var/www/certbot`
  `sudo cp deploy/nginx/meet.sellspark.in.acme.conf /etc/nginx/conf.d/meet.sellspark.in.conf`
- [ ] Run `sudo nginx -t` and `sudo systemctl reload nginx`
- [ ] Issue certificate: `sudo certbot certonly --webroot -w /var/www/certbot -d meet.sellspark.in`
- [ ] Confirm the certificate files exist under `/etc/letsencrypt/live/meet.sellspark.in/`
- [ ] Replace with the HTTPS config: `sudo cp deploy/nginx/meet.sellspark.in.conf /etc/nginx/conf.d/meet.sellspark.in.conf`
- [ ] Run `sudo nginx -t` and `sudo systemctl reload nginx` (only after validation passes)

Procedure B: certificate already exists.

- [ ] Confirm the certificate files exist under `/etc/letsencrypt/live/meet.sellspark.in/`
- [ ] Install HTTPS config as `/etc/nginx/conf.d/meet.sellspark.in.conf`
- [ ] Run `sudo nginx -t` and `sudo systemctl reload nginx`

Public checks:

- [ ] Check `curl -I https://meet.sellspark.in/` and `curl -fsS https://meet.sellspark.in/api/health`

Temporary LiveKit route on `meet.sellspark.in` (included in `meet.sellspark.in.conf`):

- [ ] After installing/reloading `meet.sellspark.in.conf`, check `curl -fsS https://meet.sellspark.in/livekit/` returns `OK` (proxied to `127.0.0.1:7880`).
- [ ] Confirm existing Connect routes still work: `https://meet.sellspark.in/` and `https://meet.sellspark.in/api/health`.

Permanent LiveKit hostname (`livekit.sellspark.in`), procedure C in `deploy/README.md` section 12 — later migration only:

- [ ] Confirm `livekit.sellspark.in` DNS points to the server.
- [ ] If no certificate exists: install `livekit.sellspark.in.acme.conf`, run `nginx -t` + reload, issue `certbot certonly --webroot -w /var/www/certbot -d livekit.sellspark.in`, then install `livekit.sellspark.in.conf`.
- [ ] If certificate exists: install `livekit.sellspark.in.conf`, run `nginx -t` + reload.
- [ ] Change only `LIVEKIT_URL=wss://livekit.sellspark.in` in `.env` and recreate `meeting-api`; keep `LIVEKIT_API_URL=http://livekit:7880` and the RTC media settings unchanged.
- [ ] Check `curl -fsS https://livekit.sellspark.in/` returns `OK`.
- [ ] Keep the dedicated `livekit.sellspark.in.conf` file available; do not remove the existing Connect routes in `meet.sellspark.in.conf`.

## After deployment

- [ ] Check the login page and one API request through HTTPS.
- [ ] Check Socket.IO connects at `/api/socket/` (browser network tab or logs).
- [ ] Check browser meeting config shows the public `LIVEKIT_URL` (temporary `wss://meet.sellspark.in/livekit`; permanent `wss://livekit.sellspark.in` after migration) and `meeting-api` logs show no connection errors to `http://livekit:7880`.
- [ ] Confirm the LiveKit webhook is active (configured in Compose to `https://meet.sellspark.in/api/meet/webhook`) and verify one real meeting from an external network before claiming media works. Check audio, video and meeting status/attendance updates.
- [ ] Verify direct 1:1/small-group calls still use `CHAT_STUN_URLS` / `CHAT_TURN_*` and work.
- [ ] Verify Egress shared folder and OCI storage before enabling `RECORDINGS_ENABLED` in a later phase (keep `false` now).
- [ ] Configure HRMS integration network/credentials and verify one directory sync.
- [ ] Configure CRM handoff/export values and verify one service call.
- [ ] Take a first database and volume backup and store it off-server.
- [ ] Record the current images as rollback tags before the next update.
