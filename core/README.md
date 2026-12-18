# Aurora core (Rust / AMS + ASY)

Rust workspace powering the stateful services on the NUC.

## Crates

| Crate | Binary | Default bind | Purpose |
|-------|--------|--------------|---------|
| `proto` (`aura-proto`) | library | - | bincode WebSocket protocol, 8 MiB frame limit |
| `common` (`aura-common`) | library | - | env config, JWT verification, Postgres/Redis helpers, S3 SigV4 client, errors |
| `ams-ws` | `ams-ws` | `:8082` | REST + WebSocket messaging server |
| `ams-media` | `ams-media` | `:8083` | image → WebP variants → MinIO (S3 SigV4) |
| `ams-push` | `ams-push` | worker | Redis Streams consumer → FCM / APNs / UnifiedPush |
| `ams-mls` | `ams-mls` | `:8084` | blind MLS key directory + group membership |
| `asy-sync` | `asy-sync` | `:8085` | zero-knowledge encrypted sync + backup (Postgres + MinIO) |

## Build & test

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo build --release --workspace
```

Unit tests cover protocol encode/decode (including oversized frames), HS256
JWT verification, the image → WebP pipeline (incl. decompression-bomb limits),
push SSRF/IP classification, and ASY sync request validation.

## Security hardening

- `JWT_SECRET` must be ≥ 32 characters; HS256 + issuer are pinned and tokens
  with empty `sub`/`sid` are rejected.
- Internal errors (`AppError::Internal`) are logged server-side and returned to
  clients only as `{"error":"internal","message":"internal error"}`.
- Every core HTTP service adds `X-Content-Type-Options`, `X-Frame-Options`,
  `Referrer-Policy`, `Permissions-Policy` and HSTS headers.
- `ams-media` reads image dimensions from the header first and rejects images
  over 10,000 px per side or 40 MP before allocating pixels. Each image is
  counted against a per-user allowance from the JWT `tier` claim: 150 images on
  free, 300 on gold. `tier` defaults to `free` for older tokens.
- `ams-push` UnifiedPush endpoints must be `https://`; DNS is resolved and
  private/loopback/link-local/CGNAT/multicast addresses are rejected, the
  checked address is pinned, and redirects are disabled (SSRF guard).
- `ams-ws`: message fields are length-checked (`client_msg_id` ≤ 128,
  ciphertext ≤ 1 MiB, `attachment_key` ≤ 512, `mime` ≤ 128), membership is
  re-checked against Postgres for sends/reads/typing/sync, the WebSocket's
  conversation set refreshes every 15s so removed members stop receiving
  messages, and client error replies never include internal error text.
  UnifiedPush tokens must be `https://` URLs.
- `ams-mls`: groups cap at 500 members with validated ids.
- `asy-sync`: sync items must be non-empty; per-user item/blob count caps; batch
  decoded bytes capped (8 MiB); change feed pages capped by bytes (4 MiB) to
  bound memory; blob uploads reserve quota under a per-user advisory lock and
  roll back on MinIO failure.

## Required environment

| Variable | Services | Notes |
|----------|----------|-------|
| `DATABASE_URL` | ams-ws, ams-push, ams-mls, asy-sync, ams-media (optional) | Postgres URL; ams-media needs it for membership checks + `ams_media` rows |
| `REDIS_URL` | ams-ws, ams-push | Redis URL |
| `JWT_SECRET` | ams-ws, ams-media, ams-push, ams-mls, asy-sync | shared HS256 secret, same as Workers |
| `JWT_ISSUER` | all | default `aurora` |
| `BIND_ADDR` | ams-ws, ams-media, ams-mls, asy-sync | default `0.0.0.0:8082` |
| `MINIO_*` | ams-media, asy-sync | `ENDPOINT`, `SCHEME`, `REGION`, `ACCESS_KEY`, `SECRET_KEY`, `BUCKET` |
| `ASY_*` | asy-sync | optional `QUOTA_BYTES` (5 GiB), `MAX_ITEM_BYTES` (256 KiB), `MAX_BLOB_BYTES` (50 MiB), `MAX_ITEMS` (100k), `MAX_BLOBS` (100k), `MAX_BATCH_BYTES` (8 MiB), `MAX_CHANGE_BYTES` (4 MiB) |
| `FCM_*`, `APNS_*` | ams-push | optional; blank provider is skipped |

Schema lives in `migrations/0001_init.sql` (AMS) and `migrations/0002_sync.sql`
(ASY). Postgres initializes them from `/docker-entrypoint-initdb.d` on a fresh
volume; apply new files manually on existing volumes (see `deploy/README.md`).

## `ams-ws` API

All REST routes (except `/healthz`) require `Authorization: Bearer <jwt>`.

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/healthz` | liveness |
| GET | `/v1/ams/ws?token=<jwt>` | WebSocket upgrade (query token skips the Auth frame), bincode default
GET | `/v1/ams/ws?format=json&token=<jwt>` | JSON WebSocket mode for browsers |
| GET/POST | `/v1/ams/conversations` | list / create conversations |
| GET | `/v1/ams/conversations/:id` | conversation + members |
| POST | `/v1/ams/conversations/:id/members` | add member (owner only) |
| DELETE | `/v1/ams/conversations/:id/members/:user_id` | remove member (owner or self) |
| GET/POST | `/v1/ams/conversations/:id/messages` | history (`before`, `limit`) / send (dedup by `client_msg_id`) |
| PATCH/DELETE | `/v1/ams/messages/:id` | edit / soft-delete own message (fans out edit/delete events) |
| POST | `/v1/ams/messages/:id/read` | mark read (updates receipts + fans out receipt) |
| POST | `/v1/ams/push/tokens` | register `android` / `ios` / `unifiedpush` token |
| DELETE | `/v1/ams/push/tokens/:device_id` | deactivate device tokens |

### WebSocket protocol

- Endpoint: `/v1/ams/ws` (or `/v1/ams/ws?token=<jwt>`).
- Without a query token, the first binary frame must be `ClientMsg::Auth`.
- Frames are bincode-serialized `ClientMsg` (client → server) or `ServerMsg`
  (server → client) from `aura-proto`; frames are capped at 8 MiB.
- Client variants: `Auth`, `Send`, `Read`, `Typing`, `SyncRequest`, `Ack`,
  `Presence`, `Ping`.
- Server variants: `AuthOk`, `AuthErr`, `Messages`, `MessageEdited`,
  `MessageDeleted`, `Receipts`, `Typing`, `SyncDelta`, `Presence`, `Error`,
  `Pong`.
- Fan-out uses Redis pub/sub channels `ams:conv:<conv_id>` so multiple
  `ams-ws` replicas stay in sync.
- New messages enqueue a JSON job on the Redis Stream `ams:push`; `ams-push`
  consumes it via consumer group `pushworkers`.
- `SyncRequest` returns messages and tombstones with `id > last_seq` (up to 500
  per conversation per request). Deletions of already-synced messages are
  pushed live via `MessageDeleted`; a client that was offline across an old
  deletion should refresh history.

## `ams-media`

`POST /v1/ams/media/process` (Bearer JWT, `Content-Type` any image, optional
`X-Conv-Id`) accepts raw image bytes up to 20 MiB and returns:

```json
{
  "id": "…",
  "bucket": "aurora-media",
  "width": 2000,
  "height": 1000,
  "mime": "image/webp",
  "variants": {
    "thumb":   { "key": "media/<conv>/<id>/thumb.webp",   "bytes": 0 },
    "preview": { "key": "media/<conv>/<id>/preview.webp", "bytes": 0 },
    "full":    { "key": "media/<conv>/<id>/full.webp",    "bytes": 0 }
  }
}
```

Variants: 256 px max (q60), 720 px max (q75), 1920 px max (q85), encoded as
lossy WebP. Uploads use path-style S3 PUT with AWS SigV4 (no heavyweight SDK).
When `DATABASE_URL` is set, the caller must be a member of `X-Conv-Id` and a
row is written to `ams_media`; without it the service is stateless and skips
both checks.

## `ams-mls`

Blind directory - the server only stores public keys, membership, epochs, and
client-wrapped group keys. The group creator manages membership/rotation, and
a device may only store or fetch its own wrapped key for the current epoch.

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/v1/mls/keys` | register/update device public keys (`x25519_pub`, optional `ed25519_pub`) |
| GET | `/v1/mls/keys/:user_id` | list a user's device keys |
| POST | `/v1/mls/groups` | create group with initial members (must include creator) |
| GET | `/v1/mls/groups/:id` | group metadata + members (members only) |
| POST | `/v1/mls/groups/:id/keys` | store wrapped key for a member device |
| GET | `/v1/mls/groups/:id/keys/:device_id` | fetch own device's wrapped key |
| POST | `/v1/mls/groups/:id/members` | add member, bump epoch |
| DELETE | `/v1/mls/groups/:id/members/:device_id` | remove member, bump epoch |
| POST | `/v1/mls/groups/:id/rotate` | bump epoch |

## `ams-push`

Consumes `ams:push` with `XREADGROUP` (group `pushworkers`), looks up active
push tokens for conversation members except the sender, and sends:

- `android` → FCM HTTP v1 (service-account JWT → OAuth token → `messages:send`)
- `ios` → APNs HTTP/2 with ES256 provider JWT
- `unifiedpush` → POST JSON to the endpoint URL stored as the token

Configure a provider by setting its env vars; unset providers are skipped.

## `asy-sync` (Aurora Sync)

Zero-knowledge encrypted sync/backup. Clients encrypt every record (small
items) and large payload (blobs) themselves; the server stores only opaque
ciphertext, revisions, tombstones, and sizes. All routes require a Bearer JWT.

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/healthz` | liveness |
| GET | `/v1/asy/status` | storage usage, quota, item/blob counts |
| GET | `/v1/asy/changes?since=<seq>&limit=<n>&collection=<name>` | incremental change feed ordered by `seq` |
| POST | `/v1/asy/items` | batch upsert (1-100 items): `{collection, item_id, revision, deleted?, ciphertext?}` |
| GET | `/v1/asy/blobs` | list owned blob metadata (for client GC) |
| PUT | `/v1/asy/blobs/:blob_id` | upload raw ciphertext; `blob_id` must be sha256 hex of body |
| GET | `/v1/asy/blobs/:blob_id` | download own ciphertext |
| DELETE | `/v1/asy/blobs/:blob_id` | delete own blob |

Sync rules:

- `revision` is a client-managed non-negative integer; an update applies only
  when `revision >` the stored revision, otherwise the result is `stale` with
  `current_revision` (client pulls and rebases).
- Deletes are tombstones (`deleted: true`, no ciphertext) that remain in the
  change feed so other devices can propagate them.
- Blobs are content-addressed, idempotent, stored in MinIO under
  `sync/<user_id>/<blob_id>`; items and blobs share the per-user quota.
- Small records must be ≤ `ASY_MAX_ITEM_BYTES` (256 KiB default, base64 in
  JSON); blobs ≤ `ASY_MAX_BLOB_BYTES` (50 MiB default).
