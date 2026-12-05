# Deploying Messenger

Serve the static frontend through a CDN at `https://example.com`. A TLS load balancer routes `https://api.example.com` to the Compose API proxy and `https://ws.example.com` to the WS proxy. Keep the frontend and API on HTTPS under the same registrable domain so the browser sends the API's host-only `SameSite=Strict` session cookie.

## Static frontend

Build once per environment. The public endpoints are compiled into the bundle and its Content Security Policy.

```sh
npm --prefix client ci
VITE_API_BASE_URL=https://api.example.com/api \
VITE_WS_URL=wss://ws.example.com/ws \
  npm --prefix client run build
```

Serve `client/dist` from a private origin accessible to the CDN. Redirect HTTP to HTTPS. For deep links, serve `index.html` with status 200. Set `frame-ancestors 'none'` in the CDN's `Content-Security-Policy` response header.

Cache hashed assets as immutable and revalidate HTML. Upload assets before HTML and retain prior assets while old tabs may still need them. If the CDN caches HTML at deep links through custom error responses, invalidate those copies on release.

When replacing the previous Compose frontend, verify that it has no HTTP or WebSocket traffic. Remove its `client` and `nginx-exporter-client` containers using the previous release's Compose files, environment file and project name.

## API and WS load balancer

Terminate TLS at the load balancer, redirect HTTP to HTTPS and forward to the proxies' published HTTP ports on a private host address. Preserve `Host`, allow WebSocket upgrades and keep the load balancer's idle timeout above nginx's WS timeout. Have the load balancer replace `X-Forwarded-For` with the actual client IP or append it to the header.

Set `MESSENGER_CLIENT_ORIGIN` to the exact browser origin, without a path or trailing slash. Set `MESSENGER_BIND_ADDRESS` to the private address the load balancer reaches. Set `MESSENGER_TRUSTED_PROXY_CIDRS` to the load balancer peers that nginx actually sees. Verify peer addresses after NAT and reserve a dedicated source if trusted and untrusted traffic appears under the same address.

Allow only the load balancer and private health checks to reach the published proxy ports. Enforce this in the cloud firewall or Docker forwarding chain because Docker port publishing can bypass host firewall frontends. Keep datastore, actuator, exporter and gRPC ports private. Use `/healthz` to check proxy liveness and probe service readiness separately on the private network.

```sh
docker compose --env-file /secure/messenger.env \
  -f compose.yaml -f compose.production.yaml config --quiet
docker compose --env-file /secure/messenger.env \
  -f compose.yaml -f compose.production.yaml up --build -d
```

Check load balancer reachability and TLS after deployment.

## Ordered send envelopes

1. Deploy envelope-aware processors on every send partition, including any processors that can start during a rollback window.
2. Set `WS_SEND_BATCH_MAX_ITEMS` to a value from 8 to 16 on the gateways and restart them. The default 0 keeps single sends; other values fail gateway startup.
3. Deploy the client that offers the envelope capability. It can also deploy earlier because it falls back to single sends.

To roll back, set `WS_SEND_BATCH_MAX_ITEMS=0` and restart the gateways. Confirm that `messenger_ws_send_batch_items_count` stops rising, then drain every send partition and the dead-letter queue, including delayed and unacknowledged deliveries, before reverting processors. Older processors cannot decode an envelope or record rejection for its exhausted items.

## Password change rollout

When upgrading from APIs that keep a retired session for a grace period, check that every replica's session renewal interval exceeds the longest grace period in use. Otherwise a replica can extend a retired session past its grace. Replace every older replica, let its admitted requests finish, then wait out the longest configured grace before relying on immediate revocation at commit. The client can deploy independently.

## Credentials and first initialization

For local development, follow the [startup recipe](../README.md). Use `scripts/dev-up.sh --prepare-only` to provision credentials without starting containers. Preserve the generated environment file across restarts.

For production, supply independently generated URL-safe credentials for Compose through a protected environment file or secret manager. Restrict Docker access because container administrators can inspect environment-based secrets. Give Prometheus a matching metrics password file readable by its service-credential group. Provision the gRPC CA and service certificates for the deployment, with private keys readable only by their consumers and trusted operators. Use a production CA separate from development.

PostgreSQL initialization runs only on a fresh volume, and changing Compose credentials does not rotate existing database, Redis, RabbitMQ or Grafana credentials. Back up persistent data, change the accounts or credentials in the services during a maintenance window, and update the corresponding consumers before restarting. Flyway runs inside the services at startup, so those services also need the migrator credential. Give a new user password encoder its own ID and keep the old IDs and settings so existing passwords still verify.

If Redis is external and uses TLS, configure a `rediss://` URL and make each cluster node reachable by a hostname that matches its certificate. For separate presence Redis, set `PRESENCE_REDIS_URL` and `PRESENCE_REDIS_CLUSTER_NODES` consistently on the gateway and outbox publisher so revocations reach watchers.

See the [retirement procedure](../deploy/maintenance/README.md) for upgrades from before scoped deletion.

## Network and host isolation

Choose unused ranges for the Compose networks, including when running another project on the same host. Change each subnet and its reserved service address prefix together. If the app subnet changes, update `MESSENGER_HTTP_PROXY_PATTERN` to trust only the API proxy's new address.

Keep the public proxies separated from datastore and monitoring networks. Keep monitoring access on host loopback. If Docker presents a different host peer, confirm it in the monitoring proxy's access log and add only that address to `MESSENGER_MONITORING_ALLOWED_PEERS`.

Enable cAdvisor only on a trusted Linux host after checking its cgroup and runtime setup. Its containerd socket grants sensitive host access.

## Monitoring access

Keep monitoring ports out of the public load balancer and firewall them off from remote access. The unauthenticated loopback UIs still carry DNS-rebinding risk, so use a trusted browser and SSH tunnel.

```sh
ssh -N -L 19090:127.0.0.1:9090 -L 19093:127.0.0.1:9093 \
  -L 13000:127.0.0.1:3000 operator@messenger-host
```

Use the provisioned Grafana admin password. For shared access, use an authenticated private reverse proxy. External alerting and plugin downloads require a deliberate egress path from the internal monitoring network.
