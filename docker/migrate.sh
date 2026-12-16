#!/bin/sh
# Makes sure an already-running container has every app's databases, before
# `bun run db:migrate` brings each up to schema with Drizzle's migrator.
#
# `initdb.sh` only runs when the volume is empty, so an app added after the
# last `db:reset` would otherwise have no database to migrate.
set -e

. /usr/local/bin/apply-migrations.sh

for app_dir in /migrations/*; do
  [ -d "$app_dir" ] || continue
  apply_app "${app_dir##*/}" "$app_dir"
done

echo "Databases exist."
