# Scoped deletion runtime checks

Use Node 24 and an explicitly chosen disposable deployment. Match the public endpoints and PostgreSQL target to the same Compose project. Keep the state and raw reports private and outside the repository. SQL access requires the expected Compose project and `postgres` service labels.

Run `node tests/scoped-deletion-load/main.mjs --help` for setup and run requirements.

Use fresh state for each complete run. The functional direct-chat checks require an unused pair. After an interruption, a history-only run can reuse the state with `--skip-functional`, which leaves the prior direct fixture alone and creates new history groups.

## Interpreting the measurements

SQL inserts seed controlled histories. They omit past send-request and outbox work, so seeding cannot establish public write throughput. Public sends during the run still go through the socket command path. App-level checks use HTTP and WebSocket responses. They cannot establish browser focus, gesture or rendering behavior.

Compare first-after-insert requests separately from warm samples. The driver performs no cache flush. The captured plans execute repository-equivalent SQL against the fixture, independent of the actual HTTP request.

Read purge acceptance, observed completion and job retirement separately. Completion includes polling and public checks. Size the timeout against the configured batch size and the deployment's effective scheduler throughput, leaving room for other work. Data absent from the queried tables can still exist in WAL, backups, broker commands or previously delivered packets.

Keep fixture sizes, repeat counts, member/session counts, resource limits and replica topology the same across runs. Compare realized send counts because backpressure can reduce the rate. Use the send-heavy benchmark for a separate baseline. [Go load driver](../load/ws/README.md)
