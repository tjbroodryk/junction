#!/bin/sh
# Creates the databases on a fresh volume: two per app, the one you develop
# against and the one the test suite truncates between assertions. The
# schema comes after, from `bun run db:migrate` (which `db:up` runs).
#
# Each app owns a directory under /migrations named for its database, so
# /migrations/junction is @junction/api's schema. Adding an app is a mount and
# nothing else; the loop below does not need to know how many there are.
set -e

. /usr/local/bin/apply-migrations.sh

for app_dir in /migrations/*; do
  [ -d "$app_dir" ] || continue
  apply_app "${app_dir##*/}" "$app_dir"
done
