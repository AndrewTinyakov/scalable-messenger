# Retire retained message content

Do this once when upgrading a deployment created before scoped deletion. The script targets legacy projects whose PostgreSQL database still has the `messenger` login.

1. Identify the Compose project for the deployment you are upgrading, for example with `docker compose ls`. Confirm that it owns the PostgreSQL and Redis instances holding the old data.
2. Stop that project's API, gateways, command processors and outbox publishers. Leave PostgreSQL and Redis running.
3. Run `bash deploy/maintenance/retire-message-content.sh <compose-project>`. Complete outbox and replay retirement before exposing deletion or reporting application-store purge completion.
4. Start the application services on the new version. Keep older processes stopped so they cannot recreate retained message bodies.

Retirement covers the application outbox and Redis replay. RabbitMQ commands, backups, WAL, browser memory and network packets are outside its scope.

Check legacy tombstone counts before upgrading a large database and allow a separate maintenance window for the synchronous V7 cleanup. V9 schedules background purge for chats closed by the older soft-deletion implementation. Track pending job age, failures and progress until purge completes.

For everyone-scope prefix purges, `deletedRows` measures committed purge work since acceptance and can include overlapping later clears. Completion follows the purged sequence cutoff. For selected rows deleted for everyone, `deletedRows` reports the number removed by that operation.
