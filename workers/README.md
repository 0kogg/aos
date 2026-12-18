# Aurora Workers (Edge REST)

TypeScript/Hono Worker on Cloudflare's free tier providing **AIP**, **AUS**,
**AAS**, **ASS** and the server-rendered **admin panel** on top of D1.

## Local development

```bash
npm ci
npm run typecheck
npm run migrate:local
cp .dev.vars.example .dev.vars   # set JWT_SECRET
npm run dev
```

`.dev.vars` is git-ignored. For a quick manual run you can also pass
`--var JWT_SECRET:<value>` to `wrangler dev`.

## First deploy

```bash
npx wrangler login
npx wrangler d1 create aurora-d1          # copy database_id into wrangler.jsonc
npx wrangler kv namespace create KV       # copy id into wrangler.jsonc
npm run migrate:remote
npx wrangler secret put JWT_SECRET        # must equal core JWT_SECRET (>= 32 chars)
npx wrangler secret put TURNSTILE_SECRET_KEY   # Cloudflare Turnstile secret; put the site key in wrangler.jsonc
npm run deploy
```

Serve the Worker on custom domains in the Cloudflare dashboard
(**Workers & Pages → aurora-workers → Settings → Domains & Routes**):
`example.com` (public waitlist page) and `api.example.com` (API + `/admin`).
`msg.`/`media.`/`mls.`/`sync.example.com` stay on the NUC tunnel.

Then promote the first admin - on a fresh database the **first account registered
automatically becomes `admin`**, so this is only a fallback for an existing
database (log in again afterwards to get a token with the new role):

```bash
npx wrangler d1 execute aurora-d1 --remote \
  --command "UPDATE aip_users SET role='admin' WHERE email='you@example.com'"
```

Local smoke test with curl:

```bash
curl http://127.0.0.1:8787/healthz
curl http://127.0.0.1:8787/v1/aip/config
```

## Conventions

- `user_id` values are ULID strings; they become the JWT `sub` and are the
  join key with the Rust core (`ams_*` tables).
- Access tokens: HS256, 15 min TTL, claims `sub`, `sid`, `role`, `tier`, `iss`,
  `iat`, `exp` (issuer defaults to `aurora`). `tier` is `free` or `gold` and is
  used by the Rust core for media limits.
- Refresh tokens: 32 random bytes, stored only as SHA-256 hex in
  `aip_sessions`, rotated on every `POST /v1/aip/auth/refresh`, 30 day TTL.
- Passwords: PBKDF2-HMAC-SHA256, 100k iterations, 16-byte random salt, stored
  as `pbkdf2$sha256$<iterations>$<saltHex>$<hashHex>`.
- Errors are JSON `{ "error": "..." }` with appropriate 4xx status.
- CORS is an allowlist: set `CORS_ORIGINS` (comma-separated, `*` = any) in
  `wrangler.jsonc`/`.dev.vars`; unlisted browser origins get no CORS headers.
  Native clients (no `Origin`) are unaffected.

## Security

- **Headers**: every response carries `X-Content-Type-Options: nosniff`,
  `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy`
  and HSTS (on HTTPS). Request bodies over 2 MiB on `/v1/*` are rejected 413.
- **Rate limits (KV)**: register 20/10 min, login 20/5 min, refresh 60/5 min,
  telemetry 120/min, admin login 10 failures/15 min - all per IP.
- **Bans**: `authRequired` checks a KV-cached ban flag (admin ban/unban updates
  the cache immediately, 60s TTL otherwise), so banned users lose API access
  right away. `adminRequired` re-reads the role from D1, so demotions apply
  immediately too. `POST /auth/login` still does a dummy PBKDF2 verify for
  unknown emails (no account-existence timing leak).
- **Admin panel**: `HttpOnly` + `SameSite=Strict` cookie, hashed server-side
  sessions, no JavaScript, strict CSP, plus same-origin enforcement
  (`Origin` / `Sec-Fetch-Site`) on every state-changing request.
- **Invites**: 12 symbols from a 32-char alphabet = 60 bits (`AUR-XXXX-XXXX-XXXX`).
- **Input**: `source_url` / `website_url` on AAS apps must be `http(s)` URLs;
  config keys must match `^[a-z0-9_]{1,64}$`; invite codes are normalized.
- **Rust core** only verifies JWTs and does not consult D1 `banned_at`; a ban
  takes effect on the core at the next token refresh (≤ 15 min).

## OAuth

Aurora is an OAuth provider. Apps register clients at `POST /v1/oauth/clients`
with name, redirect URIs and scopes, then use `GET /v1/oauth/authorize` (PKCE
S256), `POST /v1/oauth/token`, `GET /v1/oauth/userinfo` and `POST /v1/oauth/revoke`.
Account settings shows grants at `GET /v1/aip/oauth/grants` and revokes them.

Login with Discord, GitHub or Google uses `GET /v1/aip/oauth/:provider/start`.
It needs `DISCORD_CLIENT_ID/SECRET`, `GITHUB_CLIENT_ID/SECRET` or
`GOOGLE_CLIENT_ID/SECRET` in env. Without them the route returns 501.

## Admin API (`/v1/admin`)

Bearer auth with `admin` or `moderator` role. Endpoints: `GET /dashboard`,
`GET /users`, `PATCH /users/:id/role`, `PATCH /users/:id/tier`,
`POST /users/:id/ban`, `GET /waitlist?status=`, `POST /waitlist/:id/approve`,
`POST /waitlist/:id/reject`, `GET /invites`, `POST /invites`,
`POST /invites/:code/revoke`, `GET /settings`, `PUT /settings`,
`GET /apps`, `PATCH /apps/:id/status`, `GET /posts`, `DELETE /posts/:id`,
`GET /audit`, `GET /me`. Admin-only actions recheck the role in D1.

## Endpoints

### AIP - `/v1/aip`

| Method | Path | Auth | Purpose |
|--------|------|------|---------|
| POST | `/auth/register` | - | email/password/display_name/handle (+ optional device fields, `invite_code` in invite mode) |
| POST | `/auth/login` | - | email/password (+ optional device fields) |
| POST | `/auth/refresh` | - | rotate refresh token, issue new access token |
| POST | `/auth/logout` | Bearer | revoke current session |
| GET/PATCH | `/auth/me` | Bearer | read / update `display_name` |
| GET/POST | `/devices` | Bearer | list / register a device |
| DELETE | `/devices/:id` | Bearer | remove a device and revoke its sessions |
| GET | `/sessions` | Bearer | list active sign-ins |
| DELETE | `/sessions` | Bearer | revoke all sign-ins |
| DELETE | `/sessions/:id` | Bearer | revoke one sign-in |
| POST | `/auth/password` | Bearer | change password, revokes all sessions |
| POST | `/security/panic` | Bearer | revoke all sessions and admin sign-ins |
| GET | `/config` | - | public config key/value map |
| PUT | `/config/:key` | admin | upsert config value |
| POST | `/telemetry` | optional | store event (respects `telemetry_enabled` config) |

Register/login response: `{ user, access_token, refresh_token, token_type,
expires_in, device_id }`.

### AUS - `/v1/aus`

| Method | Path | Auth | Purpose |
|--------|------|------|---------|
| GET | `/latest?channel=&target=&arch=&current=` | - | newest published release + `update_available` |
| GET | `/releases?channel=&target=&limit=` | - | published release metadata |
| GET | `/releases/:id` | - | one published release incl. manifest |
| POST | `/admin/releases` | admin | publish a release (`version` semver, `manifest` JSON) |
| PATCH | `/admin/releases/:id` | admin | toggle `published`, edit `changelog` |
| DELETE | `/admin/releases/:id` | admin | unpublish |
| POST | `/report` | optional | record update result (`from_version`, `to_version`, `status`, …) |

### AAS - `/v1/aas`

| Method | Path | Auth | Purpose |
|--------|------|------|---------|
| GET | `/apps?category=&search=&limit=&offset=` | - | published catalog + latest version summary |
| GET | `/apps/:idOrPackage` | - | app detail + rating summary |
| GET | `/apps/:id/versions` | - | published versions |
| POST | `/apps` | Bearer | register app (`package_name` reverse-DNS) |
| PATCH | `/apps/:id` | owner/admin | edit metadata/status |
| DELETE | `/apps/:id` | owner/admin | unlist app |
| POST | `/apps/:id/versions` | owner/admin | add version (`version_code`, `file_key`, `file_size`, `sha256`, …) |
| GET | `/apps/:id/ratings` | - | rating summary + recent reviews |
| POST | `/apps/:id/ratings` | Bearer | upsert own 1-5 rating/review |
| DELETE | `/apps/:id/ratings/me` | Bearer | remove own rating |

Admins/moderators may manage any app; regular users only their own.

### ASS - `/v1/ass`

| Method | Path | Auth | Purpose |
|--------|------|------|---------|
| GET | `/profiles/:userId` | optional | profile, counts, `is_following`, links |
| PUT | `/profiles/me` | Bearer | upsert `bio`, `avatar_key`, `status`, `links` |
| POST/DELETE | `/follows/:userId` | Bearer | follow / unfollow |
| GET | `/profiles/:userId/followers` | - | followers list |
| GET | `/profiles/:userId/following` | - | following list |
| POST | `/posts` | Bearer | create post (`content`, optional `reply_to`, `visibility`) |
| GET | `/posts?author_id=&reply_to=&before=&limit=` | optional | public timeline / cursor pagination |
| GET | `/feed?before=&limit=` | Bearer | own + followed posts respecting visibility |
| GET | `/posts/:id` | optional | post detail (visibility enforced) |
| GET | `/posts/:id/replies` | optional | replies |
| DELETE | `/posts/:id` | author/mod/admin | soft-delete post |
| POST/DELETE | `/posts/:id/like` | Bearer | like / unlike |

Visibility values: `public`, `unlisted`, `followers`.

## Admin panel - `/admin`

Server-rendered HTML (no JavaScript, no build step), served by the same Worker
at `https://api.example.com/admin`. Sign in with a user whose role is `admin`
or `moderator`.

- **Dashboard** - users, 7-day signups, banned count, open invites, pending
  waitlist, published apps, posts, 24h telemetry events, service health links,
  recent audit log.
- **Users** — search, change role (admin only), set tier (free or gold, admin
  only), ban/unban with reason (blocks login + refresh and revokes sessions),
  force sign-out.
- **Waitlist** (admin) - review `example.com` signups; approve (generates a
  single-use invite code shown in the table) or reject.
- **Invites** (admin) - create codes (`AUR-XXXX-XXXX-XXXX`) with max uses, expiry,
  note; revoke.
- **Settings** (admin) - `registration_mode` (`closed` | `invite` | `open`),
  `social_enabled` (disables all `/v1/ass/*` with 503), `telemetry_enabled`,
  `min_supported_version`.
- **Apps** - set any app's status (`published` / `draft` / `unlisted`).
- **Posts** - review and soft-delete ASS posts.
- **Audit** (admin) - last 200 admin actions (`aip_audit`).

Security: `HttpOnly` + `SameSite=Strict` cookie (`aos_admin`, path `/admin`),
server-side sessions in `aip_admin_sessions` (token stored as SHA-256, 30-day
TTL, revoked on logout/ban), login rate limit (10 failures / 15 min per IP via
KV), CSP with no scripts, `Cache-Control: no-store`.

Registration modes (`aip_config.registration_mode`):

- Fresh database: the **first account registered becomes `admin`** (bootstrap),
  regardless of mode.
- `invite` (default): `POST /v1/aip/auth/register` requires `invite_code`;
  revoked/expired/used-up codes are rejected and the use is refunded if the
  account insert fails.
- `open`: anyone can register. `closed`: registration rejected with 403.

Schema: `migrations/0002_admin.sql`, `migrations/0003_waitlist.sql`. Existing
databases need `npm run migrate:remote` (local: `npm run migrate:local`).

## Public site & waitlist - `/`, `/waitlist`

`GET /` serves the React app when assets are configured, with a server-rendered
waitlist page as fallback. `POST /waitlist` stores a signup.
`POST /v1/waitlist/status` checks a signup by email (rate limited, captcha
when configured) and returns `pending`, `approved`, `rejected`, or `unknown`.

- Fields: `email` (required), `minecraft_name` (optional, ≤ 32), `note`
  (optional, ≤ 500), hidden honeypot `website`, and `cf-turnstile-response`.
- **Captcha**: Cloudflare Turnstile - set `TURNSTILE_SITE_KEY` (public, in
  `wrangler.jsonc`) and `TURNSTILE_SECRET_KEY` (secret). If the secret is blank
  (local dev), verification is skipped.
- **Abuse limits**: 5 submissions/hour/IP via KV; duplicate emails are rejected;
  honeypot hits get a silent success without storing anything.
- Entries land in `aos_waitlist` with status `pending`. Admin → Waitlist →
  Approve creates a single-use invite code (also shown in the row) and marks the
  entry `approved`; Reject marks it `rejected`. Audit entries:
  `waitlist.approve` / `waitlist.reject`.

Note: role changes and bans are enforced at login/refresh and on worker API
calls (KV-cached ban flag); the Rust core only verifies the JWT signature and
does not check `banned_at`, so a ban fully reaches the core at the next token
refresh (≤ 15 min).
