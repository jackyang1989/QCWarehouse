#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

# In local/sandbox runs (not CI), automatically prepend project-local .venv if present.
# CI always runs in a clean environment using locked requirement files.
if [ -z "${CI:-}" ] && [ -d "$ROOT_DIR/.venv/bin" ]; then
  export PATH="$ROOT_DIR/.venv/bin:$PATH"
fi

# Ensure Homebrew binaries (node, psql) are discoverable on macOS hosts when not already on PATH.
if [ -z "${CI:-}" ]; then
  for dir in /opt/homebrew/bin /opt/homebrew/opt/postgresql@16/bin /usr/local/bin; do
    if [ -d "$dir" ] && [[ ":$PATH:" != *":$dir:"* ]]; then
      export PATH="$dir:$PATH"
    fi
  done
fi

usage() {
  cat <<'EOF'
Usage: bash scripts/gate.sh [stage]

Stages:
  python-contracts  Run docs/contracts/check.py and tests/contract-check.test.py
  node-checks       Run npm run check (tsc --noEmit) and npm run check:i18n
  database          Require dedicated empty GATE_DATABASE_URL, run 001..latest migrations,
                    docs/contracts/verify.sql, and exact (table, trigger) immutability assertions
  build             Run production build (QCW_DEMO=0 npx next build)
  integration       Run full integration test suite against a disposable qcw_test-* database
  all               Run all five stages in sequence (default)

Environment variables:
  GATE_DATABASE_URL       Required for 'database' stage. Must point to a dedicated EMPTY database
                          (never reuses application DATABASE_URL or falls back to TEST_DATABASE_URL).
  GATE_TEST_ADMIN_URL     Optional PostgreSQL admin URL (e.g. .../postgres) used by 'integration'
                          to create and clean up a disposable qcw_test-gate-* database.
  GATE_TEST_DATABASE_URL  Fallback dedicated qcw_test* URL for 'integration' when admin DB creation
                          is unavailable (must not equal DATABASE_URL).
EOF
}

extract_db_name() {
  node -e '
    const raw = process.argv[1];
    const u = new URL(raw);
    if (u.protocol !== "postgres:" && u.protocol !== "postgresql:") process.exit(2);
    const name = decodeURIComponent(u.pathname.replace(/^\//, ""));
    if (!name) process.exit(3);
    process.stdout.write(name);
  ' "$1"
}

replace_db_name() {
  node -e '
    const u = new URL(process.argv[1]);
    u.pathname = "/" + encodeURIComponent(process.argv[2]);
    process.stdout.write(u.toString());
  ' "$1" "$2"
}

run_python_contracts() {
  echo "==> [gate:python-contracts] Using $(command -v python3) ($(python3 --version))"
  python3 docs/contracts/check.py
  python3 tests/contract-check.test.py
}

run_node_checks() {
  echo "==> [gate:node-checks] Using $(command -v node) ($(node -v))"
  npm run check
  npm run check:i18n
}

run_database() {
  # P1 safety: NEVER fall back to application DATABASE_URL or TEST_DATABASE_URL.
  local target_db="${GATE_DATABASE_URL:-}"
  if [ -z "$target_db" ]; then
    echo "ERROR: GATE_DATABASE_URL is required for the 'database' stage." >&2
    echo "Refusing to reuse DATABASE_URL or TEST_DATABASE_URL to protect existing databases." >&2
    exit 1
  fi

  local target_name
  target_name="$(extract_db_name "$target_db")" || {
    echo "ERROR: GATE_DATABASE_URL must be a valid postgres:// or postgresql:// URL." >&2
    exit 1
  }

  if [ -n "${DATABASE_URL:-}" ]; then
    local app_name
    app_name="$(extract_db_name "$DATABASE_URL" 2>/dev/null || true)"
    if [ -n "$app_name" ] && [ "$target_name" = "$app_name" ]; then
      echo "ERROR: GATE_DATABASE_URL database '$target_name' must not match application DATABASE_URL." >&2
      exit 1
    fi
  fi

  # Verify the target database is genuinely empty before applying any migration.
  local existing_tables
  existing_tables="$(psql "$target_db" -X -tA -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM pg_tables WHERE schemaname = 'public';")"
  if [ "$existing_tables" != "0" ]; then
    echo "ERROR: Target database '$target_name' is NOT empty ($existing_tables tables exist in schema 'public')." >&2
    echo "Provide a freshly created empty database in GATE_DATABASE_URL." >&2
    exit 1
  fi

  echo "==> [gate:database] Applying migrations 001..latest to empty database '$target_name'"
  DATABASE_URL="$target_db" npm run db:migrate

  echo "==> [gate:database] Running docs/contracts/verify.sql"
  psql "$target_db" -X -v ON_ERROR_STOP=1 -f docs/contracts/verify.sql

  echo "==> [gate:database] Asserting core immutable triggers on expected tables (origin/always enabled)"
  psql "$target_db" -X -v ON_ERROR_STOP=1 <<'SQL'
DO $$
DECLARE
  expected_pairs text[][] := ARRAY[
    ARRAY['public.audit_events',            'immutable_audit'],
    ARRAY['public.tracking_snapshots',      'immutable_logistics'],
    ARRAY['public.report_versions',         'freeze_report'],
    ARRAY['public.template_versions',       'freeze_template'],
    ARRAY['public.inspection_quotes',       'freeze_inspection_quote'],
    ARRAY['public.dispatch_quote_versions', 'freeze_dispatch_quote']
  ];
  pair text[];
  tbl_oid regclass;
  found_count int;
  mig_count int;
BEGIN
  SELECT count(*) INTO mig_count FROM qc_migrations;
  IF mig_count < 38 THEN
    RAISE EXCEPTION 'Expected at least 38 applied migrations in qc_migrations, got %', mig_count;
  END IF;

  FOREACH pair SLICE 1 IN ARRAY expected_pairs LOOP
    tbl_oid := to_regclass(pair[1]);
    IF tbl_oid IS NULL THEN
      RAISE EXCEPTION 'Expected table % does not exist', pair[1];
    END IF;

    -- PostgreSQL pg_trigger.tgenabled:
    --   'O' = fires in origin and local modes (normal sessions)
    --   'A' = fires always
    --   'R' = replica only (NOT active in normal sessions)
    --   'D' = disabled
    SELECT count(*) INTO found_count
    FROM pg_trigger
    WHERE tgrelid = tbl_oid
      AND tgname = pair[2]
      AND NOT tgisinternal
      AND tgenabled IN ('O', 'A');

    IF found_count <> 1 THEN
      RAISE EXCEPTION 'Required immutable trigger % on % is missing, duplicated, or not active in normal sessions (count=%)',
        pair[2], pair[1], found_count;
    END IF;
  END LOOP;
END $$;
SQL
  echo "==> [gate:database] Empty-DB migrations, verify.sql, and exact table/trigger immutability verified."
}

run_build() {
  echo "==> [gate:build] Running QCW_DEMO=0 npx next build"
  QCW_DEMO=0 npx next build
}

run_integration() {
  local admin_url="${GATE_TEST_ADMIN_URL:-}"
  local base_url="${GATE_TEST_DATABASE_URL:-${TEST_DATABASE_URL:-}}"
  local disposable_db=""
  local effective_test_url=""

  if [ -n "$admin_url" ]; then
    disposable_db="qcw_test-gate-$(date +%s)-$$"
    effective_test_url="$(replace_db_name "$admin_url" "$disposable_db")"
  elif [ -n "$base_url" ]; then
    # Derive an admin URL to create a fresh disposable qcw_test-gate-* database so we never
    # wipe public schema on a persistent developer database.
    local derived_admin
    derived_admin="$(replace_db_name "$base_url" "postgres")"
    if psql "$derived_admin" -X -tA -v ON_ERROR_STOP=1 -c "SELECT 1;" >/dev/null 2>&1; then
      admin_url="$derived_admin"
      disposable_db="qcw_test-gate-$(date +%s)-$$"
      effective_test_url="$(replace_db_name "$base_url" "$disposable_db")"
    else
      echo "WARN: Cannot connect to 'postgres' admin DB to create a disposable DB; validating GATE_TEST_DATABASE_URL directly." >&2
      effective_test_url="$base_url"
    fi
  else
    echo "ERROR: Set GATE_TEST_ADMIN_URL or GATE_TEST_DATABASE_URL (or TEST_DATABASE_URL) for 'integration'." >&2
    exit 1
  fi

  local test_db_name
  test_db_name="$(extract_db_name "$effective_test_url")" || {
    echo "ERROR: Effective integration test DB URL is invalid." >&2
    exit 1
  }

  if [[ ! "$test_db_name" =~ ^qcw_test(-[a-z0-9-]+)?$ ]]; then
    echo "ERROR: Integration test database name '$test_db_name' must match ^qcw_test(-[a-z0-9-]+)?$." >&2
    exit 1
  fi

  if [ -n "${DATABASE_URL:-}" ]; then
    local app_name
    app_name="$(extract_db_name "$DATABASE_URL" 2>/dev/null || true)"
    if [ -n "$app_name" ] && [ "$test_db_name" = "$app_name" ]; then
      echo "ERROR: Integration test database '$test_db_name' must not match application DATABASE_URL." >&2
      exit 1
    fi
  fi

  if [ -n "$disposable_db" ]; then
    GATE_CLEANUP_ADMIN_URL="$admin_url"
    GATE_CLEANUP_DISPOSABLE_DB="$disposable_db"
    cleanup_disposable_db() {
      if [ -n "${GATE_CLEANUP_ADMIN_URL:-}" ] && [ -n "${GATE_CLEANUP_DISPOSABLE_DB:-}" ]; then
        psql "$GATE_CLEANUP_ADMIN_URL" -X -v ON_ERROR_STOP=0 -c "DROP DATABASE IF EXISTS \"$GATE_CLEANUP_DISPOSABLE_DB\" WITH (FORCE);" >/dev/null 2>&1 || true
      fi
    }
    trap cleanup_disposable_db EXIT
    echo "==> [gate:integration] Creating disposable test database '$disposable_db'"
    psql "$admin_url" -X -v ON_ERROR_STOP=1 -c "CREATE DATABASE \"$disposable_db\";" >/dev/null
  fi

  echo "==> [gate:integration] Running npm run test:integration on '$test_db_name' ($(command -v python3), $(command -v node))"
  TEST_DATABASE_URL="$effective_test_url" npm run test:integration
}

STAGE="${1:-all}"
case "$STAGE" in
  python-contracts) run_python_contracts ;;
  node-checks)      run_node_checks ;;
  database)         run_database ;;
  build)            run_build ;;
  integration)      run_integration ;;
  all)
    run_python_contracts
    run_node_checks
    run_database
    run_build
    run_integration
    ;;
  -h|--help|help)
    usage
    ;;
  *)
    echo "Unknown gate stage: $STAGE" >&2
    usage >&2
    exit 2
    ;;
esac
