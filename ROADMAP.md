# Aurora roadmap

Updated 2026-12-18. This is the official build order for Aurora Online Services.

## Live now

- Workers REST: AIP identity, AUS updates, AAS app store, ASS social
- Public waitlist site and server-rendered admin panel
- Rust core: AMS messaging, media, push, MLS key directory, ASY encrypted sync
- NUC Docker stack with Cloudflare tunnel hostnames
- Image limits: 150 free, 300 gold; tier carried in the JWT
- Public repository: `0kogg/aos`

## Build order

| # | Feature | Depends on | Status |
|---|---------|------------|--------|
| 1 | Frontend shell: Vite, React, TypeScript, Tailwind, shadcn | none | live |
| 2 | Onboarding: homepage, login, register, status check, invite redemption | 1 | live |
| 3 | Account settings: profile, security, devices, app notifications, connected apps | 1 | live |
| 4 | Web chat: JSON WebSocket mode, conversations, messages, receipts, presence | 1, 2 | live |
| 5 | Admin renovation: React SPA and JSON `/v1/admin` API, HTML fallback | 1 | live |
| 6 | OAuth provider plus login with Discord, GitHub, Google | 1 | live (external login needs provider credentials in env) |
| 7 | Aurora App Push: `push:send` scope, Workers endpoint, desktop and web platforms | 6 | planned |
| 8 | Aurora Handoff: synced drafts, active chat, cursor, clipboard, QR pairing | 4, 7 | planned |
| 9 | Gold tier request flow and perks | 1, 5 | planned |
| 10 | JXL media: panamage client encode, WASM web, dual variants | client mod | planned |
| 11 | CrossRing bridge to other phone mods | separate repo | later |

## Next up

Items 1 to 6 are live. The React app is served from the Worker at the root domain, with login, register, status check, invite redemption, account settings, JSON WebSocket web chat, a React admin panel backed by `/v1/admin`, and Aurora as an OAuth provider with PKCE. External login (Discord, GitHub, Google) is implemented but needs OAuth app credentials in env. Next up is item 7: app push notifications.

## Principles

- No AI features.
- No payments. Gold is earned through request and approval.
- E2E and security are never Gold only. Gold buys identity, space, and style.
- No device limits. Devices are for control, not restrictions.
- CrossRing is a separate project, not part of this repo.
- WebP stays the universal image fallback. JXL is added where the client supports it.
