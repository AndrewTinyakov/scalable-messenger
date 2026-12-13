# Protect message bodies outside the application

Status: proposed.

The goal is to keep a database dump, RabbitMQ data or Redis contents from disclosing message text. The services still handle plaintext and authorized devices receive it. IDs, membership, timing, message size and routing metadata remain visible. This is server-side encryption.

OpenBao Transit wraps a random 256-bit root per version. The API, processor and publisher unwrap configured roots at startup using a decrypt-only token. They cache a bounded set of per-chat keys derived with HMAC-SHA256. Local derivation keeps key service calls out of sends and reads. A compromised running service can derive keys for every chat. Evicting a cached chat key does not revoke access. Rotate a root by retaining prior wrapped versions, adding a higher version and restarting all readers and writers together. Back up wrapped versions separately from the Transit key. Retain old versions while history, retries or backups depend on them.

Each write or edit draws a fresh 24-byte salt. HMAC-SHA256 derives an AES-256-GCM key from the chat key, the authenticated purpose and the salt. The first 12 salt bytes supply the nonce. The purpose binds the key version, chat, message and revision. The body stores the format, version and Base64 of the salt, ciphertext and authentication tag. Request fingerprints use a separate HMAC label so a dump cannot verify guesses about short messages. Retries use the version of the stored fingerprint.

Gateways have a separate transport secret. They seal each command or batch before RabbitMQ accepts it. Publishers seal live events and sidebar previews for the destination room. The broker and Redis carry the same inner contract as before encryption. The [shared fixture](../../contracts/fixtures/transport.json) exercises the binary format. The Redis replay stream retains bodyless repair hints. Transport keys have no rolling rotation protocol. Drain queues including dead letters, stop writers and switch participants together. A wrong key makes existing deliveries unreadable. A coordinated restart also applies when changing encryption mode. Use a fresh deployment for each mode.
