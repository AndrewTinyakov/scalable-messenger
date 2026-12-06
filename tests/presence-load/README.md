# Presence load benchmark

Seeded contact lists give every run the same watch sets. The workload sends no messages. `node tests/presence-load/main.mjs --help` lists seed and run inputs and the scenarios. [Presence decision](../../docs/adr/0007-gateway-owned-presence.md)

Seed a fresh Compose project and keep the manifest outside the repository with mode 0600; it holds live credentials. Run `smoke` first, then `quick` and `gateway-kill`. Run fault scenarios only on disposable deployments, and confirm a Redis target is a primary with `redis-cli ROLE`.

Read the report even when the driver exits 0: capacity stages and late gateway-kill deliveries fail in the report without changing the exit code. Check generator event-loop delay and ephemeral ports before reading capacity.
