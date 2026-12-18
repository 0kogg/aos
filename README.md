# Aurora Online Services: Backend

This is the backend for Aurora Online Services (AOS). The Aurora client and OS
live in the hatOS repo; this repo is only the servers.

There are three parts:

| Part | Language | Runs on | What it does |
|------|----------|---------|--------------|
| Edge | TypeScript (Hono) | Cloudflare Workers + D1 | Accounts (AIP), updates (AUS), app store (AAS), social (ASS), admin panel, waitlist status |
| Frontend | React + Vite + Tailwind | Worker assets | Homepage, login, register, status check, account shell |
| Core | Rust | NUC (Docker) | Messaging (AMS), WebP media pipeline, push worker, MLS key directory, encrypted sync (ASY) |

The edge handles normal request/response APIs. The core handles the stateful
stuff (WebSockets, media, push, sync) on a small home server.

## Layout

```text
core/                  Rust workspace
  crates/proto/        binary WebSocket protocol
  crates/common/       config, JWT auth, Postgres/Redis helpers, S3, security headers
  crates/ams-ws/       messaging REST + WebSocket server
  crates/ams-media/    image to WebP (thumb/preview/full) to MinIO
  crates/ams-push/     Redis Streams to FCM / APNs / UnifiedPush
  crates/ams-mls/      MLS key directory + group membership
  crates/asy-sync/     encrypted sync and backup (items in Postgres, blobs in MinIO)
  migrations/          Postgres schema (0001 AMS, 0002 ASY)
  docker/              Dockerfile for all core services
workers/               Cloudflare Worker
  src/routes/          aip, aus, aas, ass, waitlist (public site)
  src/admin/           server-rendered admin panel (/admin)
  src/assets/          embedded Open Graph card
  scripts/             make_og.py
  migrations/          D1 schema (0001, 0002 admin, 0003 waitlist, 0004 tier)
frontend/              React + Vite + Tailwind app (served as Worker assets)
deploy/                docker-compose, env template, tunnel helper, NUC guide
BACKEND_PLAN.md        architecture and current status
.github/workflows/     CI and deploy workflows
```

## Run it locally

### Core (Rust)

```bash
cd core
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo build --release --workspace
```

The toolchain is pinned in `core/rust-toolchain.toml`. On Windows, `ams-media`
needs a GNU or MSVC linker; the build was tested with `x86_64-pc-windows-gnu`
and MinGW-w64.

### Workers (Node)

```bash
cd workers
npm ci
npm run typecheck
npm run migrate:local
npm run dev
```

First-time Cloudflare setup (D1, KV, secrets, first admin account) is in
[`workers/README.md`](workers/README.md).

### Frontend (React)

```bash
cd frontend
npm ci
npm run build       # outputs frontend/dist
npm run dev         # Vite dev server with API proxy
```

The Worker serves `frontend/dist` when the `ASSETS` binding is configured in
`wrangler.local.jsonc`. See [ROADMAP.md](ROADMAP.md) for build order.

### NUC stack

```bash
cd deploy
cp .env.example .env
docker compose -f docker-compose.prod.yml up -d --build
```

See [`deploy/README.md`](deploy/README.md) for disk setup, the Cloudflare
tunnel, migrations, and verification.

## Services

`example.com` below stands for your own domain.

| Service | URL / port | Notes |
|---------|------------|-------|
| AIP | `https://api.example.com/v1/aip` | register, login, refresh, devices, config, telemetry |
| AUS | `https://api.example.com/v1/aus` | update releases, update reports |
| AAS | `https://api.example.com/v1/aas` | apps, versions, ratings |
| ASS | `https://api.example.com/v1/ass` | profiles, follows, posts, feed, likes |
| OAuth | `/v1/oauth/*` | client register, consent, PKCE token exchange, userinfo, revoke |
| Admin API | `/v1/admin` | JSON: dashboard, waitlist, users, invites, settings, apps, posts, audit |
| Admin | `https://api.example.com/admin` | server-rendered panel fallback |
| Site | `https://example.com` | waitlist page and Open Graph card |
| AMS WS/REST | `https://msg.example.com` (`ams-ws:8082`) | `/v1/ams/ws` bincode and `?format=json` for web chat |
| AMS media | `https://media.example.com` (`ams-media:8083`) | `POST /v1/ams/media/process` |
| AMS MLS | `https://mls.example.com` (`ams-mls:8084`) | `/v1/mls/*` key directory |
| ASY sync | `https://sync.example.com` (`asy-sync:8085`) | `/v1/asy/*` encrypted sync and backup |

The undocumented details (protocol, env vars, API routes) are in
[`core/README.md`](core/README.md) and [`workers/README.md`](workers/README.md).

See [ROADMAP.md](ROADMAP.md) for the official build order.

## How the pieces fit

- **Workers** own users, sessions, devices, config, telemetry, updates, the app
  store, social, the admin panel, and the public waitlist.
- **Core** owns conversations, messages, receipts, push tokens, media objects,
  MLS public keys and wrapped group keys, and encrypted sync items/blobs.
- Both sides trust the same `user_id` (a ULID from AIP) and the same HS256
  `JWT_SECRET` with issuer `aurora`.

## License

Apache 2.0. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).
