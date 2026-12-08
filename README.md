# Xmylo Core Banking — Mifos X / Apache Fineract Local MVP

30-minute local banking demonstration. Staff-facing banking UI via **Mifos X Web App** backed by **Apache Fineract**, orchestrated with **Docker Compose**.

## Stack (pinned)

| Component | Version | Image |
|---|---|---|
| Apache Fineract (backend) | 1.12.1 | `apache/fineract:1.12.1` |
| PostgreSQL | 16 (alpine) | `postgres:16-alpine` |
| Mifos X Web App (staff UI) | master | `openmf/web-app:master` |

## Deviation from plan (important)

Requested **Fineract 1.16.1**, but it could not be deployed in this sprint:
- No published Docker image for 1.16.1 (Docker Hub publishes only up to 1.12.1).
- Fineract 1.16.1 requires Java 25 to build from source; this machine has Java 21.

Nearest verified compatible stable release deployed instead: **Fineract 1.12.1** (published image, Java 21 compatible). See `VERSION_LICENSE.md`.

## Ports (host)

| Service | Host port | Container port | Notes |
|---|---|---|---|
| PostgreSQL | 5434 | 5432 | `fineract_tenants`, `fineract_default` |
| Fineract (HTTPS) | 8443 | 8443 | Self-signed certificate — accept in browser |
| Mifos Web | 4200 | 80 | Staff-facing UI |

These ports were chosen because 5432, 5433, 8180, 6379 are already in use by other projects on this machine which are left untouched.

## Start the stack

```bash
cd ~/Developer/Xmylo-core-banking
docker compose --env-file .env.fineract -p xmylo-banking up -d
```

Wait for the `fineract` container to become healthy, then:
1. Open **https://localhost:8443** once and accept the self-signed certificate.
2. Open **http://localhost:4200**.

## Stop / restart the stack

```bash
# Stop (keeps volumes/data)
docker compose --env-file .env.fineract -p xmylo-banking down

# Restart
docker compose --env-file .env.fineract -p xmylo-banking up -d
```

Never run `docker compose down -v` — that destroys the PostgreSQL volume.

## Login

- URL: http://localhost:4200
- Username: `mifos`
- Password: `password`
- Tenant: `default`

## Fineract API

- Base: https://localhost:8443/fineract-provider/api/v1
- Auth: Basic `mifos` / `password`
- Header: `Fineract-Platform-TenantId: default`
- Example: `curl -k -u mifos:password -H "Fineract-Platform-TenantId: default" https://localhost:8443/fineract-provider/api/v1/offices`

## Databases

- `fineract_tenants` (tenant registry)
- `fineract_default` (default/demo tenant data)
- DB user: `postgres`

## Verification

See `mvp-verification-report.md` for the banking operations successfully tested.

## Files kept out of Git

- `.env` — existing keycloak stack secrets (untouched)
- `.env.fineract` — fineract stack secrets (gitignored via `.env.*`)
- `docker-data/` — bind mounts / local data (gitignored)
