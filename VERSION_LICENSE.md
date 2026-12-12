# Version & Licence Record

## Pinned component versions

| Component | Version | Image / Source | Licence |
|---|---|---|---|
| Apache Fineract (backend) | 1.12.1 | `apache/fineract:1.12.1` — https://github.com/apache/fineract (tag `1.12.1`) | Apache Licence 2.0 |
| PostgreSQL | 16 (alpine) | `postgres:16-alpine` | PostgreSQL Licence |
| Keycloak (sign-in) | 26.8.2 | `quay.io/keycloak/keycloak:26.8.2`; Xmylo realm and themes in `infrastructure/keycloak` | Apache Licence 2.0; the themes bundle Reddit Sans and Bricolage Grotesque (OFL-1.1, licence files next to the fonts) |
| Xmylo staff console | Mifos X web app, commit e9d7a7e (Angular 20.3) | vendored in `third_party/mifos-web-app` from https://github.com/openMF/web-app, rebranded | Mozilla Public Licence v2.0 (licence text shipped in the image at `/licenses/staff-console-MPL-2.0.txt`) |
| Xmylo internet banking | 1.0.0 | `apps/customer-web` (React 19, Vite 8, Node 22), written for Xmylo | Xmylo; npm dependencies under their own licences (MIT and OFL-1.1 for the fonts) |

## Host toolchain

- Docker: 29.10.1
- Docker Compose: v5.8.1
- Java: 21.0.13.1 (Homebrew)
- Node.js: v26.9.0 / npm 11.19.1 (builds the staff console on the host; the images use Node 22)

## Deviation from requested stack

Requested **Apache Fineract 1.16.1** — **NOT deployed**.
- No published Docker image for 1.16.1 (Docker Hub publish list: 1.10.1, 1.11.0, 1.12.0, 1.12.1).
- Building 1.16.1 from source requires Java 25; host provides Java 21.

Nearest verified compatible stable release deployed instead: **Apache Fineract 1.12.1** (published image, Java 21 compatible).

## Tenant & credentials (local demo only — not production)

- Tenant identifier: `default`
- Default tenant database: `fineract_default`
- Tenants database: `fineract_tenants`
- Fineract bootstrap admin: renamed from `mifos` to `xmylo` by `./scripts/xmylo.sh up`; password from `FINERACT_ADMIN_PASSWORD` (4 digits, on request: weak, replace before sharing the stack).
- Sign-in: Keycloak realm `xmylo`, password plus authenticator-app code for everyone. Fineract accepts only Keycloak tokens (basic auth off). Scripts use the `xmylo-ops` client and Fineract user.
- Demo staff and customer logins: `scripts/demo/demo-data.mjs` (print with `./scripts/xmylo.sh logins`)
- Self-service (internet banking) module: enabled. Fineract marks it as not safe for production.
- Fineract master password: `fineract`

## Databases created at init

`fineract_tenants`, `fineract_default` — owned/granted to DB user `postgres`. `keycloak` — owned by DB user `keycloak` (created by the one-shot `identity-db` service).
