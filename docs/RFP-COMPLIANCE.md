# RFP compliance: core banking, payment and loan lots

Infinity MFB RFP, Lots 1, 2 and 5, with the internet banking part of Lot 3. This describes the software in this repository today.

- **Full**: built and working here.
- **Config**: built; needs the bank's keys, settings or contract to work live.
- **Partial**: some of the requirement is met; the note says what is missing.
- **Not met**: not built.

The bid must not describe a Partial or Not met line as compliant.

## Lot 1: core banking

| ID | Status | Notes |
|---|---|---|
| CB-01 to CB-03 | Partial | API-first, modular services around Apache Fineract. "Home-grown" and ownership of the core need disclosing: the engine is open source (Apache 2.0) and the staff console is a modified MPL-2.0 product. |
| CB-04 | Partial | Containers, CI and automated tests. Separate UAT, staging and DR environments are not provided; no coverage figure is measured. |
| CB-05 | Not met | No load test has been run, so no throughput or batch-window figure can be stated. |
| CB-06 | Partial | Multi-branch yes. More banks or currencies need set-up and testing. |
| CB-07 | Config | BVN and NIN lookup first, biodata filled in, tiers, screening flags, consent and documents. |
| CB-08 | Partial | Savings, current, term deposit, tier limits, blocks and holds. No virtual accounts or separate wallet product. |
| CB-09 | Partial | Joint accounts, mandates and signatories. Nominations not checked. |
| CB-10 | Partial | Accounts, loans, KYC and payments per customer. No cards or complaints. |
| CB-11, CB-12, CB-13 | Full | Double entry, reversals with trace, chart of accounts, period close, maker-checker once switched on. |
| CB-14 | Partial | Provider settlement files matched by upload. No card files or automatic fetch. |
| CB-15 | Partial | Products and charges set up without code. No product versioning. |
| CB-16 | Partial | Withholding tax on interest. VAT, stamp duty and promotional pricing not built. |
| CB-17 | Not met | |
| CB-18 | Partial | Interest, term deposits, standing instructions, statements. Rollover rules to be tested per product. |
| CB-19 | Not met | |
| CB-20 | Partial | APIs and webhooks. No event bus on, no published developer sandbox. |
| CB-21 | Full | Idempotency, limits, velocity, holds, safe retry and reversal, each tested. |
| CB-22 | Partial | Fineract spreadsheet imports and CSV/Excel exports. No partner file feeds. |
| CB-23 | Partial | Trial balance, balance sheet, income statement, deposit structure, assets and liabilities, loan classification, STR and CTR drafts, and automatic end-of-day and end-of-month reports by email. Exact CBN return templates, liquidity and large-exposure reports are not built. |
| CB-24 | Partial | Reports and dashboards. No data platform feed. |
| CB-25 | Partial | Roles, single sign-on, authenticator codes, maker-checker. Privileged access management needs the bank's own tool. |
| CB-26 | Partial | TLS outside, encrypted service records and backups, tamper-evident audit logs, automated attack-style tests. Core database encryption relies on the server's disk. No static analysis tool or key vault yet. |
| CB-27, CB-28 | Not met | Migration needs the bank's data and is a project of its own. |
| CB-29 | Partial | Functional and security tests. Performance, UAT and independent penetration test outstanding. |
| CB-30, CB-32 | Not met | People and support commitments for the bid, not software. |
| CB-31 | Partial | Architecture, go-live and running notes. API and data model documents to complete. |

## Lot 2: payments

| ID | Status | Notes |
|---|---|---|
| PP-01 | Config | NIP out and in, name enquiry, status query, automatic reversal and timeout handling. Needs NIBSS certification. |
| PP-02 | Partial | Transfers inside the bank are real time. NEFT and RTGS not built. |
| PP-03 | Not met | No bulk, payroll or recurring interbank payments. |
| PP-04 | Partial | Automatic routing to the next network, fees and tier limits. Changed in settings, not on a screen. |
| PP-05 | Not met | No settlement balance monitoring. |
| PP-06 | Partial | Settlement matching with differences listed. No aged-item report. |
| PP-07 | Partial | Automatic reversals, customer-visible status, two-person decisions on unclear payments. No chargeback workflow. |
| PP-08 to PP-11 | Not met | Cards need a processor and scheme. |
| PP-12 | Not met | NQR |
| PP-13 | Config | Airtime, data, electricity and TV with automatic switching between providers. No taxes and levies. |
| PP-14 | Not met | Virtual accounts, payment links, invoices |
| PP-15 | Not met | NIBSS e-mandate |
| PP-16 | Not met | |
| PP-17 | Partial | Limits, velocity, new-device cap, face check for large payments. No behavioural signals. |
| PP-18 | Config | Sanctions and PEP screening from UN and OFAC lists, Prembly and Dojah, with cases and reports. |
| PP-19 | Partial | Case workflow, notes and audit trail. No file evidence on cases. |
| PP-20, PP-21 | Not met | No developer portal or open banking. |
| PP-22 | Partial | Volumes, success rates and exceptions by provider. No NIBSS report formats. |
| PP-23 | Partial | Failing networks are rested and passed over automatically. Alerting is by log line. |

## Channels used by these lots (internet banking)

| ID | Status | Notes |
|---|---|---|
| CH-01, CH-02 | Partial | Shared services; PIN, authenticator, fingerprint or face, face check. No separate mobile app, USSD or agent channel. |
| CH-03 | Config | BVN and NIN first, face check, tiers and upgrades. |
| CH-04 | Partial | Email alerts for transactions, security and loans; SMS codes. No push, language choice or template screen. |
| CH-05 | Partial | Customer limits and opt-out, bank limits by tier. |
| CH-06, CH-08 | Not met | |
| CH-07 | Partial | Audit logs. No usage analytics. |
| IB-01 | Full | Responsive and installable as an app. |
| IB-02 | Partial | Accounts, transfers, bills, loans. No cards or goal savings. |
| IB-03 | Partial | Several signatories and approvals. No bulk or payroll. |
| IB-04 | Full | Authenticator codes, session rules, OWASP protections, secure headers. |
| IB-05 | Partial | One brand per installation. |
| IB-06 | Not met | |

## Lot 5: loans

| ID | Status | Notes |
|---|---|---|
| LM-01, LM-02 | Partial | Individual, group, overdraft, grace, fees, penalties, collateral, guarantors. No buy-now-pay-later or rule versioning. |
| LM-03 | Partial | Branch and web only. |
| LM-04 | Partial | BVN and NIN checks, documents, collateral, guarantors. No e-signature. |
| LM-05 | Partial | Status and audit trail. No service timers or task assignment. |
| LM-06, LM-07, LM-09 | Not met | Mobile, USSD and field apps |
| LM-08 | Partial | Web application with instant decision. No document upload in the loan journey. |
| LM-10 | Not met | |
| LM-11 | Config | Scorecard, affordability, debt to income, CreditChek and Dojah reports. No reporting to bureaus. |
| LM-12 | Full | Approve, refer or decline with reasons; officer override recorded. |
| LM-13 | Not met | |
| LM-14 | Partial | Credit policy in settings; internal watchlists. |
| LM-15 | Not met | |
| LM-16 | Partial | Maker-checker. No authority matrix by amount and grade. |
| LM-17 | Not met | |
| LM-18 | Partial | To the customer's account, with fees and stages. Not directly to other banks. |
| LM-19 | Partial | Schedules, repayment from the account or at a branch. No e-mandate, card or payroll deduction. |
| LM-20, LM-21 | Partial | Allocation order, early repayment, top-up, reschedule, closure. No clearance letters. |
| LM-22 | Partial | Email reminders: three days before, on the day, day after. No SMS, WhatsApp or push. |
| LM-23 | Partial | Arrears and buckets. No early warning or debit retries. |
| LM-24 to LM-27 | Not met | Collections and recovery workflow. Write-off exists in the core. |
| LM-28 | Partial | CBN classification report and ledger posting. No IFRS 9 expected credit loss. |
| LM-29 | Partial | Daily portfolio at risk by area, branch and officer, raw loan list, arrears and ageing, in Excel, CSV and Word. No vintage or roll-rate analysis. |
| LM-30 | Not met | |
| LM-31 | Partial | Repayment preview, consent, opt-outs. No complaints log. |
| LM-32 | Partial | Connected to core, bureaus, KYC and email. No data platform. |

Statuses marked Full rest on this repository's code and automated tests, or on Apache Fineract's documented functions. The bank should confirm each in user acceptance.
