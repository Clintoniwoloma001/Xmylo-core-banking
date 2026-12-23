#!/usr/bin/env bash
# Xmylo Core Banking: start, stop and seed the local stack.
#
#   ./scripts/xmylo.sh up            start everything (builds images that don't exist yet)
#   ./scripts/xmylo.sh build [what]  rebuild staff, customer, compliance, hub or all (default all)
#   ./scripts/xmylo.sh security-check attack-style checks against the running local stack
#   ./scripts/xmylo.sh reports       repair Fineract's reports and add the Nigerian ones (seed does this too)
#   ./scripts/xmylo.sh backup [dir]  encrypted backup of every database
#   ./scripts/xmylo.sh backup-check  prove the newest backup can be restored (the live bank is only read)
#   ./scripts/xmylo.sh preflight     check the settings before going live
#   ./scripts/xmylo.sh seed          load demo products, staff, customers and their Keycloak logins (safe to re-run)
#   ./scripts/xmylo.sh logins        print the demo logins
#   ./scripts/xmylo.sh status        show containers and health
#   ./scripts/xmylo.sh logs [svc]    follow logs (db, fineract, keycloak, staff, customer, compliance, hub)
#   ./scripts/xmylo.sh down          stop the stack; data is kept
#
# This script never removes volumes. `docker compose down -v` deletes the bank database.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

ENV_FILE=.env.fineract
STAFF_SRC=third_party/mifos-web-app
STAFF_BUNDLE="$STAFF_SRC/dist/web-app/browser"

# The staff console is built on the host (about a minute) and copied into the image.
# Building it inside Docker also works (XMYLO_STAFF_BUNDLE=builder) but takes far longer.
export XMYLO_STAFF_BUNDLE="${XMYLO_STAFF_BUNDLE:-prebuilt}"

die() { echo "xmylo: $*" >&2; exit 1; }

# XMYLO_ENV=production in .env.fineract adds docker-compose.prod.yml (TLS, real mail, live providers) to every command.
compose() {
  local files=(-f docker-compose.yml)
  [[ "$(env_value XMYLO_ENV)" == production ]] && files+=(-f docker-compose.prod.yml)
  docker compose --env-file "$ENV_FILE" "${files[@]}" "$@"
}

# Reads one KEY=value from .env.fineract without sourcing the whole file.
env_value() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -1; }

random_secret() { openssl rand -hex 24 2>/dev/null || node -e 'console.log(require("crypto").randomBytes(24).toString("hex"))'; }

# Secrets the stack needs. Missing ones are generated once and appended to .env.fineract (never printed).
# Changing XMYLO_PIN_PEPPER later makes every customer's transfer PIN stop working.
ensure_secrets() {
  local key added=()
  for key in KEYCLOAK_DB_PASSWORD KEYCLOAK_ADMIN_PASSWORD XMYLO_IB_CLIENT_SECRET XMYLO_OPS_CLIENT_SECRET XMYLO_PIN_PEPPER \
             XMYLO_COMPLIANCE_CLIENT_SECRET XMYLO_COMPLIANCE_API_KEY XMYLO_COMPLIANCE_HOOK_KEY XMYLO_COMPLIANCE_DATA_KEY \
             XMYLO_HUB_CLIENT_SECRET XMYLO_HUB_API_KEY XMYLO_HUB_HOOK_KEY XMYLO_HUB_DATA_KEY; do
    if [[ -z "$(env_value "$key")" ]]; then
      printf '%s=%s\n' "$key" "$(random_secret)" >> "$ENV_FILE"
      added+=("$key")
    fi
  done
  if [[ -z "$(env_value FINERACT_ADMIN_USER)" ]]; then printf 'FINERACT_ADMIN_USER=xmylo\n' >> "$ENV_FILE"; added+=(FINERACT_ADMIN_USER); fi
  (( ${#added[@]} )) && echo "Added to $ENV_FILE: ${added[*]}"
  derive_bank_keys
  return 0
}

# A bank's own key, derived from a master key (same as tenantKey() in apps/compliance/server/index.mjs).
tenant_key() { printf 'xmylo-tenant:%s' "$2" | openssl dgst -sha256 -hmac "$1" -r | cut -d' ' -f1; }

# Internet banking (and the hub) talk to the compliance service, and internet banking to the hub, with
# the bank's own keys, never the master keys.
derive_bank_keys() {
  local tenant="${XMYLO_TENANT:-default}" name master want
  for pair in XMYLO_IB_COMPLIANCE_KEY:XMYLO_COMPLIANCE_API_KEY XMYLO_IB_HUB_KEY:XMYLO_HUB_API_KEY; do
    name="${pair%%:*}" master="${pair##*:}"
    want="$(tenant_key "$(env_value "$master")" "$tenant")"
    if [[ "$(env_value "$name")" != "$want" ]]; then
      sed -i.bak "/^$name=/d" "$ENV_FILE" && rm -f "$ENV_FILE.bak"
      printf '%s=%s\n' "$name" "$want" >> "$ENV_FILE"
    fi
  done
}

# Fineract's password login is off (Keycloak signs everyone in), so these fix-ups go straight to its database:
#  - a new database still has the built-in admin "mifos": rename it to FINERACT_ADMIN_USER;
#  - store FINERACT_ADMIN_PASSWORD as that admin's Fineract password too (bcrypt), for consistency;
#  - create "xmylo-ops", the Super user that ./scripts/xmylo.sh seed acts as. Keycloak's xmylo-ops client
#    signs tokens for it; it has no password of its own.
prepare_admin() {
  local admin password
  admin="$(env_value FINERACT_ADMIN_USER)"
  password="$(env_value FINERACT_ADMIN_PASSWORD)"
  [[ "$admin" =~ ^[A-Za-z0-9._-]{1,100}$ ]] || die "FINERACT_ADMIN_USER in $ENV_FILE must be letters, digits, dot, dash or underscore."
  compose exec -T db psql -U root -d postgres -v ON_ERROR_STOP=1 -q -c 'SET client_min_messages = warning; CREATE EXTENSION IF NOT EXISTS pgcrypto' >/dev/null
  local hash=""
  if [[ -n "$password" ]]; then
    hash="$(PW="$password" compose exec -T -e PW db sh -c 'psql -U root -d postgres -At -v pw="$PW"' <<'SQL'
SELECT crypt(:'pw', gen_salt('bf', 10));
SQL
)"
    [[ "$hash" == \$2* ]] || die "could not hash FINERACT_ADMIN_PASSWORD"
  fi
  compose exec -T db psql -U postgres -d fineract_default -v ON_ERROR_STOP=1 -q -v admin="$admin" -v hash="$hash" <<'SQL'
UPDATE m_appuser SET username = :'admin'
 WHERE username = 'mifos' AND NOT EXISTS (SELECT 1 FROM m_appuser WHERE username = :'admin');
UPDATE m_appuser SET password = '{bcrypt}' || :'hash', last_time_password_updated = CURRENT_DATE
 WHERE username = :'admin' AND :'hash' <> '';
INSERT INTO m_appuser (is_deleted, office_id, staff_id, username, firstname, lastname, password, email, firsttime_login_remaining,
                       nonexpired, nonlocked, nonexpired_credentials, enabled, last_time_password_updated, password_never_expires,
                       is_self_service_user, cannot_change_password)
SELECT false, 1, NULL, 'xmylo-ops', 'Xmylo', 'Operations scripts', '{bcrypt}!no-password-login', 'xmylo-ops@xmylo.test', false,
       true, true, true, true, CURRENT_DATE, true, false, true
 WHERE NOT EXISTS (SELECT 1 FROM m_appuser WHERE username = 'xmylo-ops');
INSERT INTO m_appuser_role (appuser_id, role_id)
SELECT u.id, r.id FROM m_appuser u, m_role r
 WHERE u.username = 'xmylo-ops' AND r.name = 'Super user'
   AND NOT EXISTS (SELECT 1 FROM m_appuser_role x WHERE x.appuser_id = u.id AND x.role_id = r.id);
SQL
}

# Fineract can still send email (for example new-user passwords). On a new database its email settings are
# placeholders; point them at the local test mailbox. Settings that were already changed are left alone.
point_mail_at_mailbox() {
  compose exec -T db psql -U postgres -d fineract_default -v ON_ERROR_STOP=1 -q <<'SQL'
UPDATE c_external_service_properties p SET value = v.value
FROM c_external_service s,
     (VALUES ('host', 'mailbox'), ('port', '1025'), ('useTLS', 'false'), ('username', 'xmylo'),
             ('password', 'local-only'), ('fromEmail', 'no-reply@xmylo.test'), ('fromName', 'Xmylo')) AS v(name, value)
WHERE s.id = p.external_service_id AND s.name = 'SMTP_Email_Account' AND p.name = v.name
  AND EXISTS (SELECT 1 FROM c_external_service_properties h
              WHERE h.external_service_id = s.id AND h.name = 'host' AND h.value IN ('localhost', 'smtp.gmail.com'));
SQL
}

seed() {
  [[ "$(env_value XMYLO_ENV)" == production ]] && die "seed loads demo customers with demo logins. It never runs in production; see docs/GO-LIVE.md for first set-up."
  ensure_secrets
  point_mail_at_mailbox
  prepare_admin
  FINERACT_ADMIN_USER="$(env_value FINERACT_ADMIN_USER)" \
  FINERACT_ADMIN_PASSWORD="$(env_value FINERACT_ADMIN_PASSWORD)" \
  XMYLO_OPS_CLIENT_SECRET="$(env_value XMYLO_OPS_CLIENT_SECRET)" \
  XMYLO_COMPLIANCE_CLIENT_SECRET="$(env_value XMYLO_COMPLIANCE_CLIENT_SECRET)" \
  XMYLO_COMPLIANCE_HOOK_KEY="$(env_value XMYLO_COMPLIANCE_HOOK_KEY)" \
  XMYLO_HUB_CLIENT_SECRET="$(env_value XMYLO_HUB_CLIENT_SECRET)" \
  KEYCLOAK_ADMIN_USER="$(env_value KEYCLOAK_ADMIN_USER)" \
  KEYCLOAK_ADMIN_PASSWORD="$(env_value KEYCLOAK_ADMIN_PASSWORD)" \
    node scripts/demo/seed.mjs
  reports
}

# Report fixes and the Nigerian regulatory reports (scripts/reports/reports.sql). Safe to run again.
reports() {
  compose exec -T db psql -U postgres -d fineract_default -q < scripts/reports/reports.sql
  echo "Reports are up to date."
}

# Encrypted backup of every database: core banking, sign-in, and the three services' own stores. XMYLO_BACKUP_KEY
# opens it, so keep a copy of that key away from this machine. Run it from cron; see docs/GO-LIVE.md.
backup() {
  local key dir stamp work db svc file out
  key="$(env_value XMYLO_BACKUP_KEY)"
  if [[ -z "$key" ]]; then
    key="$(random_secret)"; printf 'XMYLO_BACKUP_KEY=%s\n' "$key" >> "$ENV_FILE"
    echo "Added XMYLO_BACKUP_KEY to $ENV_FILE. Keep a copy somewhere else: without it backups cannot be opened."
  fi
  dir="${1:-$ROOT/docker-data/backups}"; mkdir -p "$dir"; chmod 700 "$dir"
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  work="$(mktemp -d)"; trap 'rm -rf "${work:?}"' RETURN
  for db in fineract_tenants fineract_default keycloak; do
    compose exec -T db pg_dump -U root -Fc "$db" > "$work/$db.dump"
  done
  compose exec -T db pg_dumpall -U root --roles-only > "$work/roles.sql"
  for svc in customer compliance hub; do
    # A consistent copy of each SQLite file, taken while the service keeps running.
    compose exec -T "$svc" node --no-warnings -e '
      const { DatabaseSync } = require("node:sqlite"), fs = require("node:fs");
      const out = [];
      for (const f of fs.readdirSync("/data").filter((n) => n.endsWith(".db"))) {
        const tmp = `/tmp/backup-${process.pid}-${f}`;
        const db = new DatabaseSync(`/data/${f}`); db.exec(`VACUUM INTO \x27${tmp}\x27`); db.close();
        out.push([f, fs.readFileSync(tmp).toString("base64")]); fs.rmSync(tmp);
      }
      process.stdout.write(JSON.stringify(out));' > "$work/$svc.json"
  done
  (cd "$work" && shasum -a 256 ./* > SHA256SUMS)
  out="$dir/xmylo-$stamp.tar.enc"
  tar -C "$work" -cf - . | BACKUP_KEY="$key" openssl enc -aes-256-cbc -pbkdf2 -iter 300000 -salt -pass env:BACKUP_KEY -out "$out"
  chmod 600 "$out"
  find "$dir" -name 'xmylo-*.tar.enc' -mtime "+${XMYLO_BACKUP_KEEP_DAYS:-35}" -delete
  echo "Backup saved: $out"
}

# Proves a backup can be restored: opens it, checks every file, loads the bank database into a scratch database
# beside the real one, compares it with the live bank, and drops the scratch copy. The live bank is only read.
backup_check() {
  local file="${1:-}" key work live copy scratch="xmylo_restore_check"
  [[ -n "$file" ]] || file="$(ls -t "$ROOT"/docker-data/backups/xmylo-*.tar.enc 2>/dev/null | head -1)"
  [[ -f "$file" ]] || die "no backup found (run: $0 backup)"
  key="$(env_value XMYLO_BACKUP_KEY)"
  work="$(mktemp -d)"; trap 'rm -rf "${work:?}"' RETURN
  BACKUP_KEY="$key" openssl enc -d -aes-256-cbc -pbkdf2 -iter 300000 -pass env:BACKUP_KEY -in "$file" | tar -C "$work" -xf -
  (cd "$work" && shasum -a 256 -c SHA256SUMS >/dev/null) || die "the backup is damaged"
  compose exec -T db psql -U root -d postgres -q -c "DROP DATABASE IF EXISTS $scratch" -c "CREATE DATABASE $scratch"
  compose exec -T db pg_restore -U root --no-owner --no-privileges -d "$scratch" < "$work/fineract_default.dump"
  local sql="SELECT (SELECT count(*) FROM m_client) || ' customers, ' || (SELECT count(*) FROM m_savings_account_transaction) || ' savings entries, ' || (SELECT count(*) FROM acc_gl_journal_entry) || ' journal entries'"
  copy="$(compose exec -T db psql -U root -d "$scratch" -At -c "$sql")"
  live="$(compose exec -T db psql -U root -d fineract_default -At -c "$sql")"
  compose exec -T db psql -U root -d postgres -q -c "DROP DATABASE $scratch"
  echo "Restored from $(basename "$file"): $copy"
  echo "Live bank now:   $live"
}

# Everything that must be true before real customers use it. Reads settings only; prints names, never values.
preflight() {
  local bad=0 k v
  no() { echo "  MISSING  $1"; bad=$((bad + 1)); }
  has() { [[ -n "$(env_value "$1")" ]] || no "$1: $2"; }
  echo "Production checks ($ENV_FILE)"
  [[ "$(env_value XMYLO_ENV)" == production ]] || no "XMYLO_ENV=production"
  for k in XMYLO_IB_DOMAIN XMYLO_STAFF_DOMAIN XMYLO_IDENTITY_DOMAIN; do has "$k" "public host name"; done
  for k in XMYLO_SMTP_USER XMYLO_SMTP_PASSWORD XMYLO_MAIL_FROM; do has "$k" "Brevo SMTP login (or your own mail server)"; done
  [ "$(env_value XMYLO_MAIL_DELIVERY)" != brevo ] || has BREVO_API_KEY "Brevo API key"
  has XMYLO_REPORT_EMAIL_DOMAINS "the only domains reports may be emailed to"
  for k in TERMII_API_KEY TERMII_SENDER_ID; do has "$k" "SMS codes"; done
  for k in XMYLO_BANK_NAME XMYLO_BANK_CODE XMYLO_OFFICE_EXTERNAL_ID XMYLO_BACKUP_KEY; do has "$k" "bank set-up"; done
  v="$(env_value FINERACT_MASTER_PASSWORD)"; [[ ${#v} -ge 16 && "$v" != fineract ]] || no "FINERACT_MASTER_PASSWORD: 16 characters or more, set before the first start"
  for k in FINERACT_DB_PASSWORD FINERACT_ADMIN_PASSWORD; do v="$(env_value "$k")"; [[ ${#v} -ge 14 && "$v" != replace_with* ]] || no "$k: 14 characters or more"; done
  [[ -n "$(env_value PREMBLY_API_KEY)$(env_value QOREID_SECRET)$(env_value DOJAH_SECRET_KEY)" ]] || no "BVN / NIN provider keys (Prembly, QoreID or Dojah)"
  [[ -n "$(env_value CREDITCHEK_SECRET_KEY)$(env_value DOJAH_SECRET_KEY)" ]] || no "credit bureau keys (CreditChek or Dojah)"
  v="$(env_value XMYLO_TRANSFER_RAILS)"; [[ -n "$v" && "$v" != *simulator* ]] || no "XMYLO_TRANSFER_RAILS: live networks, no simulator"
  v="$(env_value XMYLO_BILLS_PROVIDER)"; [[ -n "$v" && "$v" != *simulator* ]] || no "XMYLO_BILLS_PROVIDER: interswitch or flutterwave"
  grep -Eq '^[A-Z_]+=(sk_test|test_sk|FLWSECK_TEST)' "$ENV_FILE" && no "live keys: a provider key is still a sandbox key"
  [[ "$(stat -c %a "$ENV_FILE" 2>/dev/null || stat -f %Lp "$ENV_FILE")" == 600 ]] || no "$ENV_FILE should be readable by its owner only (chmod 600)"
  (( bad )) && die "$bad thing(s) to fix before going live."
  compose config -q && echo "  All set."
}

need_env() {
  [[ -f "$ENV_FILE" ]] || die "$ENV_FILE is missing. Copy .env.example to $ENV_FILE and set FINERACT_DB_PASSWORD."
  command -v docker >/dev/null || die "Docker is not installed or not on PATH."
}

build_staff_bundle() {
  command -v node >/dev/null || die "Node.js 20.19+ is needed to build the staff console."
  echo "Building the staff console bundle"
  (
    cd "$STAFF_SRC"
    [[ -d node_modules ]] || npm ci --ignore-scripts --no-audit --no-fund
    node version.js # writes src/environments/.env.ts (version shown in the footer); not kept in git
    npx ng build --configuration production
  )
}

build() {
  local what="${1:-all}"
  case "$what" in
    staff)
      [[ "$XMYLO_STAFF_BUNDLE" == prebuilt ]] && build_staff_bundle
      compose build staff ;;
    customer)
      compose build customer ;;
    compliance)
      compose build compliance ;;
    hub)
      compose build hub ;;
    all)
      build staff
      build customer
      build compliance
      build hub ;;
    *) die "build what? staff, customer, compliance, hub or all" ;;
  esac
}

wait_healthy() {
  local deadline=$((SECONDS + 420)) pending
  printf 'Waiting for the bank to start'
  while :; do
    pending=$(compose ps --format '{{.Service}} {{.Health}}' | awk '$2 != "healthy" {print $1}' | tr '\n' ' ')
    [[ -z "$pending" ]] && break
    (( SECONDS > deadline )) && { echo; die "still not healthy after 7 minutes: $pending (try: $0 logs fineract)"; }
    printf '.'
    sleep 5
  done
  echo ' ready.'
}

up() {
  if [[ "$XMYLO_STAFF_BUNDLE" == prebuilt && ! -d "$STAFF_BUNDLE" ]] &&
     ! docker image inspect xmylo/staff-web:local >/dev/null 2>&1; then
    build_staff_bundle
  fi
  ensure_secrets
  compose up -d
  wait_healthy
  cat <<EOF

  Internet banking (customers)  http://localhost:4200
  Staff console                 http://localhost:4201
  Security emails (mailbox)     http://localhost:4202
  Sign-in (Keycloak)            http://localhost:4203   admin console: http://localhost:4203/admin/
  Fineract API                  https://localhost:8443/fineract-provider/api/v1   (Keycloak token required)

  First run? Load the demo data:  $0 seed
  Demo logins:                    $0 logins
  Everyone sets up an authenticator app (Google or Microsoft Authenticator, FreeOTP) on first sign-in.
EOF
}

cmd="${1:-help}"
shift || true
case "$cmd" in
  up)      need_env; up ;;
  build)   need_env; build "$@" ;;
  seed)    need_env; seed ;;
  reports) need_env; reports ;;
  security-check) need_env; node scripts/security/attack-check.mjs ;;
  backup)  need_env; backup "$@" ;;
  backup-check) need_env; backup_check "$@" ;;
  preflight) need_env; preflight ;;
  logins)  FINERACT_ADMIN_USER="$( [[ -f "$ENV_FILE" ]] && env_value FINERACT_ADMIN_USER)" \
           FINERACT_ADMIN_PASSWORD="$( [[ -f "$ENV_FILE" ]] && env_value FINERACT_ADMIN_PASSWORD)" \
           node scripts/demo/logins.mjs ;;
  status)  need_env; compose ps ;;
  logs)    need_env; compose logs -f --tail 100 "$@" ;;
  down)    need_env; compose down ;;
  help|-h|--help) sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//' ;;
  *) die "unknown command '$cmd' (try: $0 help)" ;;
esac
