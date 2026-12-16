#!/bin/sh
# Shared by initdb.sh (fresh volume) and migrate.sh (existing one).
#
# Both make sure an app's two databases exist: the one you develop against,
# and the one the test suite truncates between assertions. The schema is not
# applied here. Drizzle's migrator does that (`bun run db:migrate`, or the
# API's `--migrate` on boot), because it records which migrations a database
# has had and applies only the rest, and a migration is not written to be run
# twice.

ensure_database() {
  # `CREATE DATABASE` has no IF NOT EXISTS, so ask first. Done against the
  # maintenance database, which always exists.
  exists=$(psql -tAc "SELECT 1 FROM pg_database WHERE datname = '$1'" -U "$POSTGRES_USER" -d postgres)
  if [ "$exists" != "1" ]; then
    echo "==> creating database $1"
    psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres -c "CREATE DATABASE \"$1\""
  fi
}

apply_app() {
  ensure_database "$1"
  ensure_database "${1}_test"
}
