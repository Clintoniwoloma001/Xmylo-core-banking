# Xmylo SaaS Tenancy Architecture

## 1. Purpose

Xmylo is a multi-tenant banking SaaS platform. Multiple financial institutions subscribe to and operate on the platform while maintaining strict separation of their data, users, operations and financial records.

Xmylo owns and operates the platform. It does not become the owner of a subscribing institution's banking records.

## 2. Architectural Separation

The architecture is divided into two logical planes.

### Control Plane

The control plane manages the SaaS business and platform lifecycle.

It owns:
- Financial institution registration
- Tenant provisioning
- Subscription plans
- Billing and renewals
- Feature entitlements
- Usage limits
- Tenant activation and suspension
- Platform administrators
- Platform monitoring
- Platform audit records

### Banking Plane

The banking plane provides the services used by each subscribing institution.

It owns:
- Customers
- Accounts
- Savings
- Loans
- Transactions
- General ledger
- Branches
- Employees
- Approvals
- Reconciliation
- Compliance records
- Banking reports

## 3. Administrative Roles

### Xmylo Platform Superadmin

The platform owner has authority over:
- Tenant onboarding
- Subscription management
- Platform configuration
- Plan and pricing management
- Tenant lifecycle
- Platform-level monitoring
- Provisioning bank administrators

Platform Superadmin access does not automatically grant unrestricted access to customer balances, account details or confidential banking records.

Exceptional support access must use a controlled break-glass process with:
- Explicit authorization
- A stated business reason
- Limited duration
- Restricted permissions
- Complete audit logging

### Bank Superadmin

Each institution has its own Bank Superadmin.

The Bank Superadmin manages that institution's:
- Branches
- Staff
- Roles and permissions
- Banking configurations
- Operational settings
- Internal approvals

Bank Superadmins cannot administer other tenants.

### Other Banking Roles

Additional roles will include:
- Management
- Branch Manager
- Operations
- Account Officer
- Teller
- Loan Officer
- Risk and Compliance
- Internal Audit
- Customer Support

Permissions will be granular and configurable.

## 4. Tenant Isolation

Every tenant-owned record must be associated with a valid tenant identifier.

The application must:
- Resolve tenant membership from validated identity claims and server-side membership records.
- Never trust a tenant identifier supplied only by a browser header or request body.
- Enforce tenant scope in backend authorization.
- Enforce tenant scope at the database layer using PostgreSQL Row-Level Security.
- Use transaction-local tenant context to prevent connection-pool leakage.
- Ensure application database roles do not have BYPASSRLS privileges.
- Apply FORCE ROW LEVEL SECURITY where appropriate.

Tenant A must never read, modify or delete Tenant B's records.

Cross-tenant isolation must be covered by automated integration tests.

## 5. Database Strategy

The initial MVP will use a shared PostgreSQL cluster with separate service databases.

Planned databases:
- xmylo_platform
- xmylo_customer
- xmylo_account
- xmylo_ledger
- xmylo_transaction
- xmylo_approval
- xmylo_reporting

The platform database will remain logically separate from banking data.

The initial local environment may use a shared application database credential for simplicity. This is a development-only compromise.

Production must use restricted service-specific database identities, least-privilege grants and appropriate tenant isolation policies.

Higher-tier institutions may eventually receive dedicated databases or database clusters.

## 6. Subscription Continuity

Subscription delinquency must not cause uncontrolled disruption to banking operations.

The platform must support:
- Configurable grace periods
- Renewal reminders
- Controlled administrative restrictions
- Tenant suspension workflows
- Data retention
- Reinstatement

A subscription restriction must never corrupt financial records, interrupt an in-progress ledger posting or prevent customers from accessing funds through an uncontrolled mechanism.

## 7. Audit and Accountability

The platform must maintain separate audit trails for:
- Platform administration
- Tenant lifecycle changes
- Subscription and billing changes
- Bank administration
- User access
- Financial operations
- Exceptional support access

Audit records must capture actor, action, affected resource, timestamp and relevant contextual information.

## 8. Financial Integrity

The banking plane must implement:
- Double-entry accounting
- Balanced journal posting
- Immutable posted journals
- Idempotent financial commands
- Controlled reversals using compensating entries
- Maker-checker approvals
- Atomic transaction processing
- Reconciliation
- Trial balance reporting

The frontend must never directly create or modify arbitrary ledger journals.

## 9. Evolution

The initial MVP will prioritize secure tenant provisioning and a controlled banking transaction lifecycle.

Future infrastructure may include:
- Dedicated tenant database deployments
- Event streaming
- Advanced observability
- External payment integrations
- Mobile banking applications
- Regulatory reporting automation
- High availability and disaster recovery

Production deployment requires independent security, regulatory, operational and financial-control reviews.
