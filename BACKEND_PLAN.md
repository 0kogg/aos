# Aurora Online Services (AOS) - Backend Plan (current)

**Budget**: $0/month, no hard request caps on the hot path.
**Public name**: Aurora. **Repo**: `aos` (standalone backend repo; the Aurora client/OS lives in hatOS) - Apache-2.0.
**Umbrella name**: **AOS (Aurora Online Services)** - the online client/app
package is `aos.aap` (reverse-DNS id e.g. `dev.aurora.aos`).
**Primary host**: NUC7i3BNH (i3-7100U, 16 GB RAM, 256 GB SSD + 1 TB HDD).
**Edge**: Cloudflare Workers free tier for low-traffic control-plane REST.

### Messaging modes (local + online)

- **Local**: messages are stored and delivered on-device / local network with
  no account or server; works fully offline.
- **Online**: uses AOS (AIP identity + AMS messaging core on the NUC) when the
  device is signed in and reachable; local history stays usable and syncs
  with online conversations.
- AOS backend builds the online path only; local messaging is implemented in
  the Aurora client/OS layer.

This file replaces the original all-Workers/Durable-Objects draft. The design
now splits **stateless edge REST** from the **stateful messaging core** so
messaging traffic never runs into Workers request limits.

---

## 1. Service map

| Code | Service | Runs on | Responsibility |
|------|---------|---------|----------------|
| **AIP** | Aurora Identity Platform | Workers + D1 | accounts, sessions, devices, config, telemetry |
| **AUS** | Aurora Update Service | Workers + D1 | system update manifests (`.asp`), channels, reports |
| **AAS** | Aurora App Store | Workers + D1 | app catalog (`.aap`), versions, ratings |
| **ASS** | Aurora Social | Workers + D1 | profiles, follows, posts, feed, likes |
| **AMS** | Aurora Messaging Service | Rust on NUC | conversations, messages, receipts, presence, media, push, MLS |
| **ASY** | Aurora Sync Service | Rust on NUC | zero-knowledge encrypted sync + backup (Postgres items + MinIO blobs) |

Shared identity: Workers mint **HS256 JWTs** (issuer `aurora`, 15 min) whose
`sub` is a ULID. The Rust core verifies the same token with the same
`JWT_SECRET`. `user_id` is the join key across D1 and Postgres.

Package formats: `.asp` = Aurora system package (updates), `.aap` = Aurora app
package (store). They are formats, not service names.

---

## 2. Architecture

```text
                       Cloudflare (free)
        ┌────────────────────────────────────────────┐
        │  Worker: /v1/aip /v1/aus /v1/aas /v1/ass   │
        │  Hono + D1 (SQLite) + KV                   │
        └───────────────────┬────────────────────────┘
                            │ same JWT_SECRET / user_id
                            │
        ┌───────────────────▼────────────────────────┐
        │  NUC (Docker Compose, Cloudflare Tunnel)   │
        │                                            │
        │  ams-ws     :8082  REST + WebSocket        │
        │  ams-media  :8083  image → WebP → MinIO    │
        │  ams-mls    :8084  MLS key directory       │
        │  asy-sync   :8085  encrypted sync + backup │
        │  ams-push          Redis Streams consumer  │
        │                                            │
        │  Postgres 16 + pgvector   (AMS + ASY)      │
        │  Redis 7                  (pub/sub+stream) │
        │  MinIO                    (1 TB HDD)       │
        └────────────────────────────────────────────┘
```

Why this split:

- WebSockets + media + push are long-lived/CPU-heavy; they belong on hardware.
- Identity/store/social are request/response and fit Workers cleanly.
- If Workers limits ever become a problem, the same Hono routes can move to
  the NUC behind the tunnel without changing clients.

---

## 3. Repository layout

```text
aos/
├── core/                       Rust workspace (AMS + ASY)
│   ├── crates/proto/           bincode wire protocol (8 MiB cap)
│   ├── crates/common/          config, JWT, Postgres/Redis helpers, errors
│   ├── crates/ams-ws/          REST + WebSocket server
│   ├── crates/ams-media/       WebP variants + MinIO SigV4 uploads
│   ├── crates/ams-push/        Redis Streams → FCM / APNs / UnifiedPush
│   ├── crates/ams-mls/         blind MLS key directory + group epochs
│   ├── crates/asy-sync/        encrypted sync/backup API (items + blobs)
│   ├── migrations/0001_init.sql
│   ├── migrations/0002_sync.sql
│   └── docker/Dockerfile
├── workers/                    Cloudflare Worker (TypeScript/Hono)
│   ├── src/routes/{aip,aus,aas,ass,waitlist}.ts
│   ├── src/admin/{index,ui}.ts server-rendered admin panel
│   ├── src/lib/{auth,ids,http,ratelimit,turnstile}.ts
│   ├── src/assets/og.ts        embedded Open Graph card
│   ├── scripts/make_og.py      regenerates the OG card
│   ├── migrations/0001_initial.sql
│   ├── migrations/0002_admin.sql
│   ├── migrations/0003_waitlist.sql
│   └── wrangler.jsonc
├── deploy/                     docker-compose + env template + NUC README
├── BACKEND_PLAN.md
└── README.md
```

CI: `.github/workflows/backend.yml` runs Rust fmt/clippy/tests, Worker
typecheck + local D1 migration, and Docker builds for all five core binaries.
`nuc.yml` is a manual NUC self-hosted-runner verify + deploy; `workers.yml`
is a manual remote D1 migrate + deploy.

---

## 4. Data ownership

### D1 (Workers)

`aip_users`, `aip_sessions`, `aip_devices`, `aip_config`, `aip_telemetry`,
`aip_invites`, `aip_admin_sessions`, `aip_audit`, `aos_waitlist`,
`aus_releases`, `aus_reports`, `aas_apps`, `aas_versions`, `aas_ratings`,
`ass_profiles`, `ass_follows`, `ass_posts`, `ass_likes`.

Schemas: `workers/migrations/0001_initial.sql`,
`0002_admin.sql` (admin panel, invites, ban columns, `registration_mode`) and
`0003_waitlist.sql` (public waitlist signups).

### Postgres (NUC)

`ams_conversations`, `ams_conversation_members`, `ams_messages`,
`ams_read_receipts`, `ams_push_tokens`, `ams_media`, `ams_mls_keys`,
`ams_mls_groups`, `ams_mls_group_members`, `asy_items`, `asy_blobs`.

Schemas: `core/migrations/0001_init.sql` (AMS) and
`0002_sync.sql` (ASY).

Message bodies are opaque `BYTEA` - the server stores MLS ciphertext, not
plaintext. MLS tables hold public keys, membership, epochs, and client-wrapped
group keys only. Sync items/blobs are also opaque ciphertext with minimal
metadata (collection, item id, revision, tombstone, size).

---

## 5. API surface (implemented)

### AIP - `/v1/aip`

- `POST /auth/register`, `POST /auth/login`, `POST /auth/refresh` (rotation),
  `POST /auth/logout`
- `GET/PATCH /auth/me`
- `GET/POST /devices`
- `GET /config`, `PUT /config/:key` (admin)
- `POST /telemetry`

Passwords: PBKDF2-HMAC-SHA256, 100k iterations. Refresh tokens: 32 random
bytes, SHA-256 stored, rotated on use, 30 day TTL.

### AUS - `/v1/aus`

- `GET /latest?channel=&target=&arch=&current=`
- `GET /releases`, `GET /releases/:id`
- `POST /admin/releases`, `PATCH/DELETE /admin/releases/:id` (admin)
- `POST /report`

### AAS - `/v1/aas`

- `GET /apps`, `GET /apps/:idOrPackage`, `GET /apps/:id/versions`
- `POST /apps`, `PATCH/DELETE /apps/:id` (owner/admin)
- `POST /apps/:id/versions`
- `GET/POST /apps/:id/ratings`, `DELETE /apps/:id/ratings/me`

### ASS - `/v1/ass`

- `GET /profiles/:userId`, `PUT /profiles/me`
- `POST/DELETE /follows/:userId`, follower/following lists
- `POST /posts`, `GET /posts`, `GET /posts/:id`, replies, `DELETE /posts/:id`
- `GET /feed`
- `POST/DELETE /posts/:id/like`

Visibility: `public`, `unlisted`, `followers`.

### Public site - `/`, `/waitlist` (`example.com`)

Server-rendered waitlist page with Cloudflare Turnstile captcha (skipped when
`TURNSTILE_SECRET_KEY` is blank), honeypot, 5/hour/IP rate limit, duplicate
email rejection. `aos_waitlist` rows (`pending` → `approved`/`rejected`).
Approve in `/admin/waitlist` creates a single-use invite code shown to the
admin; reject marks the entry rejected. Audit: `waitlist.approve`/`.reject`.

### Admin panel - `/admin`

Server-rendered HTML, cookie session (`aos_admin`, HttpOnly, SameSite=Strict,
hashed token in `aip_admin_sessions`), CSP with no scripts, login rate limit
(KV, 10 failures / 15 min / IP). Pages: dashboard, users (search, role,
ban/unban, revoke sessions), invites (create/revoke), settings
(`registration_mode`, `social_enabled`, `telemetry_enabled`,
`min_supported_version`), apps (status), posts (soft-delete), audit log.

Registration: first account on a fresh DB becomes `admin`; afterwards
`registration_mode` is `invite` (default), `open`, or `closed`. Invite codes are
`AUR-XXXX-XXXX` with max uses / expiry / note. `social_enabled=false` makes all
`/v1/ass/*` routes return 503.

### AMS - `ams-ws` (`msg.example.com`)

REST: conversations CRUD/members, message history/send/edit/delete/read,
push-token register/unregister.
WebSocket: `/v1/ams/ws` - bincode frames, auth via query token or first
`ClientMsg::Auth`; Redis pub/sub fan-out; Redis Stream `ams:push` jobs.

### AMS - `ams-media` (`media.example.com`)

`POST /v1/ams/media/process` - up to 20 MiB, optional `X-Conv-Id`.
Membership-checked when Postgres is configured; writes `ams_media` metadata.
Produces WebP `thumb` (256/q60), `preview` (720/q75), `full` (1920/q85) to
MinIO using hand-rolled SigV4.

### AMS - `ams-mls` (`mls.example.com`)

Register/list device public keys, create/get groups, store/fetch wrapped keys,
add/remove members, rotate epoch.

### AMS - `ams-push`

`XREADGROUP` on `ams:push` (group `pushworkers`), resolves active tokens for
conversation members except the sender, sends FCM v1 / APNs HTTP/2 /
UnifiedPush. Unconfigured providers are skipped.

### ASY - `asy-sync` (`sync.example.com`)

Zero-knowledge encrypted sync/backup. `GET /status`, `GET /changes?since=&limit=&collection=`
(ordered change feed with cursor), `POST /items` (batch upsert, last-writer-wins
by client `revision`, tombstones for deletes), `PUT/GET/DELETE /blobs/:sha256`
(raw ciphertext via MinIO, content-addressed, idempotent), `GET /blobs` for GC.
Per-user quota (`ASY_QUOTA_BYTES`, default 5 GiB) covers items + blobs.

---

The official build order is in [ROADMAP.md](ROADMAP.md). Current status lives
in the table below.

## 6. Status

| Area | Status |
|------|--------|
| Frontend shell + onboarding | live - React app served at root, login, register, status check, invite redemption pass browser and e2e checks |
| Account settings | live - profile, password change, sessions, devices, panic button, immediate session revocation; e2e pass |
| OAuth provider + external login | live - PKCE flow, consent, userinfo, revoke and grants pass e2e; external login needs provider credentials in env |
| Web chat | live - JSON WebSocket mode in ams-ws, React chat UI, live round trip verified through tunnel |
| Admin renovation | live - React admin SPA + JSON `/v1/admin` API, e2e checks pass, HTML fallback kept |
| Worker REST (AIP/AUS/AAS/ASS) | source verified - typecheck + local D1 + admin/e2e flow pass |
| Security hardening (Workers + core) | source verified - CORS allowlist, security headers, KV rate limits, immediate ban cache, admin same-origin checks, 60-bit invites, Turnstile captcha, internal-error sanitization, media pixel limits, push SSRF guard, WS membership rechecks, sync byte/count caps; clippy/tests + 74-check local e2e + captcha enforcement pass |
| Public waitlist (`example.com`) | source verified - landing page, Turnstile widget/verification, honeypot, KV rate limit, duplicate handling, admin approve→invite-code flow pass local e2e |
| Admin panel (`/admin`) + invites | source verified - server-rendered UI, cookie sessions, invite/ban/role/settings/moderation/waitlist flows pass local e2e (74 checks) |
| Rust workspace | source verified - fmt, clippy `-D warnings`, 20 unit tests pass |
| AMS protocol/auth/media tests | source verified |
| NUC host prep + core Docker stack | source verified - core services healthy on NUC (Postgres/Redis/MinIO/ams-ws/ams-media/ams-push/ams-mls/asy-sync); Cloudflare tunnel token pending |
| AMS live end-to-end REST/WS exercise | in progress - health + schema verified; client flows not yet exercised |
| Workers deploy (real D1/KV/secrets) | not started |
| Kotlin client stubs | not started |
| `.asp` / `.aap` packaging | not started |

Verification vocabulary follows `AGENTS.md`.

---

## 7. Deploy path

1. NUC: install Docker, mount `/dev/sdb1` at `/mnt/bulk`, clone repo.
2. `cd deploy && cp .env.example .env`, generate
   `PG_PASSWORD`, `JWT_SECRET`, `MINIO_SECRET_KEY`.
3. Create a Cloudflare Tunnel; point `msg.`/`media.`/`mls.` hostnames at
   `ams-ws:8082` / `ams-media:8083` / `ams-mls:8084`.
4. `docker compose -f docker-compose.prod.yml up -d --build`.
5. Workers: `wrangler d1 create`, `wrangler kv namespace create`,
   `wrangler d1 migrations apply --remote`, `wrangler secret put JWT_SECRET`
   (≥ 32 chars), set `CORS_ORIGINS` if a browser origin needs API access,
   `wrangler deploy`.
6. First registered account becomes `admin` (bootstrap); then verify `/healthz`
   endpoints locally and through the tunnel, and sign in at `/admin`.

Detailed commands: `deploy/README.md`, `core/README.md`,
`workers/README.md`.

---

## 8. Next work

1. Run the core stack on the NUC and exercise AMS end-to-end (WS, media,
   push dry run, MLS).
2. Build images on Linux and fix any container-only issues.
3. Add Kotlin client stubs (`AspUpdater`, `AmsClient`, auth token store).
4. Define `.asp`/`.aap` archive layout + signing/verification.
5. Add rate limiting and abuse controls to public Worker routes.
6. Add push-token invalidation on permanent FCM/APNs failures.
