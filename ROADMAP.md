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
| 1 | Frontend shell: Vite, React, TypeScript, Tailwind, shadcn | none | next |
| 2 | Onboarding: homepage, login, register, status check, invite redemption | 1 | next |
| 3 | Account settings: profile, security, devices, app notifications, connected apps | 1 | planned |
| 4 | Web chat: JSON WebSocket mode, conversations, messages, receipts, presence | 1, 2 | planned |
| 5 | Admin renovation: React SPA and JSON `/v1/admin` API, HTML fallback | 1 | planned |
| 6 | OAuth provider plus login with Discord, GitHub, Google | 1 | planned |
| 7 | Aurora App Push: `push:send` scope, Workers endpoint, desktop and web platforms | 6 | planned |
| 8 | Aurora Handoff: synced drafts, active chat, cursor, clipboard, QR pairing | 4, 7 | planned |
| 9 | Gold tier request flow and perks | 1, 5 | planned |
| 10 | JXL media: panamage client encode, WASM web, dual variants | client mod | planned |
| 11 | CrossRing bridge to other phone mods | separate repo | later |

## Next up

Items 1 and 2 together. They unblock everything else and turn the waitlist into a real signup flow:

1. Vite + React + TS + Tailwind + shadcn app, served by the Worker or Pages.
2. Homepage with stretched AURORA hero, short features section, and waitlist form.
3. `/login`, `/register`, `/check-status`.
4. Approved user redeems an invite code, account is created, user lands in web chat.
5. Keep the Worker as the source of truth for auth and data.

## Principles

- No AI features.
- No payments. Gold is earned through request and approval.
- E2E and security are never Gold only. Gold buys identity, space, and style.
- No device limits. Devices are for control, not restrictions.
- CrossRing is a separate project, not part of this repo.
- WebP stays the universal image fallback. JXL is added where the client supports it.
