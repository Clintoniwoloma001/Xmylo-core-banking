# Xmylo Core Banking

A local core banking stack for a Nigerian microfinance bank: the Apache Fineract banking engine, the Xmylo staff console for branch and back-office staff, and Xmylo internet banking for customers. Everyone signs in through Keycloak with a password and a code from an authenticator app. Everything runs on your machine with Docker Compose.

| App | Who uses it | Address |
|---|---|---|
| Xmylo internet banking | Customers | http://localhost:4200 |
| Xmylo staff console | Tellers, loan officers, admins | http://localhost:4201 |
| Sign-in (Keycloak) | Everyone signs in here; admins manage users | http://localhost:4203/admin/ |
| Test mailbox | Security emails sent to customers | http://localhost:4202 |
| Fineract API | Integrations, scripts | https://localhost:8443/fineract-provider/api/v1 |

**Local demo only.** See [Before going live](#before-going-live).

## Quick start

```bash
cp .env.example .env.fineract      # then set FINERACT_DB_PASSWORD and FINERACT_ADMIN_PASSWORD in it
./scripts/xmylo.sh up              # first run builds the images, adds the other secrets and starts the bank
./scripts/xmylo.sh seed            # demo products, staff, customers and their sign-ins; safe to re-run
./scripts/xmylo.sh logins          # print the demo logins
```

The first `up` takes a while: the staff console builds on your machine (Node.js 20.19 or newer, about a minute) and the customer image builds in Docker. After that, `up` starts in under a minute once Fineract is healthy.

Other commands: `./scripts/xmylo.sh status`, `logs [db|fineract|keycloak|staff|customer|compliance|hub]`, `build [staff|customer|compliance|hub|all]`, `reports`, `backup`, `backup-check`, `security-check`, `preflight`, `down`.

Going live: [docs/GO-LIVE.md](docs/GO-LIVE.md). What the RFP asks for and what is built: [docs/RFP-COMPLIANCE.md](docs/RFP-COMPLIANCE.md).

Never run `docker compose down -v`. It deletes the bank database. The script never does.

## Demo logins

The seed creates these accounts. Passwords are in [scripts/demo/demo-data.mjs](scripts/demo/demo-data.mjs); `./scripts/xmylo.sh logins` prints them as a table.

| Username | Person | Where | Can do |
|---|---|---|---|
| `xmylo` | Bank administrator | Staff console | Everything (Fineract's built-in administrator, renamed from `mifos`) |
| `xmylo.admin` | Ngozi Eze, Super user | Staff console | Everything, including approving and disbursing loans |
| `xmylo.teller` | Sade Balogun, Branch Teller | Staff console | Look up customers, deposits, withdrawals, loan repayments |
| `xmylo.loans` | Emeka Nwosu, Loan Officer | Staff console | Create customers and loan applications; cannot approve or disburse |
| `adaeze` | Adaeze Okafor | Internet banking | Two savings accounts, one active loan, a saved beneficiary |
| `ibrahim` | Ibrahim Musa | Internet banking | Savings account and loans |
| `folake` | Folake Adeyemi | Internet banking | One savings account |

Staff logins don't work in internet banking, and customer logins are refused by the staff console.

Every sign-in asks for the password and then a 6-digit code from an authenticator app (Google Authenticator, Microsoft Authenticator, FreeOTP and others). The first sign-in shows a QR code to scan; the app then gives a new code every 30 seconds.

The administrator's password is `FINERACT_ADMIN_PASSWORD` in `.env.fineract`. `./scripts/xmylo.sh up` renames Fineract's built-in `mifos` user to `FINERACT_ADMIN_USER` (`xmylo`) and sets that password in Fineract; the seed gives it the same password in Keycloak, which is where it is checked.

Keycloak keeps one sign-in per browser. To use internet banking and the staff console side by side, open one of them in a private window.

## Sign-in, authenticator apps and lost phones

Keycloak (realm `xmylo`) holds every password and authenticator. Sign in to its admin console at http://localhost:4203/admin/ with `KEYCLOAK_ADMIN_USER` / `KEYCLOAK_ADMIN_PASSWORD` from `.env.fineract`.

- **Lost or new phone:** in Keycloak, open Users, then the person, then Credentials, and delete the OTP entry. They scan a new QR code at their next sign-in. Check their identity first: whoever signs in next with the password sets up the authenticator.
- **Forgotten password:** in the same Credentials tab, use Reset password and tick Temporary; they choose their own at the next sign-in. Signed-in users change theirs from Profile (both apps), which opens Keycloak's page.
- **Locked out:** after 5 wrong passwords or codes Keycloak locks the sign-in for a while. Users, then the person, shows the lock and can lift it.
- **New staff:** create the user in the staff console as usual, then in Keycloak create a user whose ID and username are the same Fineract username, give them the `staff` realm role, an email and a temporary password. New customers get the `customer` role. The seed does this for the demo accounts (the Sign-ins step in [scripts/demo/seed.mjs](scripts/demo/seed.mjs)).
- Passwords: at least 12 characters with upper and lower case, a number and a symbol, not the username or email, and not one of the last 3.

## What customers can do (internet banking)

- See all savings and loan balances on one page.
- Open a savings statement: search, filter money in or out, pick dates, download CSV, print.
- Transfer between their own accounts, repay a loan, or pay a saved beneficiary at the bank. Every transfer has a review step and a receipt.
- Approve every transfer and loan repayment with a 4-digit transfer PIN. Customers without one set it on the review step of their first transfer, or in Profile. Three wrong PINs lock it; they unlock it by signing in again (password and authenticator code) and choosing a new one. Easy PINs such as 1234, 1111 or 1212 are refused.
- Approve transfers with a fingerprint, face or screen lock instead of the PIN, on devices that have one: turn it on per device in Profile (it asks for the PIN first). The approval is tied to the exact amount and accounts shown, works once, and the PIN always still works. Devices can be removed from Profile.
- Get an email when their PIN is set, changed or locked, or a fingerprint or face device is added or removed. Locally these land in the test mailbox.
- Add, edit and remove beneficiaries, each with a per-transfer limit.
- Apply for a loan, see the repayment schedule before sending, and follow the application until staff approve it.
- Change their password or add another authenticator app from Profile (on Keycloak's pages).

How it's built: [apps/customer-web](apps/customer-web) is a React app served by a small Node server. The server signs customers in with Keycloak (OpenID Connect, authorisation code with PKCE, as a confidential client) and keeps the tokens on the server, behind an httpOnly, SameSite=Strict cookie; Fineract checks the same token on every call. It only calls Fineract's self-service endpoints, refuses cross-site requests, signs people out after 10 idle minutes, and sends each transfer once even if the customer double-clicks. PINs (scrypt with a server-side pepper, `XMYLO_PIN_PEPPER`) and fingerprint or face keys (WebAuthn public keys; nothing biometric leaves the device) are kept in `/data/security.db` in the `xmylo-customer-data` volume. Run its tests with `cd apps/customer-web && npm test`.

## Staff console

[third_party/mifos-web-app](third_party/mifos-web-app) is the open-source Mifos X web app (MPL-2.0), rebranded as Xmylo. It is served by nginx in the `staff` container, which also proxies the Fineract API so the browser never has to accept Fineract's self-signed certificate. Staff sign in through Keycloak (client `xmylo-staff-console`); the console then reads the person's Fineract roles and permissions. What was changed from upstream is listed in [third_party/README.md](third_party/README.md).

The password field in the console's Users screen only changes the Fineract copy, which is no longer used to sign in. Change sign-in passwords in Keycloak.

## Stack

| Component | Version | Source |
|---|---|---|
| Apache Fineract | 1.12.1 | `apache/fineract:1.12.1` |
| PostgreSQL | 16 | `postgres:16-alpine` (databases for Fineract and Keycloak) |
| Keycloak | 26.8.2 | `quay.io/keycloak/keycloak:26.8.2`, realm in `infrastructure/keycloak` |
| Staff console | Mifos X web app, Angular 20 | vendored in `third_party/mifos-web-app`, built by `Dockerfile.staff` |
| Internet banking | React 19, Node 22 | `apps/customer-web`, built by `Dockerfile.customer` |

Fineract 1.16.1 was requested but isn't used: there is no published image for it, and building it needs Java 25. See [VERSION_LICENSE.md](VERSION_LICENSE.md).

## Ports

| Service | Host | Container |
|---|---|---|
| Internet banking | 127.0.0.1:4200 | 8080 |
| Staff console | 127.0.0.1:4201 | 80 |
| Test mailbox | 127.0.0.1:4202 | 8025 |
| Keycloak | 127.0.0.1:4203 | 8080 |
| Fineract (HTTPS, self-signed) | 127.0.0.1:8443 | 8443 |
| PostgreSQL | 127.0.0.1:5434 | 5432 |

Everything listens on this machine only. To open the web apps and Keycloak to your local network, set `XMYLO_WEB_BIND=0.0.0.0` before `up`, and set `XMYLO_IB_URL`, `XMYLO_STAFF_URL` and `XMYLO_IDENTITY_URL` to the addresses people will use. Fingerprint and face approval only works on `localhost` or over HTTPS. These ports avoid 5432, 5433, 8180 and 6379, which other projects on this machine use.

## Development

Internet banking with hot reload, against the running Fineract:

```bash
cd apps/customer-web
npm install
npm run dev        # http://localhost:5173 (API on :4300)
```

It signs in through the running Keycloak and reads its client secret and PIN pepper from `.env.fineract`.

Staff console: change files in `third_party/mifos-web-app`, then `./scripts/xmylo.sh build staff && ./scripts/xmylo.sh up`.

Keycloak's sign-in pages use the themes in `infrastructure/keycloak/themes`. After changing one, run `docker restart xmylo-identity`; browsers may keep the old file until a hard refresh. The realm file is only read when the realm doesn't exist yet: make later changes in the admin console (and in the file, for new installs).

## Fineract API

- Base: `https://localhost:8443/fineract-provider/api/v1`
- Header: `Fineract-Platform-TenantId: default`
- Fineract only accepts Keycloak access tokens (`Authorization: Bearer ...`); basic auth is off. Scripts use the `xmylo-ops` client, which acts as the Fineract user `xmylo-ops` (Super user):

```bash
set -a; . ./.env.fineract; set +a
TOKEN=$(curl -s -d grant_type=client_credentials -d client_id=xmylo-ops --data-urlencode "client_secret=$XMYLO_OPS_CLIENT_SECRET" \
  http://localhost:4203/realms/xmylo/protocol/openid-connect/token | jq -r .access_token)
curl -k -H "Authorization: Bearer $TOKEN" -H "Fineract-Platform-TenantId: default" https://localhost:8443/fineract-provider/api/v1/offices
```

Databases: `fineract_tenants` (tenant registry) and `fineract_default` (bank data), owned by the `postgres` user.

## Before going live

This stack is set up for a laptop demo. At minimum:

- Fineract's self-service module is switched on for internet banking, and Fineract itself warns that it is not considered safe for production. Review it, or put a dedicated channel service in front of the core.
- Give Fineract a real TLS certificate, then remove `FINERACT_ALLOW_SELF_SIGNED` from the `customer` service.
- Serve both web apps and Keycloak over HTTPS and set `XMYLO_SECURE_COOKIE=true`. Run Keycloak with a TLS certificate or behind a TLS proxy (it runs with plain HTTP here).
- The administrator `xmylo` has a 4-digit password, set on request for the demo. It is far too weak for a bank: Keycloak's own policy would refuse it, and the seed only gets past that by storing a pre-hashed password. Replace it, and disable or remove the demo accounts.
- First sign-in sets up the authenticator for whoever knows the password. Give new users a temporary password in person at the branch, or switch Keycloak to send an activation email, so nobody else can enrol their phone first.
- Keep `XMYLO_PIN_PEPPER` secret and backed up: changing it makes every transfer PIN stop working, and customers would have to reset theirs.
- Fineract answers a bad or tampered token with a 500 error rather than 401. Internet banking treats both as signed out, but watch for it in monitoring.
- This Fineract build fails to list a customer's own client records on PostgreSQL (`self/clients`); internet banking works around it by finding the record through the customer's accounts.
- The demo beneficiaries are written to the database directly by the seed because Fineract's API for them needs a customer token. Real customers add their own in internet banking.

## Files kept out of Git

- `.env`, `.env.fineract`: secrets
- `docker-data/`: local data and database backups
- `dist/`, `node_modules/`: build output
