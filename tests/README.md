# Cross-system checks

Run from the repository root against a disposable Compose deployment:

```sh
scripts/dev-up.sh
npm run test:system
npm run test:resilience
```

Run the live monitoring check with the [monitoring recipe](../docs/monitoring.md).

The resilience suite stops and restarts services. For a named project, give the test process the same Compose project, override and environment as the deployment. Set the expected gateway count if you scaled it. See the [runtime settings](support/runtime.mjs) and [capacity guide](../docs/scalability.md).

To exercise send envelopes, start the deployment with `WS_SEND_BATCH_MAX_ITEMS=16` and run `MESSENGER_SEND_BATCH=1 npm run test:system`. The burst driver compares successive single sends with coalesced sends using disposable direct chats. Run `node tests/envelope-burst/burst.mjs --help` for its inputs.

For HTTP-forwarding or non-Secure cookie checks, set `MESSENGER_PUBLIC_SCHEME=http` and `MESSENGER_SESSION_COOKIE_SECURE=false` before starting the test stack. Point the test process at that stack's endpoints with the same client Origin. When both stacks run at once, give the test stack its own Compose project, published ports and network ranges. Use the Portless workflow for browser HTTPS and Secure-cookie checks. [Local setup](../README.md)
