# Version & Licence Record

## Pinned component versions

| Component | Version | Image / Source | Licence |
|---|---|---|---|
| Apache Fineract (backend) | 1.12.1 | `apache/fineract:1.12.1` — https://github.com/apache/fineract (tag `1.12.1`) | Apache Licence 2.0 |
| PostgreSQL | 16 (alpine) | `postgres:16-alpine` | PostgreSQL Licence |
| Mifos X Web App (staff UI) | master | `openmf/web-app:master` — https://github.com/openMF/web-app | Mozilla Public Licence v2.0 |

## Host toolchain

- Docker: 29.10.1
- Docker Compose: v5.8.1
- Java: 21.0.13.1 (Homebrew)
- Node.js: v26.9.0 / npm 11.19.1 (not used; web app runs from published image)

## Deviation from requested stack

Requested **Apache Fineract 1.16.1** — **NOT deployed**.
- No published Docker image for 1.16.1 (Docker Hub publish list: 1.10.1, 1.11.0, 1.12.0, 1.12.1).
- Building 1.16.1 from source requires Java 25; host provides Java 21.

Nearest verified compatible stable release deployed instead: **Apache Fineract 1.12.1** (published image, Java 21 compatible).

## Tenant & credentials (local demo only — not production)

- Tenant identifier: `default`
- Default tenant database: `fineract_default`
- Tenants database: `fineract_tenants`
- Default staff login: `mifos` / `password`
- Fineract master password: `fineract`

## Databases created at init

`fineract_tenants`, `fineract_default` — owned/granted to DB user `postgres`.
