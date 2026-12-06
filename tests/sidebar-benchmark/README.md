# Sidebar query benchmark

From the repository root, use a fresh database for each seed run.

1. Run `docker compose -f tests/sidebar-benchmark/compose.yaml up -d --wait`.
2. Apply the migrations with Flyway to `jdbc:postgresql://localhost:25457/messenger`, with username and password `messenger`. If applying the migrations manually on a fresh database, apply them in numeric order and run V11 outside a transaction.
3. Seed with `docker compose -f tests/sidebar-benchmark/compose.yaml exec -T postgres psql -U messenger -v ON_ERROR_STOP=1 < tests/sidebar-benchmark/sidebar-seed.sql`.
4. Run `SIDEBAR_BENCH_DB_URL=jdbc:postgresql://localhost:25457/messenger ./kotlin/gradlew -p kotlin :api:sidebarBenchmark --rerun-tasks`.
5. Run `docker compose -f tests/sidebar-benchmark/compose.yaml down -v` afterwards.

Find plans and timings in `kotlin/api/build/sidebar-evidence`. To inspect the captured query directly, run `EXPLAIN (ANALYZE, BUFFERS)` against the same seed. [Captured SQL](sidebar-page.sql)
