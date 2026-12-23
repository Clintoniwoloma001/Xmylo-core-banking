# Going live

The software side is ready to install. Going live also needs contracts, live keys, certifications and sign-offs that only the bank can obtain. `./scripts/xmylo.sh preflight` lists every setting still missing.

## 1. What the bank must obtain

| Item | For | Notes |
|---|---|---|
| NIBSS participation: NIP, EasyPay and (later) e-mandate | Transfers in and out | NIBSS issues the connector address, institution code and test cases. Certification is required. |
| Prembly and/or QoreID (or Dojah) live keys | BVN, NIN, sanctions, PEP, face checks | Two providers give a backup. QoreID face checks need its own workflow and SDK set up with them. |
| CreditChek (or Dojah) live key | Credit bureau reports in loan origination | |
| Paystack, Flutterwave, Korapay, Interswitch live keys | Transfer and bill routes | Payouts must be enabled, the server's address allow-listed, and the balance funded. |
| Brevo account | All email | Verify the sender domain with SPF, DKIM and DMARC. Create an SMTP key and, for the API, an API key. |
| Termii account and sender ID | SMS codes | Ask for the DND route. |
| Three public addresses with DNS | Internet banking, staff console, sign-in | Certificates are obtained and renewed automatically. |
| Independent penetration test | CBN and RFP 5.8 | `security-check` below is not a replacement. |
| Compliance sign-off | Limits, provisioning rates, STR and CTR forms | See "Figures to confirm". |

Field names for **NIBSS EasyPay** and the **QoreID token address** are not published. They are settings here and are unproven until tested against the provider's sandbox. The same applies to every provider: each one passes tests against its published format, but none has been called with real keys yet.

## 2. Server

One Linux server (8 CPU, 32 GB memory, 200 GB encrypted disk) runs a small bank. Add a standby server in another data centre for disaster recovery. Open ports 80 and 443 only. Turn on disk encryption: the core banking database relies on it.

1. Copy the repository to the server, then `cp .env.example .env.fineract` and `chmod 600 .env.fineract`.
2. Set `XMYLO_ENV=production`, the three host names, bank details, provider keys and email settings. Set `FINERACT_MASTER_PASSWORD` **before the first start**: it encrypts stored credentials and cannot simply be changed later.
3. Run `./scripts/xmylo.sh preflight` until nothing is missing.
4. Run `./scripts/xmylo.sh up`. The services refuse to start with a simulator or test key where a live one is needed.
5. Do **not** run `seed`: it loads demonstration customers, and refuses in production.
6. Set `XMYLO_STAFF_ALLOW` to the bank's office and VPN addresses, so the staff console and Keycloak administration open only from there.

## 3. Set up the bank

- Create branches, staff, roles, chart of accounts, products and charges in the staff console. Give each person their own login and the smallest role that works.
- Switch on maker-checker for payments, journals, product changes, loan approval and write-off.
- Create the service logins, report definitions, payment types and code values that `scripts/demo/seed.mjs` creates for the demo. This step is not yet a separate production script; see "Known gaps".
- Reset the bootstrap Keycloak administrator: create named administrators with an authenticator, then remove the first one.

## 4. Payment routes

`XMYLO_TRANSFER_RAILS=nip,easypay,paystack,flutterwave,korapay,interswitch` lists the networks in order of preference; `XMYLO_BILLS_PROVIDER=interswitch,flutterwave` does the same for bills.

- A network that clearly did not send the payment is followed by the next one until one takes it.
- When none can send it, the customer's money is returned at once. If core banking is unavailable at that moment, the refund is on record and retried until done.
- When a network has not answered clearly (a timeout, or "in progress"), the money stays on hold and that network is asked for the result. The payment is neither resent nor refunded, because either could pay twice.
- After 24 hours without an answer the payment appears in the staff console under Payments. Two different people must agree on "paid" or "refund".
- Point each provider's webhook at `https://<internet banking>/hooks/<tenant>/<provider>`. NIP inward credits use `/nip/<tenant>/inward` over the private NIBSS link and are not opened to the internet.

## 5. Scheduled reports and email

Three schedules exist from the first start and need no set-up: **End of day** (02:30, covering the day before), **Daily loan portfolio and PAR** (02:45, the same day) and **End of month** (03:00 on the 1st, covering the month before). Files are kept 100 days in the staff console under **Scheduled reports**.

To email them, open the schedule, add addresses and save. You can also add daily, weekly or monthly schedules, choose the reports, time, branch and file type (Excel, CSV, Word or all three), produce or send one immediately, and send a test email. `XMYLO_REPORT_EMAIL_DOMAINS` limits recipients to the bank's own domains, because these files hold customer data.

**Portfolio at risk** comes in two forms. *Portfolio at Risk (Raw)* lists every loan with money outstanding, in the 66 columns of the bank's current extended report. *Portfolio Monitor (Analysed PAR)* compares areas, branches and account officers with the end of last month, with risk status: PAR up to 5% Continue Lending, 5% to 8% Watch List, above 8% Stop & Recover. PAR is the principal outstanding on loans with any instalment overdue, divided by all principal outstanding.

- Give every loan an account officer; loans without one appear under "Not assigned".
- Enter monthly lending targets per branch under Organization, Offices, the branch, `xmylo_disbursement_target`.
- Ministries, association and guarantor exposure columns stay empty: core banking has no such fields. IPPIS and tax numbers appear once added as customer identifiers with those names.
- The raw file holds BVNs, phone numbers and guarantor details. Email it only to people who need it.

Every staff role needs the `READ_ROLE` permission; without it the compliance, payments and scheduled reports screens refuse the person.

Customers are emailed for every deposit, withdrawal, fee and reversal, and for loan repayments due in three days, due today and missed. `XMYLO_TRANSACTION_ALERTS=false` turns this off.

Email passes through Brevo, which makes Brevo a data processor under the Nigeria Data Protection Act. Sign a data processing agreement and record the cross-border transfer basis.

## 6. Before opening to customers

1. `./scripts/xmylo.sh security-check` against a test installation; fix anything that fails.
2. Every provider in its sandbox: success, refusal, timeout, late success, webhook. Then one small live payment per provider.
3. `./scripts/xmylo.sh backup` then `backup-check`, which restores the backup into a scratch database and compares counts. Schedule `backup` nightly, copy the files off-site, and keep `XMYLO_BACKUP_KEY` somewhere other than the server.
4. User acceptance, load test at expected peak, and migration rehearsal with reconciled totals.
5. Pilot with staff accounts and low limits.

## 7. Daily running

- `./scripts/xmylo.sh status` and `logs`. Alert on lines containing `ALERT`, `rested for` (a network is failing) and `failed`.
- Payments team: settlement files matched every day; "needs review" cleared the same day.
- Compliance: cases, overdue reports, watchlist age, and `Verify audit log` weekly.
- Monthly: install updates, run `npm audit`, review staff access.

## Figures to confirm

Published sources disagree, or the figure comes from general knowledge. Have Compliance confirm each against current CBN circulars; all are settings.

- Tier limits per transaction, per day and balance: Tier 1 ₦50,000 / ₦50,000 / ₦300,000; Tier 2 ₦200,000 / ₦200,000 / ₦500,000; Tier 3 ₦5m / ₦5m / none (`XMYLO_COMPLIANCE_POLICY`).
- Loan provisioning rates in the "CBN Loan Classification and Provisioning" report.
- Reporting thresholds and deadlines: suspicious transactions 24 hours; currency transactions ₦5m individuals, ₦10m companies, 7 days.
- ₦20,000 cap in the first 24 hours after activation, from the [CBN circular in force from 1 July 2026](https://www.cbn.gov.ng/Out/2026/CCD/IP%20Circular.pdf).

## Known gaps

- No single "new bank" script: the service logins and code values are created by the demo seed.
- Sessions are in memory, so internet banking runs as one instance; a restart signs customers out.
- Fineract 1.12.1 answers an invalid or expired token with error 500 instead of 401. Nothing is disclosed, and the staff console renews the session as it should; other API clients must do the same.
- One server is not 99.9% availability. That needs a replicated database and a second site.
- Traffic between containers and Fineract uses Fineract's self-signed certificate on a private network.
- `exceljs`, inside the vendored staff console, carries moderate advisories with no compatible fix. It only writes files in the staff member's own browser.
- Feature gaps against the RFP are listed in [RFP-COMPLIANCE.md](RFP-COMPLIANCE.md).
