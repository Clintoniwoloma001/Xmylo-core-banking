# Third-Party Licences and Attributions

This directory contains vendored source code from external projects used by Xmylo Core Banking.

## Mifos X Staff Web Application

- **Upstream repository**: https://github.com/openMF/web-app**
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

5. Rebuild the Docker staff application:
   ```bash
   docker build -f Dockerfile.staff -t xmylo/staff .
   ```

6. Update the docker-compose.yml if needed (e.g., change image tags or environment variables).