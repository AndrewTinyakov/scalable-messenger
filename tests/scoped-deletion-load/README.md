# Scoped deletion runtime checks

Use Node 24 and a disposable deployment whose public endpoints and PostgreSQL belong to the same Compose project. Keep state and raw reports outside the repository. `node tests/scoped-deletion-load/main.mjs --help` lists setup and run options.

Use fresh state for each complete run, since the direct-chat checks need an unused pair. After an interruption, `--skip-functional` reuses the state and creates new history groups.

Histories are seeded with SQL, so seeding says nothing about write throughput. Read purge acceptance, observed completion and job retirement separately, and size the timeout against the purge batch size. Keep fixture sizes, member counts and topology equal across compared runs.
