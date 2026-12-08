#!/usr/bin/env bash
# Run all Postgres migrations and views, then set the login role passwords.
#
# Connection — one of:
#   MIGRATION_DATABASE_URL — full connection string (local Docker Compose).
#   PGHOST/PGUSER/PGPASSWORD/PGDATABASE/PGSSLMODE — native libpq vars (ECS via entrypoint).
#
# Optional env vars:
#   APP_DB_PASSWORD    — password for the app role (default: 'app').
#   WORKER_DB_PASSWORD — password for the worker role (default: 'worker').
#   AUTH_DB_PASSWORD   — password for the auth_service role (default: 'auth_service').
#   ADMIN_READER_DB_PASSWORD — password for the admin_reader role (default: 'admin_reader').
#   ADMIN_ANALYTICS_DB_PASSWORD — password for the admin_analytics role (default: 'admin_analytics').
#   PRODUCT_EVENTS_WRITER_DB_PASSWORD    — provision the product_events_writer login when set.
#   PRODUCT_EVENTS_RETENTION_DB_PASSWORD — provision the product_events_retention login when set.
#   PRODUCT_EVENTS_COVERAGE_DB_PASSWORD — provision the product_events_coverage login when set.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

# run_psql: call psql with the connection string if set, otherwise rely on PG* env vars.
run_psql() {
  if [[ -n "${MIGRATION_DATABASE_URL:-}" ]]; then
    psql "$MIGRATION_DATABASE_URL" "$@"
  else
    psql "$@"
  fi
}

if [[ -z "${MIGRATION_DATABASE_URL:-}" && -z "${PGHOST:-}" ]]; then
  echo "ERROR: Set MIGRATION_DATABASE_URL or PGHOST/PGUSER/PGPASSWORD/PGDATABASE" >&2
  exit 1
fi

# In production (PGHOST mode), passwords must come from Secrets Manager.
# Locally (MIGRATION_DATABASE_URL mode), default to simple passwords for Docker Compose.
if [[ -n "${PGHOST:-}" && -z "${APP_DB_PASSWORD:-}" ]]; then
  echo "ERROR: APP_DB_PASSWORD is required in production (PGHOST mode)" >&2
  exit 1
fi
if [[ -n "${PGHOST:-}" && -z "${WORKER_DB_PASSWORD:-}" ]]; then
  echo "ERROR: WORKER_DB_PASSWORD is required in production (PGHOST mode)" >&2
  exit 1
fi
if [[ -n "${PGHOST:-}" && -z "${AUTH_DB_PASSWORD:-}" ]]; then
  echo "ERROR: AUTH_DB_PASSWORD is required in production (PGHOST mode)" >&2
  exit 1
fi
if [[ -n "${PGHOST:-}" && -z "${ADMIN_READER_DB_PASSWORD:-}" ]]; then
  echo "ERROR: ADMIN_READER_DB_PASSWORD is required in production (PGHOST mode)" >&2
  exit 1
fi
if [[ -n "${PGHOST:-}" && -z "${ADMIN_ANALYTICS_DB_PASSWORD:-}" ]]; then
  echo "ERROR: ADMIN_ANALYTICS_DB_PASSWORD is required in production (PGHOST mode)" >&2
  exit 1
fi
APP_DB_PASSWORD="${APP_DB_PASSWORD:-app}"
WORKER_DB_PASSWORD="${WORKER_DB_PASSWORD:-worker}"
AUTH_DB_PASSWORD="${AUTH_DB_PASSWORD:-auth_service}"
ADMIN_READER_DB_PASSWORD="${ADMIN_READER_DB_PASSWORD:-admin_reader}"
ADMIN_ANALYTICS_DB_PASSWORD="${ADMIN_ANALYTICS_DB_PASSWORD:-admin_analytics}"

TRACKING_EXISTS=$(run_psql -tAc \
  "SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'schema_migrations'")

run_psql -q <<SQL
CREATE TABLE IF NOT EXISTS schema_migrations (
  filename TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
SQL

if [ "$TRACKING_EXISTS" != "1" ]; then
  HAS_TABLES=$(run_psql -tAc \
    "SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'workspaces'")
  if [ "$HAS_TABLES" = "1" ]; then
    echo "Bootstrap: existing database detected, seeding schema_migrations..."
    for f in "$ROOT_DIR"/db/migrations/*.sql; do
      BASENAME=$(basename "$f")
      # The workspaces table does not establish that these migrations ran.
      case "$BASENAME" in
        0094_product_events.sql)
          HAS_PRODUCT_EVENTS=$(run_psql -tAc "SELECT to_regclass('analytics.product_events') IS NOT NULL")
          if [[ "$HAS_PRODUCT_EVENTS" != "t" ]]; then continue; fi
          ;;
        0095_product_event_coverage_control.sql)
          HAS_COVERAGE_CONTROL=$(run_psql -tAc "
            SELECT to_regprocedure('analytics.control_product_event_coverage(text,timestamptz,timestamptz)') IS NOT NULL
          ")
          if [[ "$HAS_COVERAGE_CONTROL" != "t" ]]; then continue; fi
          ;;
        0097_activate_workspace_filtered_mode.sql) continue ;;
        0096_workspace_filtered_mode.sql)
          HAS_FILTERED_MODE_COLUMN=$(run_psql -tAc "
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public'
              AND table_name = 'workspace_settings'
              AND column_name = 'filtered_mode_enabled'
          ")
          if [ "$HAS_FILTERED_MODE_COLUMN" != "1" ]; then continue; fi
          ;;
        0098_timestamped_user_activity.sql)
          HAS_ACTIVITY_COVERAGE=$(run_psql -tAc "SELECT to_regclass('analytics.user_activity_coverage') IS NOT NULL")
          if [[ "$HAS_ACTIVITY_COVERAGE" != "t" ]]; then continue; fi
          ;;
      esac
      echo "INSERT INTO schema_migrations (filename) VALUES (:'fname') ON CONFLICT DO NOTHING" \
        | run_psql -v "fname=$BASENAME"
      echo "  Recorded $BASENAME as already applied"
    done
  fi
fi

echo "Running migrations..."
for f in "$ROOT_DIR"/db/migrations/*.sql; do
  BASENAME=$(basename "$f")
  ALREADY=$(echo "SELECT 1 FROM schema_migrations WHERE filename = :'fname'" \
    | run_psql -v "fname=$BASENAME" -tA)
  if [ "$ALREADY" = "1" ]; then
    echo "  Skipping $BASENAME (already applied)"
    continue
  fi
  echo "  Applying $BASENAME"
  # Apply the migration and record it in the same transaction so a failed file
  # never leaves schema changes without the tracking row.
  run_psql -v ON_ERROR_STOP=1 -v "fname=$BASENAME" <<SQL
BEGIN;
\i $f
INSERT INTO schema_migrations (filename) VALUES (:'fname');
COMMIT;
SQL
done

echo "Applying views..."
for f in "$ROOT_DIR"/db/views/*.sql; do
  echo "  Applying $(basename "$f")"
  run_psql -v ON_ERROR_STOP=1 -f "$f"
done

echo "Setting app role password..."
# Role and GRANTs are created by migration 0003_app_role_grants.sql.
# Password passed via psql variable (:'app_pass') to avoid SQL injection from special characters.
run_psql -v "app_pass=$APP_DB_PASSWORD" <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app') THEN
    RAISE EXCEPTION 'Role app does not exist. Run migrations first.';
  END IF;
END
$$;

ALTER ROLE app WITH PASSWORD :'app_pass';
SQL

echo "Setting worker role password..."
# Role created by migration 0009_worker_role.sql.
run_psql -v "worker_pass=$WORKER_DB_PASSWORD" <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'worker') THEN
    RAISE EXCEPTION 'Role worker does not exist. Run migrations first.';
  END IF;
END
$$;

ALTER ROLE worker WITH PASSWORD :'worker_pass';
SQL

echo "Setting auth_service role password..."
run_psql -v "auth_pass=$AUTH_DB_PASSWORD" <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'auth_service') THEN
    RAISE EXCEPTION 'Role auth_service does not exist. Run migrations first.';
  END IF;
END
$$;

ALTER ROLE auth_service WITH PASSWORD :'auth_pass';
SQL

echo "Setting admin_reader role password..."
# Role created by migration 0089_admin_reader_role.sql.
run_psql -v "admin_reader_pass=$ADMIN_READER_DB_PASSWORD" <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'admin_reader') THEN
    RAISE EXCEPTION 'Role admin_reader does not exist. Run migrations first.';
  END IF;
END
$$;

ALTER ROLE admin_reader WITH PASSWORD :'admin_reader_pass';
SQL

echo "Setting admin_analytics role password..."
# Role created by migration 0091_admin_analytics_role.sql.
run_psql -v "admin_analytics_pass=$ADMIN_ANALYTICS_DB_PASSWORD" <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'admin_analytics') THEN
    RAISE EXCEPTION 'Role admin_analytics does not exist. Run migrations first.';
  END IF;
END
$$;

ALTER ROLE admin_analytics WITH PASSWORD :'admin_analytics_pass';
SQL

ENABLE_PRODUCT_EVENTS_WRITER=false
ENABLE_PRODUCT_EVENTS_RETENTION=false
ENABLE_PRODUCT_EVENTS_COVERAGE=false
if [[ -n "${PRODUCT_EVENTS_WRITER_DB_PASSWORD:-}" ]]; then
  ENABLE_PRODUCT_EVENTS_WRITER=true
fi
if [[ -n "${PRODUCT_EVENTS_RETENTION_DB_PASSWORD:-}" ]]; then
  ENABLE_PRODUCT_EVENTS_RETENTION=true
fi
if [[ -n "${PRODUCT_EVENTS_COVERAGE_DB_PASSWORD:-}" ]]; then
  ENABLE_PRODUCT_EVENTS_COVERAGE=true
fi
if [[ "$ENABLE_PRODUCT_EVENTS_WRITER" = true || "$ENABLE_PRODUCT_EVENTS_RETENTION" = true || "$ENABLE_PRODUCT_EVENTS_COVERAGE" = true ]]; then
  echo "Provisioning product event logins..."
  run_psql --single-transaction -v ON_ERROR_STOP=1 -f - \
    -v "enable_writer=$ENABLE_PRODUCT_EVENTS_WRITER" \
    -v "enable_retention=$ENABLE_PRODUCT_EVENTS_RETENTION" \
    -v "writer_pass=${PRODUCT_EVENTS_WRITER_DB_PASSWORD:-}" \
    -v "retention_pass=${PRODUCT_EVENTS_RETENTION_DB_PASSWORD:-}" \
    -v "enable_coverage=$ENABLE_PRODUCT_EVENTS_COVERAGE" \
    -v "coverage_pass=${PRODUCT_EVENTS_COVERAGE_DB_PASSWORD:-}" <<'SQL'
SELECT analytics.assert_product_event_role_access();
\if :enable_writer
ALTER ROLE product_events_writer WITH LOGIN PASSWORD :'writer_pass';
\endif
\if :enable_retention
ALTER ROLE product_events_retention WITH LOGIN PASSWORD :'retention_pass';
\endif
\if :enable_coverage
ALTER ROLE product_events_coverage WITH LOGIN PASSWORD :'coverage_pass';
\endif
SQL
fi

echo "Migrations complete."
