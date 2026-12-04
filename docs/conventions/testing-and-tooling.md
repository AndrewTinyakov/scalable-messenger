# Testing and tooling conventions

## Tests

- Unit and integration tests live in their own project. Cross-system end-to-end and load tests live under `tests/`.
- Test through existing interfaces, and use real PostgreSQL, RabbitMQ and Redis for transaction, broker and recovery guarantees. Broker tests go through the consumer and assert ACK and rejection outcomes.
- Tests reach the database through the same typed jOOQ as production code, using the base class's `db: DSLContext`. Inject failures with typed DDL, such as a temporary CHECK constraint, rather than SQL strings or triggers.
- Behaviour that crosses a wire or persistence boundary gets a regression test, ideally sharing fixtures with `contracts/`.
- Split a large test file only where its tests form cohesive groups.
- Load workloads are realistic, deterministic for a given seed from the client's perspective, and configurable for heavier profiles. Load generation scales separately from the services. Compare before and after on equivalent profiles and report environment differences.
- A load driver treats outcomes the real client treats as normal, such as a deleted jump target, as normal.

## Tooling

- Format through the project commands: `npm run format` for Go imports, Kotlin and the client. CI runs the matching `format:check`.
- Put named Kotlin function parameters below the opening parenthesis. Start the closing parenthesis on its own line and keep the return type and opening brace with it. Ktlint gives an inline list one parameter per line and preserves groups in already wrapped lists. Group related parameters when it helps readability. Keep empty parameter lists inline.
- Keep the opening brace with the header for Kotlin function bodies, `if` branches and trailing lambdas. Put nonempty bodies and closing braces on separate lines. Lambda parameters and their arrow can stay with the opening brace. Ktlint allows empty blocks and leaves lambdas passed inside parentheses to its standard rules.
- Use braces for every Kotlin `if` and `else` branch, including one-line guards. Keep `} else {` and `} else if (...) {` together. The Kotlin lint check enforces branch braces for handwritten sources and scripts. Add missing braces where the formatter leaves a branch unbraced.
- Call standard tools directly. Add a wrapper script only when it adds behaviour the tool lacks.
- Grafana dashboards are maintained as JSON in `deploy/grafana`.
- When a Kotlin call follows another call and takes a trailing lambda, start it on an indented continuation line with its `.` or `?.`. Other chain breaks are a style choice. When a call wraps its arguments, keep a short suffix without a trailing lambda with the closing parenthesis, as in `).toOutboxMessage(mapper)`. The formatter preserves either placement of that suffix. Reviewers enforce the short suffix convention.
- Generated code, including jOOQ, AsyncAPI, OpenAPI and gRPC models, comes from its source. Change the source or the generator, then regenerate.

## Documentation

- Update the affected ADR paragraphs and `CONTEXT.md` in the change that alters what they describe. Delete a wholly stale document; git keeps its history.
- Design rationale that names and tests cannot carry goes in `docs/`, not in source comments.
