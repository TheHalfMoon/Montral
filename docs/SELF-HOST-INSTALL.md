# Self-Hosting Montral Community (v0.1.0 Candidate Guide)

> **Publication Status:** Montral Community remains on release **HOLD** pending owner authorization (`GREEN LIGHT MONTRAL`) and closure of open pre-publication items (`#169`, `#168`, `#158`). Run only from source checkouts you have inspected and authorized.

## 1. Prerequisites

- **Docker Engine + Compose v2** (recommended path) **or** **Node.js 24 LTS** + **pnpm 9+** + **PostgreSQL 17 or 18**
- Outbound HTTP/HTTPS network connectivity to the services you intend to monitor
- Optional: reverse proxy (Caddy, nginx, or Traefik) for HTTPS termination

## 2. Quick Start with Minimal Docker Compose

1. Clone the repository and prepare an environment file from [examples/.env.example](../examples/.env.example):

```bash
cp examples/.env.example .env
```

2. Replace `POSTGRES_PASSWORD` and `BETTER_AUTH_SECRET` with freshly generated random secrets (`openssl rand -hex 32`), and set `PUBLIC_URL` to the exact origin users visit in the browser.

3. Build and start Montral alongside PostgreSQL 18 (`postgres:18.7-alpine` with pinned `PGDATA=/var/lib/postgresql/18/docker`):

```bash
docker compose -f examples/docker-compose.minimal.yml up -d --build
```

4. Check readiness:

```bash
curl -fsS http://127.0.0.1:8080/health
```

The Node entrypoint runs idempotent database migrations inside a transaction before accepting traffic.

## 3. Reverse Proxy & TLS (Caddy Example)

Use [examples/Caddyfile.example](../examples/Caddyfile.example) when publishing behind Caddy on Linux:

- Terminate TLS at Caddy for your domain (`https://status.example.com`)
- Reverse-proxy traffic to `127.0.0.1:8080`
- Keep `TRUST_PROXY=true` and `PUBLIC_URL=https://status.example.com` aligned in `.env` so session cookies, rate limits, and email links resolve cleanly.

For multi-replica deployments or hardened isolated synthetic browser checks, use the full repository compose overlays (`docker-compose.yml`, `docker-compose.replicas.yml`, `docker-compose.browser.yml`).

## 4. Direct Node.js + PostgreSQL Run

```bash
pnpm install --frozen-lockfile
DEPLOY_TARGET=node pnpm --filter @montral/web build
pnpm --filter @montral/api run build:node
DATABASE_URL=postgres://montral:<pass>@127.0.0.1:5432/montral \
BETTER_AUTH_SECRET=<32-byte-hex> \
BETTER_AUTH_URL=http://127.0.0.1:8080 \
WEB_ORIGIN=http://127.0.0.1:8080 \
WEB_DIST=$(pwd)/apps/web/dist \
node apps/api/dist/server.mjs
```

## 5. Backup, Restore & Upgrade Safety

- **Online backup (PostgreSQL custom format)**:

```bash
docker compose -f examples/docker-compose.minimal.yml exec -T postgres \
  pg_dump -U montral -Fc montral > montral-backup.dump
```

- **Restore into an empty database**:

```bash
docker compose -f examples/docker-compose.minimal.yml stop montral
docker compose -f examples/docker-compose.minimal.yml exec postgres dropdb -U montral montral
docker compose -f examples/docker-compose.minimal.yml exec postgres createdb -U montral montral
docker compose -f examples/docker-compose.minimal.yml exec -T postgres \
  pg_restore -U montral -d montral --no-owner < montral-backup.dump
docker compose -f examples/docker-compose.minimal.yml up -d montral
```

- **Downgrade/mismatch guard**: An older Montral binary fails closed at startup if it detects a newer migration version (`Database migration history is ahead of this build`), protecting schema integrity and requiring restore from your pre-upgrade backup before rolling back binaries.
