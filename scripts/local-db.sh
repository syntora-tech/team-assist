#!/bin/bash
# Запускає локально встановлений Postgres 16 (без Docker) і створює роль та БД.
# Ідемпотентний. Локально використовуй docker compose.
set -u

service postgresql start >/dev/null 2>&1 || true

for _ in $(seq 1 20); do
  pg_isready -q -h localhost && break
  sleep 0.5
done

as_pg() {
  if command -v sudo >/dev/null 2>&1; then sudo -u postgres "$@"; else su postgres -c "$*"; fi
}

as_pg psql -tAc "SELECT 1 FROM pg_roles WHERE rolname='teamassist'" | grep -q 1 \
  || as_pg psql -c "CREATE ROLE teamassist LOGIN SUPERUSER PASSWORD 'teamassist'"
as_pg psql -tAc "SELECT 1 FROM pg_database WHERE datname='team_assist'" | grep -q 1 \
  || as_pg psql -c "CREATE DATABASE team_assist OWNER teamassist"

echo "Postgres готовий: postgresql://teamassist:teamassist@localhost:5432/team_assist"
exit 0
