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
  database          Run 001..latest migrations, docs/contracts/verify.sql, and immutable trigger assertions
  build             Run production build (QCW_DEMO=0 npx next build)
  integration       Run full integration test suite (npm run test:integration)
  all               Run all five stages in sequence (default)
EOF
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
  local target_db="${DATABASE_URL:-${TEST_DATABASE_URL:-}}"
  if [ -z "$target_db" ]; then
    echo "ERROR: Set DATABASE_URL (or TEST_DATABASE_URL) to an empty disposable PostgreSQL database." >&2
    exit 1
  fi
  echo "==> [gate:database] Applying migrations 001..latest"
  DATABASE_URL="$target_db" npm run db:migrate

  echo "==> [gate:database] Running docs/contracts/verify.sql"
  psql "$target_db" -X -v ON_ERROR_STOP=1 -f docs/contracts/verify.sql

  echo "==> [gate:database] Asserting core immutable triggers are active"
  psql "$target_db" -X -v ON_ERROR_STOP=1 <<'SQL'
DO $$
DECLARE
  expected_triggers text[] := ARRAY[
    'immutable_audit',
    'immutable_logistics',
    'freeze_report',
    'freeze_template',
    'freeze_inspection_quote'
  ];
  trig text;
  found_count int;
  mig_count int;
BEGIN
  SELECT count(*) INTO mig_count FROM qc_migrations;
  IF mig_count < 38 THEN
    RAISE EXCEPTION 'Expected at least 38 applied migrations in qc_migrations, got %', mig_count;
  END IF;

  FOREACH trig IN ARRAY expected_triggers LOOP
    SELECT count(*) INTO found_count
    FROM pg_trigger
    WHERE tgname = trig
      AND NOT tgisinternal
      AND tgenabled <> 'D';
    IF found_count = 0 THEN
      RAISE EXCEPTION 'Required immutable trigger % is missing or disabled', trig;
    END IF;
  END LOOP;
END $$;
SQL
  echo "==> [gate:database] Migrations, verify.sql, and immutable triggers verified."
}

run_build() {
  echo "==> [gate:build] Running QCW_DEMO=0 npx next build"
  QCW_DEMO=0 npx next build
}

run_integration() {
  if [ -z "${TEST_DATABASE_URL:-}" ]; then
    echo "ERROR: Set TEST_DATABASE_URL to an isolated qcw_test database before running integration tests." >&2
    exit 1
  fi
  echo "==> [gate:integration] Using $(command -v python3) and $(command -v node)"
  npm run test:integration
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
