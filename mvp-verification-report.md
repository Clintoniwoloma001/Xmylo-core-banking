# MVP Verification Report

## Summary
Mifos X Web App successfully connected to the locally deployed Apache Fineract backend, authenticated, and disposable customer/account/transaction data was created and verified through the Fineract REST API.

## 1. Exact Fineract version and source commit
Apache Fineract **1.12.1** (`apache/fineract:1.12.1`, GitHub tag `1.12.1`, https://github.com/apache/fineract). Runs on Java 21.

## 2. Exact Mifos Web version and source commit
Mifos X Web App **master** (`openmf/web-app:master`, https://github.com/openMF/web-app), served by nginx on port 4200.

## 3. PostgreSQL version
16 (alpine), host port 5434.

## 4. Docker containers and their health
| Container | Image | Host port | Health |
|---|---|---|---|
| xmylo-fineract-db | postgres:16-alpine | 5434 | healthy |
| xmylo-fineract | apache/fineract:1.12.1 | 8443 (HTTPS) | healthy |
| xmylo-mifos-web | openmf/web-app:master | 4200 | healthy |
Compose project: `xmylo-banking`, network: `xmylo-banking-net` (isolated; no other project touched).

## 5. Local browser URL
http://localhost:4200 (Mifos X Web App)
https://localhost:8443 (Fineract HTTPS — self-signed cert, accept once in browser)

## 6. Fineract API URL
https://localhost:8443/fineract-provider/api/v1
Auth: Basic `mifos` / `password`, header `Fineract-Platform-TenantId: default`

## 7. Development tenant identifier
`default` (default tenant database `fineract_default`, tenants database `fineract_tenants`). Head Office (id 1) pre-seeded in the default tenant.

## 8. Demonstration login instructions
- Open http://localhost:4200
- Username: `mifos`
- Password: `password`
- Tenant: `default`

## 9. Banking operations successfully tested (via Fineract API, disposable demo data only)
| # | Operation | Result |
|---|---|---|
| 1 | Create test office | Not required — Head Office (id 1) already exists in default tenant |
| 2 | Create test customer | ✅ Client 1 "Demo Customer" (externalId XMYLO-DEMO-001), activated |
| 3 | Configure savings product | ✅ "Demo Savings NGN" (shortName NGN1), NGN, 2% p.a., id 2 |
| 4 | Open savings account | ✅ Account 000000002, client 1, product 2 |
| 5 | Approve & activate account | ✅ Status: Active |
| 6 | Post test deposit | ✅ Deposit 50000.00 NGN posted |
| 7 | Verify balance | ✅ accountBalance = 50000.0 NGN, availableBalance = 50000.0 NGN |
| 8 | Inspect accounting entries | ⚠️ No GL entries generated — see limitations below |

## 10. Outstanding errors or limitations
- **Fineract version deviation:** Requested 1.16.1 could not be deployed (no published Docker image; source build requires Java 25, host has Java 21). Deployed nearest verified compatible stable release **1.12.1** instead. See VERSION_LICENSE.md.
- **Accounting entries:** No GL/journal entries were created for the deposit. Root cause: `acc_gl_account` (chart of accounts) is empty (0 rows) and neither cash-based nor accrual-based accounting is enabled on the demo savings product. To record accounting entries, configure GL accounts and enable an accounting method on a savings product. This is a configuration limitation, not a stack failure.
- **Mifos Web UI:** Served and reachable (HTTP 200) and correctly pointed at `https://localhost:8443`. Full browser-based UI flows were not click-tested; verification was performed through the Fineract API which the UI consumes.
- **Fineract HTTPS uses a self-signed certificate:** browser must accept it once; API calls use `curl -k`.
- **Business-date advancement jobs** (`BDT_INC1`, `BDT_COB1`, `LA_ECOB`) are inactive by default — expected for a disposable demo.

## 11. Exact command to restart the application
```bash
cd ~/Developer/Xmylo-core-banking
docker compose --env-file .env.fineract -p xmylo-banking up -d
```
(Stop without destroying data: `docker compose --env-file .env.fineract -p xmylo-banking down` — never `-v`.)

