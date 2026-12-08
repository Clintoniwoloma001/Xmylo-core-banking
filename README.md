# Xmylo Core Banking

Xmylo is a multi-tenant Core Banking Software-as-a-Service platform designed to serve multiple banks and financial institutions through a secure, configurable and scalable banking infrastructure.

## Product Structure

### Xmylo Platform
The central SaaS control plane, owned and operated by Xmylo.

Responsibilities:
- Financial institution onboarding
- Tenant provisioning and lifecycle management
- Subscription plans and billing
- Feature entitlements and usage limits
- Platform administration
- Platform monitoring and audit

### Banking Platform
Each subscribed institution operates within its own isolated tenant environment.

Core capabilities:
- Customer management
- Account management
- Deposits, withdrawals and transfers
- Savings and loan management
- Double-entry general ledger
- Transaction processing
- Maker-checker approvals
- Reconciliation
- Regulatory and management reporting
- Branch and staff administration

## Technology Foundation

- Java 21
- Spring Boot
- React and TypeScript
- PostgreSQL
- Redis
- Keycloak / OpenID Connect
- Docker Compose
- Maven

## Architecture Principles

- Tenant isolation by design
- Secure identity and access management
- Double-entry accounting
- Immutable posted financial records
- Idempotent financial commands
- Controlled reversals
- Maker-checker approval controls
- Comprehensive audit trails
- API-first integration
- Progressive service separation

## Development Status

Initial repository and local development environment setup.

This repository is not yet a functioning banking system. Banking capabilities will be implemented and tested in controlled milestones.

## Local Development

Local infrastructure will be managed through Docker Compose.

See the documentation directory for architecture, security, database and financial-control decisions.
