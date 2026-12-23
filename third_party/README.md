# Third-Party Licences and Attributions

This directory contains vendored source code from external projects used by Xmylo Core Banking.

## Mifos X Staff Web Application (Xmylo staff console)

- **Upstream repository**: https://github.com/openMF/web-app
- **Integrated commit**: e9d7a7ee76d6eef85502cb80d7d22a282fbfb940 (dev branch)
- **Version**: 1.0.0 (as per package.json)
- **License**: MPL-2.0 (Mozilla Public License Version 2.0)
- **Integrated**: 2025-12-09
- **Update procedure**: To update the vendored source, run:
  ```bash
  # From the Xmylo repository root
  rsync -a /path/to/new/mifos-web-app/ third_party/mifos-web-app/
  # Or git subtree add/pull if using git subtree
  # Update third_party/README.md with new commit SHA and date
  ```

### Xmylo changes to the vendored source

The copy in `third_party/mifos-web-app` is modified. Under MPL-2.0 the modified files stay MPL-2.0 and their licence headers are kept.

- **Branding.** Visible text says Xmylo: `APP_NAME` and related strings in all 14 translation files (values only, keys unchanged), page title, manifest, robots, login page, indigo default theme, Xmylo logo, favicon and loading animation. Mifos images were removed. Documentation and Help links are hidden. About and System Information are trimmed; the licence credit stays on System Information.
- **No external requests.** Roboto, Roboto Mono, Material Icons and Material Symbols come from npm packages (`@fontsource/*`, `material-icons`, `material-symbols`) instead of Google Fonts. The cover image was recompressed (2.9 MB to 164 KB).
- **Fineract 1.12 compatibility.** `products.service.ts` falls back to `/loanproducts` when `/loanproducts/basic-details` is missing, and `organization.service.ts` treats a missing `/loan-originators` as an empty list, so loan creation works. The savings-product policy screens are behind a `savingsPolicyEnabled` flag (`SAVINGS_POLICY_ENABLED`, default `false`) because those endpoints don't exist in this release.
- **Staff only.** `authentication.service.ts` refuses logins whose only role is Self Service User (`isCustomerLogin` in `credentials.model.ts`, message `errors.auth.notStaff`).
- **Keycloak sign-in without Fineract's OIDC plugin.** The console runs in OIDC mode (`FINERACT_PLUGIN_OIDC_ENABLED=true`) against plain Keycloak, with `oidcApiUrl` left empty. Each change is marked `Xmylo:` in the code.
  - `authentication.service.ts`: after the code exchange, reads `/userdetails` and each role's `/roles/{id}/permissions` from Fineract with the access token, because Fineract puts token scopes, not permissions, in `/userdetails`. Customer logins are refused as before. Password changes from Profile open Keycloak's own page (`changePasswordWithProvider`, used by `profile.component.ts`).
  - `authentication.interceptor.ts`: sends `Authorization: Bearer` in OIDC mode.
  - `oauth.config.ts`, `environment.ts`, `environment.prod.ts`, `assets/env.template.js`, `assets/env.js`: scope and `prompt` come from `FINERACT_PLUGIN_OIDC_SCOPE` / `FINERACT_PLUGIN_OIDC_PROMPT`; HTTPS is required only for remote issuers in production builds.
  - `app.module.ts`, `users-routing.module.ts`, `withdrawal.component.ts`, and the add, edit and view role components: upstream switches to its Zitadel/plugin code whenever OIDC is on. Here that happens only when `oidcApiUrl` is set; otherwise the console keeps its normal interceptor (which adds Fineract headers only to Fineract calls, so Keycloak's discovery request isn't blocked by CORS) and its normal user and role screens.
- **Xmylo screens.** New folder `src/app/xmylo/` (compliance and audit, payments and settlement, credit check, BVN / NIN step, scheduled reports), all talking to the integration hub at `/xmylo-hub/staff/`. Hooked in by `app-routing.module.ts`, `toolbar.component.html`, `loans-routing.module.ts`, `loans-view.component.html` and `create-client.component.*` (BVN or NIN first, then the form is filled in).
- **Clients list.** `clients.component.ts` and `core/utils/listing-page.ts`: a customer with two identity documents comes back twice from Fineract's search, which made the whole list say "Failed to load". Each customer now shows once.
- **Dashboard figures.** `src/app/analytics/`: the original showed random numbers whenever a report was missing, failed or was zero, and made up the branch map. `analytics-data-source.service.ts` is rewritten to read the three "Xmylo Dashboard" reports in `scripts/reports/reports.sql`; a failure says so. Amounts are in naira. The rural clients count, the map and the product filter (which changed nothing) are gone.
- **No savings plugin.** Several upstream screens call `/v2/prospects`, `/v2/onboarding` and `/v2/credit-applications`, which only a separate Mifos plugin answers. With `MIFOS_ENABLE_ENROLLMENT_PIPELINE` off (the default, and right for this bank), Operations and Origination read core banking through `src/app/xmylo/core-queues.service.ts` and `loan-pipeline.component.*`, and links to screens that need the plugin are hidden: Commercial panel, Credit Applications, Pending Prospects, Mass Rejection, Base Teller, foreign currency, exchange rates, and the enrolment, acquisition and origination tabs.
- **Approval queues.** `tasks/tasks.service.ts`: the original filtered loans and savings with `sqlSearch`, which Fineract ignores, so active accounts were listed as waiting. Loans are now asked for by status; savings have no such filter, so the 1,000 newest are read and the pending ones kept.
- **Session renewal.** `zitadel/token.interceptor.ts`: Fineract answers an expired token with a 500, so the session was never renewed. It is now treated as expired when the token was already past its time when sent.
- **Report downloads.** `table-and-sms.component.ts` saves CSV through a Blob, so large reports download.
- **Patched packages.** `package-lock.json` was moved to fixed versions with `npm audit fix` (DOMPurify, parse5, semver, postcss-selector-parser).
- **Small UI fixes.** Home shows the username without the tenant and a sized logo; toolbar icon contrast.
- **Runtime config.** `src/assets/env.template.js` is filled in at container start by `docker/nginx/40-staff-env.sh`. The `MIFOS_*` variable names are upstream's and were kept.
- Unit specs were updated to match (system info label, indigo theme, savings flag, new `credentials.model.spec.ts`).

**Updating from upstream overwrites these changes.** Pull upstream into a branch, then re-apply the list above (`git diff` against the integrated commit shows each change) before merging.

### MPL-2.0 Licence Summary

The Mozilla Public License Version 2.0 (MPL-2.0) is a weak copyleft licence that allows you to:
- Use, reproduce, distribute, and create derivative works of the software
- Modify the software and license your modifications under the same MPL-2.0
- Combine the software with other software under different licences, as long as the MPL-2.0 covered files remain available under MPL-2.0

For the full licence text, see third_party/mifos-web-app/LICENSE.

## Apache Fineract

- **Upstream repository**: https://github.com/apache/fineract
- **Deployed version**: 1.12.1 (apache/fineract:1.12.1 Docker image)
- **License**: Apache License 2.0
- **Configuration**: See docker-compose.yml and Fineract documentation

## Node.js Dependencies

The Mifos X Web App requires Node.js >= 20.19.0 and npm >= 10.0.0 (as specified in package.json engines field). These are build-time dependencies and are not vendored in the repository. Use the provided package-lock.json to ensure reproducible builds.

## How to Update Vendored Source

1. Clone or fetch from the upstream repository:
   ```bash
   git clone https://github.com/openMF/web-app.git /tmp/new-web-app
   cd /tmp/new-web-app
   git checkout <desired-commit-or-branch>
   ```

2. Update the vendored source:
   ```bash
   rsync -a /tmp/new-web-app/ third_party/mifos-web-app/ \
     --exclude='node_modules' \
     --exclude='dist' \
     --exclude='*.local' \
     --exclude='.git' \
     --exclude='e2e' \
     --exclude='playwright' \
     --exclude='.husky' \
     --exclude='.gitignore' \
     --exclude='package-lock.json'
   ```

3. Update the commit SHA in documentation:
   ```bash
   cd third_party/mifos-web-app
   git rev-parse HEAD
   ```

4. Commit the changes to the Xmylo repository:
   ```bash
   git add third_party/
   git commit -m "docs: update vendored Mifos web application to <SHA>"
   ```

5. Re-apply the Xmylo changes listed above, then rebuild and restart the staff console:
   ```bash
   ./scripts/xmylo.sh build staff
   ./scripts/xmylo.sh up
   ```

6. Update the docker-compose.yml if needed (e.g., change image tags or environment variables).