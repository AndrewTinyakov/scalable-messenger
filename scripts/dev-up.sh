#!/usr/bin/env sh
set -eu

cd "$(dirname "$0")/.."
umask 077
node scripts/prepare-dev-env.mjs
grpc_gid="$(id -g)"
go -C ws run ./cmd/grpc-certs -out ../.local/grpc -service-key-group "$grpc_gid"
case "${MESSENGER_DB_REPLICAS:-0}" in
  0) ;;
  2)
    export COMPOSE_PROFILES="${COMPOSE_PROFILES:+$COMPOSE_PROFILES,}replicas"
    export MESSENGER_API_1_REPLICA_URL=jdbc:postgresql://postgres-replica-1:5432/messenger
    export MESSENGER_API_2_REPLICA_URL=jdbc:postgresql://postgres-replica-2:5432/messenger
    ;;
  *)
    echo "MESSENGER_DB_REPLICAS must be 0 or 2" >&2
    exit 64
    ;;
esac
if [ "${1:-}" = '--prepare-only' ]; then exit 0; fi
exec docker compose up --build -d "$@"
