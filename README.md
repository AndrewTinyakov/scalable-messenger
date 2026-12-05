# Scalable Messenger

Scalable Messenger is a chat showcase with durable history, live WebSocket delivery, multi-device presence and reconnect recovery.

Run these commands from the repository root with Node.js, Go, Docker Compose and Portless installed. The launcher keeps an existing `.env`; in one created for HTTP, set `MESSENGER_PUBLIC_SCHEME=https`, `MESSENGER_SESSION_COOKIE_SECURE=true` and `MESSENGER_CLIENT_ORIGIN=https://messenger.localhost` first.

```sh
scripts/dev-up.sh
portless proxy start
portless alias api.messenger 8081
portless alias ws.messenger 8082
cd client
npm ci
portless run --name messenger --prefix '' npm run dev
```

PostgreSQL data lives in the `postgres19-data` volume; history from the older `postgres-data` volume is not migrated.

Open [Messenger](https://messenger.localhost). If the browser rejects the local HTTPS certificate, run `portless trust` on the browser host. The launcher also shares development service keys with your primary host group. Use a group whose members you trust with those keys.

`--prefix ''` keeps `https://messenger.localhost` inside a Git worktree. To run a second stack from another worktree, give its `.env` a unique `COMPOSE_PROJECT_NAME`, a matching `MESSENGER_CLIENT_ORIGIN` such as `https://feature.messenger.localhost`, and unused host ports and Compose subnets, then run `scripts/dev-up.sh` there. Alias `api.feature.messenger` and `ws.feature.messenger` to its ports, set `VITE_API_BASE_URL` and `VITE_WS_URL` to those aliases, and use `--prefix feature`.

See the [glossary](CONTEXT.md), [broker decision](docs/adr/0001-messenger-broker-split.md), [deployment guide](docs/deployment.md) and [test guide](tests/README.md).
