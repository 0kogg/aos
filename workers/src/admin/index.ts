import { Hono } from "hono";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { AppEnv } from "../types";
import { randomHex, sha256Hex, verifyPassword } from "../lib/auth";
import { nowSec, ulid } from "../lib/ids";
import { normalizeEmail } from "../lib/http";
import {
  type AdminUser,
  escapeHtml,
  flashFrom,
  formatTime,
  isAdmin,
  layout,
  pager,
} from "./ui";

export const admin = new Hono<AppEnv>();

const COOKIE_NAME = "aos_admin";
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const PAGE_SIZE = 25;
const ROLES = new Set(["user", "moderator", "admin"]);
const REGISTRATION_MODES = new Set(["closed", "invite", "open"]);
const APP_STATUSES = new Set(["published", "draft", "unlisted"]);
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

interface SessionRow {
  session_id: string;
  expires_at: number;
  id: string;
  email: string;
  handle: string;
  role: string;
  banned_at: number | null;
}

async function currentUser(c: Context<AppEnv>): Promise<AdminUser | null> {
  const token = getCookie(c, COOKIE_NAME);
  if (!token) return null;
  const hash = await sha256Hex(token);
  const row = await c.env.DB.prepare(
    `SELECT s.id AS session_id, s.expires_at, u.id, u.email, u.handle, u.role, u.banned_at
     FROM aip_admin_sessions s JOIN aip_users u ON u.id = s.user_id
     WHERE s.token_hash = ?`,
  )
    .bind(hash)
    .first<SessionRow>();
  if (!row) return null;
  const now = nowSec();
  if (row.expires_at <= now || row.banned_at) return null;
  if (row.role !== "admin" && row.role !== "moderator") return null;
  await c.env.DB.prepare(
    `UPDATE aip_admin_sessions SET last_seen_at = ?
     WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)`,
  )
    .bind(now, row.session_id, now - 300)
    .run();
  return {
    id: row.id,
    email: row.email,
    handle: row.handle,
    role: row.role,
    sessionId: row.session_id,
  };
}

async function form(c: Context<AppEnv>): Promise<Record<string, string>> {
  const parsed = await c.req.parseBody();
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

function pageOf(c: Context<AppEnv>): number {
  const raw = Number.parseInt(c.req.query("page") ?? "1", 10);
  return Number.isFinite(raw) && raw > 0 ? Math.min(raw, 1000) : 1;
}

function back(
  c: Context<AppEnv>,
  path: string,
  message: string,
  kind: "ok" | "err" = "ok",
) {
  const query = new URLSearchParams({ msg: message.slice(0, 300), kind });
  const sep = path.includes("?") ? "&" : "?";
  return c.redirect(`${path}${sep}${query.toString()}`, 303);
}

async function audit(
  c: Context<AppEnv>,
  actor: AdminUser,
  action: string,
  target: string | null,
  detail?: string | null,
): Promise<void> {
  await c.env.DB.prepare(
    `INSERT INTO aip_audit (actor_id, action, target, detail, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(actor.id, action, target, detail?.slice(0, 500) ?? null, nowSec())
    .run();
}

function randomCode(): string {
  // 12 symbols from a 32-char alphabet (256 is a multiple of 32, so no modulo
  // bias) = 60 bits of entropy. Displayed as AUR-XXXX-XXXX-XXXX.
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const chars = Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]);
  return `AUR-${chars.slice(0, 4).join("")}-${chars.slice(4, 8).join("")}-${chars.slice(8).join("")}`;
}

function configValue(c: Context<AppEnv>, key: string): Promise<string | null> {
  return c.env.DB.prepare("SELECT value FROM aip_config WHERE key = ?")
    .bind(key)
    .first<{ value: string }>()
    .then((row) => row?.value ?? null);
}

/* ------------------------------------------------------------------ */
/* Security headers                                                    */
/* ------------------------------------------------------------------ */

admin.use("*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  c.header("X-Frame-Options", "DENY");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "no-referrer");
  c.header(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  );
  // Same-origin enforcement for state-changing requests (on top of the
  // SameSite=Strict session cookie). Modern browsers send Sec-Fetch-Site on
  // every request; note that `Referrer-Policy: no-referrer` makes Chrome send
  // `Origin: null` on same-origin form posts, so the Origin comparison is only
  // the fallback when Sec-Fetch-Site is absent.
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    const site = c.req.header("sec-fetch-site");
    if (site) {
      if (site !== "same-origin" && site !== "none") {
        return c.text("cross-site request rejected", 403);
      }
    } else {
      const origin = c.req.header("origin");
      if (origin && origin !== "null") {
        let sameOrigin = false;
        try {
          sameOrigin = new URL(origin).origin === new URL(c.req.url).origin;
        } catch {
          sameOrigin = false;
        }
        if (!sameOrigin) return c.text("cross-origin request rejected", 403);
      }
    }
  }
  await next();
});

/* ------------------------------------------------------------------ */
/* Login / logout                                                      */
/* ------------------------------------------------------------------ */

function loginPage(flash: ReturnType<typeof flashFrom>, message?: string): string {
  return layout({
    title: "Sign in",
    flash: flash ?? (message ? { kind: "err", text: message } : null),
    body: `<div class="panel login">
  <h1>Aurora admin</h1>
  <form method="post" action="/admin/login">
    <label for="email">Email</label>
    <input id="email" name="email" type="email" autocomplete="username" required>
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required>
    <button class="primary" type="submit">Sign in</button>
  </form>
  <p class="hint">Only accounts with the <b>admin</b> or <b>moderator</b> role can sign in.
  The first account created on a fresh install is the admin.</p>
</div>`,
  });
}

admin.get("/", async (c) => {
  const user = await currentUser(c);
  if (user) return c.redirect("/admin/dashboard", 302);
  return c.html(loginPage(flashFrom(new URL(c.req.url))));
});

admin.get("/login", async (c) => {
  const user = await currentUser(c);
  if (user) return c.redirect("/admin/dashboard", 302);
  return c.html(loginPage(flashFrom(new URL(c.req.url))));
});

admin.post("/login", async (c) => {
  const ip = c.req.header("cf-connecting-ip") ?? "local";
  const attemptKey = `admin-login:${ip}`;
  const attempts = Number((await c.env.KV.get(attemptKey)) ?? "0");
  if (attempts >= 10) {
    return c.html(loginPage(null, "Too many attempts, try again in 15 minutes."), 429);
  }

  const body = await form(c);
  const email = normalizeEmail(body.email);
  if (!email || typeof body.password !== "string" || body.password.length === 0) {
    return c.redirect("/admin/login?msg=Email+and+password+required&kind=err", 303);
  }

  const row = await c.env.DB.prepare(
    `SELECT id, email, handle, password_hash, role, banned_at
     FROM aip_users WHERE email = ?`,
  )
    .bind(email)
    .first<{
      id: string;
      email: string;
      handle: string;
      password_hash: string;
      role: string;
      banned_at: number | null;
    }>();

  const passwordOk = row ? await verifyPassword(body.password, row.password_hash) : false;
  if (!row || !passwordOk) {
    await c.env.KV.put(attemptKey, String(attempts + 1), { expirationTtl: 900 });
    return c.redirect("/admin/login?msg=Invalid+credentials&kind=err", 303);
  }
  if (row.banned_at) {
    return c.redirect("/admin/login?msg=Account+suspended&kind=err", 303);
  }
  if (row.role !== "admin" && row.role !== "moderator") {
    return c.redirect("/admin/login?msg=This+account+is+not+staff&kind=err", 303);
  }

  await c.env.KV.delete(attemptKey);
  const now = nowSec();
  await c.env.DB.prepare("DELETE FROM aip_admin_sessions WHERE expires_at <= ?")
    .bind(now)
    .run();

  const token = randomHex(32);
  const tokenHash = await sha256Hex(token);
  await c.env.DB.prepare(
    `INSERT INTO aip_admin_sessions
       (id, user_id, token_hash, expires_at, created_at, last_seen_at, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      ulid(),
      row.id,
      tokenHash,
      now + SESSION_TTL_SECONDS,
      now,
      now,
      (c.req.header("user-agent") ?? "").slice(0, 300),
    )
    .run();

  setCookie(c, COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "Strict",
    secure: new URL(c.req.url).protocol === "https:",
    path: "/admin",
    maxAge: SESSION_TTL_SECONDS,
  });
  return c.redirect("/admin/dashboard", 303);
});

admin.post("/logout", async (c) => {
  const token = getCookie(c, COOKIE_NAME);
  if (token) {
    await c.env.DB.prepare("DELETE FROM aip_admin_sessions WHERE token_hash = ?")
      .bind(await sha256Hex(token))
      .run();
  }
  deleteCookie(c, COOKIE_NAME, { path: "/admin" });
  return c.redirect("/admin/login?msg=Signed+out&kind=ok", 303);
});

/* ------------------------------------------------------------------ */
/* Dashboard                                                           */
/* ------------------------------------------------------------------ */

interface Stats {
  users: number;
  users_7d: number;
  banned: number;
  invites_open: number;
  waitlist_pending: number;
  apps: number;
  posts: number;
  posts_24h: number;
  events_24h: number;
}

admin.get("/dashboard", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.redirect("/admin/login", 302);

  const now = nowSec();
  const weekAgo = now - 7 * 24 * 60 * 60;
  const dayAgo = now - 24 * 60 * 60;
  const stats = await c.env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM aip_users) AS users,
       (SELECT COUNT(*) FROM aip_users WHERE created_at > ?) AS users_7d,
       (SELECT COUNT(*) FROM aip_users WHERE banned_at IS NOT NULL) AS banned,
       (SELECT COUNT(*) FROM aip_invites
         WHERE revoked_at IS NULL AND uses < max_uses
           AND (expires_at IS NULL OR expires_at > ?)) AS invites_open,
       (SELECT COUNT(*) FROM aos_waitlist WHERE status = 'pending') AS waitlist_pending,
       (SELECT COUNT(*) FROM aas_apps WHERE status = 'published') AS apps,
       (SELECT COUNT(*) FROM ass_posts WHERE deleted_at IS NULL) AS posts,
       (SELECT COUNT(*) FROM ass_posts WHERE deleted_at IS NULL AND created_at > ?) AS posts_24h,
       (SELECT COUNT(*) FROM aip_telemetry WHERE created_at > ?) AS events_24h`,
  )
    .bind(weekAgo, now, dayAgo, dayAgo)
    .first<Stats>();

  const registrationMode = (await configValue(c, "registration_mode")) ?? "invite";
  const { results: recent } = await c.env.DB.prepare(
    `SELECT a.action, a.target, a.detail, a.created_at, u.handle AS actor_handle
     FROM aip_audit a LEFT JOIN aip_users u ON u.id = a.actor_id
     ORDER BY a.id DESC LIMIT 10`,
  ).all<{
    action: string;
    target: string | null;
    detail: string | null;
    created_at: number;
    actor_handle: string | null;
  }>();

  const stat = (label: string, value: number) =>
    `<div class="stat"><b>${value}</b><span>${escapeHtml(label)}</span></div>`;

  const requestUrl = new URL(c.req.url);
  const host = requestUrl.hostname;
  const baseDomain = host.startsWith("api.") ? host.slice(4) : host;
  const serviceOrigin = (prefix: string) =>
    `${requestUrl.protocol}//${prefix}.${baseDomain}`;
  const services: Array<[string, string]> = [
    ["Messaging (AMS)", `${serviceOrigin("msg")}/healthz`],
    ["Media (AMS)", `${serviceOrigin("media")}/healthz`],
    ["MLS keys", `${serviceOrigin("mls")}/healthz`],
    ["Sync (ASY)", `${serviceOrigin("sync")}/healthz`],
  ];

  const body = `<h1>Dashboard</h1>
<div class="grid">
  ${stat("users", stats?.users ?? 0)}
  ${stat("new (7d)", stats?.users_7d ?? 0)}
  ${stat("banned", stats?.banned ?? 0)}
  ${stat("open invites", stats?.invites_open ?? 0)}
  ${stat("waitlist pending", stats?.waitlist_pending ?? 0)}
  ${stat("published apps", stats?.apps ?? 0)}
  ${stat("posts", stats?.posts ?? 0)}
  ${stat("posts (24h)", stats?.posts_24h ?? 0)}
  ${stat("events (24h)", stats?.events_24h ?? 0)}
</div>
<div class="panel" style="margin-top:20px">
  <b>Registration mode:</b> <code>${escapeHtml(registrationMode)}</code>
  <span class="muted">· change it in <a href="/admin/settings">Settings</a></span>
</div>
<h2>Service health</h2>
<div class="panel"><ul style="margin:0;padding-left:18px">
${services
  .map(
    ([label, url]) =>
      `<li><a href="${url}" target="_blank" rel="noreferrer">${escapeHtml(label)}</a></li>`,
  )
  .join("")}
</ul></div>
<h2>Recent admin actions</h2>
${
  recent.length === 0
    ? `<div class="panel muted">No admin actions yet.</div>`
    : `<table><thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Target</th><th>Detail</th></tr></thead><tbody>
${recent
  .map(
    (row) =>
      `<tr><td>${formatTime(row.created_at)}</td><td>${escapeHtml(row.actor_handle ?? "—")}</td><td><code>${escapeHtml(row.action)}</code></td><td>${escapeHtml(row.target ?? "—")}</td><td>${escapeHtml(row.detail ?? "")}</td></tr>`,
  )
  .join("")}
</tbody></table>`
}`;

  return c.html(layout({ title: "Dashboard", user, active: "/admin/dashboard", flash: flashFrom(new URL(c.req.url)), body }));
});

/* ------------------------------------------------------------------ */
/* Users                                                               */
/* ------------------------------------------------------------------ */

interface UserListRow {
  id: string;
  email: string;
  handle: string;
  display_name: string | null;
  role: string;
  tier: string;
  banned_at: number | null;
  ban_reason: string | null;
  created_at: number;
}

admin.get("/users", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.redirect("/admin/login", 302);

  const q = (c.req.query("q") ?? "").trim().slice(0, 64);
  const page = pageOf(c);
  const where = q
    ? "WHERE (u.email LIKE ? OR u.handle LIKE ? OR u.display_name LIKE ?)"
    : "";
  const binds = q ? [`%${q}%`, `%${q}%`, `%${q}%`] : [];

  const total = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n FROM aip_users u ${where}`,
  )
    .bind(...binds)
    .first<{ n: number }>();
  const { results } = await c.env.DB.prepare(
    `SELECT u.id, u.email, u.handle, u.display_name, u.role, u.tier, u.banned_at,
            u.ban_reason, u.created_at
     FROM aip_users u ${where}
     ORDER BY u.created_at DESC LIMIT ? OFFSET ?`,
  )
    .bind(...binds, PAGE_SIZE, (page - 1) * PAGE_SIZE)
    .all<UserListRow>();

  const rows = results
    .map((row) => {
      const self = row.id === user.id;
      const banned = Boolean(row.banned_at);
      const roleForm = isAdmin(user)
        ? `<form class="inline" method="post" action="/admin/users/${escapeHtml(row.id)}/role">
             <select name="role"${self ? " disabled" : ""}>
               ${["user", "moderator", "admin"]
                 .map(
                   (role) =>
                     `<option value="${role}"${role === row.role ? " selected" : ""}>${role}</option>`,
                 )
                 .join("")}
             </select>
             <button${self ? " disabled" : ""}>Set</button>
           </form>`
        : `<span class="badge${row.role === "admin" ? " admin" : ""}">${escapeHtml(row.role)}</span>`;
      const tierForm = isAdmin(user)
        ? `<form class="inline" method="post" action="/admin/users/${escapeHtml(row.id)}/tier">
             <select name="tier">
               ${["free", "gold"]
                 .map(
                   (tier) =>
                     `<option value="${tier}"${tier === (row.tier ?? "free") ? " selected" : ""}>${tier}</option>`,
                 )
                 .join("")}
             </select><button>Set</button>
           </form>`
        : `<span class="badge${row.tier === "gold" ? " admin" : ""}">${escapeHtml(row.tier ?? "free")}</span>`;
      const banForm = self
        ? ""
        : banned
          ? `<form class="inline" method="post" action="/admin/users/${escapeHtml(row.id)}/ban">
               <input type="hidden" name="action" value="unban">
               <button>Unban</button>
             </form>`
          : `<form class="inline" method="post" action="/admin/users/${escapeHtml(row.id)}/ban">
               <input type="text" name="reason" placeholder="reason" size="10">
               <button class="danger">Ban</button>
             </form>`;
      return `<tr>
  <td><b>${escapeHtml(row.handle)}</b><br><span class="muted">${escapeHtml(row.email)}</span>
      ${row.display_name ? `<br><span class="muted">${escapeHtml(row.display_name)}</span>` : ""}</td>
  <td>${roleForm}</td>
  <td>${tierForm}</td>
  <td>${banned ? `<span class="badge banned">banned</span><br><span class="muted">${escapeHtml(row.ban_reason ?? "")}</span>` : `<span class="badge">active</span>`}</td>
  <td>${formatTime(row.created_at)}</td>
  <td>
    ${banForm}
    <form class="inline" method="post" action="/admin/users/${escapeHtml(row.id)}/revoke">
      <button>Sign out</button>
    </form>
  </td>
</tr>`;
    })
    .join("");

  const body = `<h1>Users</h1>
<form method="get" action="/admin/users" class="inline">
  <input type="text" name="q" value="${escapeHtml(q)}" placeholder="search email, handle, name">
  <button>Search</button>
  ${q ? `<a href="/admin/users">clear</a>` : ""}
</form>
<p class="muted">${total?.n ?? 0} accounts</p>
${
  results.length === 0
    ? `<div class="panel muted">No users match.</div>`
    : `<table><thead><tr><th>User</th><th>Role</th><th>Tier</th><th>Status</th><th>Created</th><th>Actions</th></tr></thead><tbody>${rows}</tbody></table>`
}
${pager("/admin/users", page, PAGE_SIZE, total?.n ?? 0, q ? { q } : {})}`;

  return c.html(layout({ title: "Users", user, active: "/admin/users", flash: flashFrom(new URL(c.req.url)), body }));
});

admin.post("/users/:id/role", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.redirect("/admin/login", 302);
  if (!isAdmin(user)) return back(c, "/admin/users", "Only admins can change roles", "err");

  const target = c.req.param("id");
  if (target === user.id) return back(c, "/admin/users", "You cannot change your own role", "err");

  const body = await form(c);
  const role = body.role ?? "";
  if (!ROLES.has(role)) return back(c, "/admin/users", "Invalid role", "err");

  const result = await c.env.DB.prepare(
    "UPDATE aip_users SET role = ?, updated_at = ? WHERE id = ?",
  )
    .bind(role, nowSec(), target)
    .run();
  if (!result.meta.changes) return back(c, "/admin/users", "User not found", "err");
  await audit(c, user, "user.role", target, role);
  return back(c, "/admin/users", `Role set to ${role}`);
});

admin.post("/users/:id/tier", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.redirect("/admin/login", 302);
  if (!isAdmin(user)) return back(c, "/admin/users", "Only admins can change tiers", "err");

  const body = await form(c);
  const tier = body.tier ?? "";
  if (tier !== "free" && tier !== "gold") {
    return back(c, "/admin/users", "Invalid tier", "err");
  }
  const result = await c.env.DB.prepare(
    "UPDATE aip_users SET tier = ?, updated_at = ? WHERE id = ?",
  )
    .bind(tier, nowSec(), c.req.param("id"))
    .run();
  if (!result.meta.changes) return back(c, "/admin/users", "User not found", "err");
  await audit(c, user, "user.tier", c.req.param("id"), tier);
  return back(c, "/admin/users", `Tier set to ${tier}`);
});

admin.post("/users/:id/ban", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.redirect("/admin/login", 302);
  if (!isAdmin(user) && user.role !== "moderator") {
    return back(c, "/admin/users", "Not allowed", "err");
  }

  const target = c.req.param("id");
  if (target === user.id) return back(c, "/admin/users", "You cannot ban yourself", "err");

  const body = await form(c);
  const now = nowSec();
  if (body.action === "unban") {
    const result = await c.env.DB.prepare(
      "UPDATE aip_users SET banned_at = NULL, ban_reason = NULL, updated_at = ? WHERE id = ?",
    )
      .bind(now, target)
      .run();
    if (!result.meta.changes) return back(c, "/admin/users", "User not found", "err");
    await c.env.KV.put(`acct:banned:${target}`, "0", { expirationTtl: 60 });
    await audit(c, user, "user.unban", target, null);
    return back(c, "/admin/users", "User unbanned");
  }

  const reason = (body.reason ?? "").trim().slice(0, 200) || "no reason given";
  const result = await c.env.DB.prepare(
    "UPDATE aip_users SET banned_at = ?, ban_reason = ?, updated_at = ? WHERE id = ?",
  )
    .bind(now, reason, now, target)
    .run();
  if (!result.meta.changes) return back(c, "/admin/users", "User not found", "err");

  await c.env.DB.prepare(
    "UPDATE aip_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
  )
    .bind(now, target)
    .run();
  await c.env.DB.prepare("DELETE FROM aip_admin_sessions WHERE user_id = ?")
    .bind(target)
    .run();
  await c.env.KV.put(`acct:banned:${target}`, "1", { expirationTtl: 60 });
  await audit(c, user, "user.ban", target, reason);
  return back(c, "/admin/users", "User banned and signed out");
});

admin.post("/users/:id/revoke", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.redirect("/admin/login", 302);

  const target = c.req.param("id");
  const now = nowSec();
  await c.env.DB.prepare(
    "UPDATE aip_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
  )
    .bind(now, target)
    .run();
  if (target !== user.id) {
    await c.env.DB.prepare("DELETE FROM aip_admin_sessions WHERE user_id = ?")
      .bind(target)
      .run();
  }
  await audit(c, user, "user.revoke", target, null);
  return back(c, "/admin/users", "Sessions revoked");
});

/* ------------------------------------------------------------------ */
/* Invites                                                             */
/* ------------------------------------------------------------------ */

admin.get("/invites", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.redirect("/admin/login", 302);
  if (!isAdmin(user)) return c.redirect("/admin/dashboard", 302);

  const now = nowSec();
  const { results } = await c.env.DB.prepare(
    `SELECT i.code, i.note, i.max_uses, i.uses, i.expires_at, i.revoked_at,
            i.created_at, u.handle AS creator
     FROM aip_invites i LEFT JOIN aip_users u ON u.id = i.created_by
     ORDER BY i.created_at DESC LIMIT 100`,
  ).all<{
    code: string;
    note: string | null;
    max_uses: number;
    uses: number;
    expires_at: number | null;
    revoked_at: number | null;
    created_at: number;
    creator: string | null;
  }>();

  const rows = results
    .map((row) => {
      const expired = row.expires_at !== null && row.expires_at <= now;
      const exhausted = row.uses >= row.max_uses;
      const state = row.revoked_at
        ? `<span class="badge banned">revoked</span>`
        : expired
          ? `<span class="badge">expired</span>`
          : exhausted
            ? `<span class="badge">used up</span>`
            : `<span class="badge">open</span>`;
      return `<tr>
  <td><code>${escapeHtml(row.code)}</code></td>
  <td>${row.uses} / ${row.max_uses}</td>
  <td>${state}</td>
  <td>${row.expires_at ? formatTime(row.expires_at) : "never"}</td>
  <td>${escapeHtml(row.creator ?? "—")}</td>
  <td>${escapeHtml(row.note ?? "")}</td>
  <td>${
    row.revoked_at
      ? ""
      : `<form class="inline" method="post" action="/admin/invites/${escapeHtml(row.code)}/revoke">
           <button class="danger">Revoke</button>
         </form>`
  }</td>
</tr>`;
    })
    .join("");

  const body = `<h1>Invites</h1>
<div class="panel">
  <h2 style="margin-top:0">Create invite codes</h2>
  <form method="post" action="/admin/invites">
    <label class="muted">How many</label>
    <input type="text" name="count" value="1" size="3">
    <label class="muted">Max uses each</label>
    <input type="text" name="max_uses" value="1" size="3">
    <label class="muted">Expires in days (0 = never)</label>
    <input type="text" name="expires_days" value="0" size="3">
    <label class="muted">Note</label>
    <input type="text" name="note" placeholder="e.g. for Nova" size="20">
    <button class="primary">Create</button>
  </form>
  <p class="hint">Registration must be in <code>invite</code> mode (Settings) for these to be required.</p>
</div>
${
  results.length === 0
    ? `<div class="panel muted">No invites yet.</div>`
    : `<table><thead><tr><th>Code</th><th>Uses</th><th>State</th><th>Expires</th><th>Creator</th><th>Note</th><th></th></tr></thead><tbody>${rows}</tbody></table>`
}`;

  return c.html(layout({ title: "Invites", user, active: "/admin/invites", flash: flashFrom(new URL(c.req.url)), body }));
});

admin.post("/invites", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.redirect("/admin/login", 302);
  if (!isAdmin(user)) return back(c, "/admin/invites", "Only admins can create invites", "err");

  const body = await form(c);
  const count = Math.min(Math.max(Number.parseInt(body.count ?? "1", 10) || 1, 1), 20);
  const maxUses = Math.min(Math.max(Number.parseInt(body.max_uses ?? "1", 10) || 1, 1), 1000);
  const expiresDays = Math.min(
    Math.max(Number.parseInt(body.expires_days ?? "0", 10) || 0, 0),
    365,
  );
  const note = (body.note ?? "").trim().slice(0, 200) || null;
  const now = nowSec();
  const expiresAt = expiresDays > 0 ? now + expiresDays * 24 * 60 * 60 : null;

  for (let i = 0; i < count; i++) {
    await c.env.DB.prepare(
      `INSERT INTO aip_invites
         (code, created_by, note, max_uses, uses, expires_at, created_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
    )
      .bind(randomCode(), user.id, note, maxUses, expiresAt, now)
      .run();
  }
  await audit(c, user, "invite.create", null, `${count} × ${maxUses} uses`);
  return back(c, "/admin/invites", `Created ${count} invite${count === 1 ? "" : "s"}`);
});

admin.post("/invites/:code/revoke", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.redirect("/admin/login", 302);
  if (!isAdmin(user)) return back(c, "/admin/invites", "Only admins can revoke invites", "err");

  const code = c.req.param("code").toUpperCase();
  const result = await c.env.DB.prepare(
    "UPDATE aip_invites SET revoked_at = ? WHERE code = ? AND revoked_at IS NULL",
  )
    .bind(nowSec(), code)
    .run();
  if (!result.meta.changes) return back(c, "/admin/invites", "Invite not found", "err");
  await audit(c, user, "invite.revoke", code, null);
  return back(c, "/admin/invites", "Invite revoked");
});

/* ------------------------------------------------------------------ */
/* Waitlist                                                            */
/* ------------------------------------------------------------------ */

interface WaitlistRow {
  id: string;
  email: string;
  minecraft_name: string | null;
  note: string | null;
  status: string;
  invite_code: string | null;
  created_at: number;
  reviewed_at: number | null;
}

admin.get("/waitlist", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.redirect("/admin/login", 302);
  if (!isAdmin(user)) return c.redirect("/admin/dashboard", 302);

  const statusRaw = c.req.query("status") ?? "pending";
  const status = ["pending", "approved", "rejected", "all"].includes(statusRaw)
    ? statusRaw
    : "pending";
  const where = status === "all" ? "" : "WHERE status = ?";
  const binds = status === "all" ? [] : [status];
  const { results } = await c.env.DB.prepare(
    `SELECT id, email, minecraft_name, note, status, invite_code, created_at, reviewed_at
     FROM aos_waitlist ${where} ORDER BY created_at DESC LIMIT 200`,
  )
    .bind(...binds)
    .all<WaitlistRow>();

  const rows = results
    .map((row) => {
      const badgeClass =
        row.status === "approved" ? ' class="badge admin"' : row.status === "rejected" ? ' class="badge banned"' : ' class="badge"';
      const pending = row.status !== "approved";
      return `<tr>
  <td><b>${escapeHtml(row.email)}</b></td>
  <td>${escapeHtml(row.minecraft_name ?? "—")}</td>
  <td class="pre">${escapeHtml(row.note ?? "")}</td>
  <td>${formatTime(row.created_at)}</td>
  <td><span${badgeClass}>${escapeHtml(row.status)}</span>
      ${row.invite_code ? `<br><code>${escapeHtml(row.invite_code)}</code>` : ""}</td>
  <td>
    ${
      pending
        ? `<form class="inline" method="post" action="/admin/waitlist/${escapeHtml(row.id)}/approve">
             <button class="primary">Approve &amp; create invite</button>
           </form>`
        : ""
    }
    ${
      row.status !== "rejected"
        ? `<form class="inline" method="post" action="/admin/waitlist/${escapeHtml(row.id)}/reject">
             <button class="danger">Reject</button>
           </form>`
        : ""
    }
  </td>
</tr>`;
    })
    .join("");

  const filters = ["pending", "approved", "rejected", "all"]
    .map(
      (value) =>
        `<a href="/admin/waitlist?status=${value}"${value === status ? ' style="font-weight:600"' : ""}>${value}</a>`,
    )
    .join(" · ");

  const body = `<h1>Waitlist</h1>
<p class="muted">${filters}</p>
<p class="muted">Approving an entry creates a single-use invite code. Send it to the
applicant; they redeem it on registration (<code>POST /v1/aip/auth/register</code>
with <code>invite_code</code>).</p>
${
  results.length === 0
    ? `<div class="panel muted">No waitlist entries.</div>`
    : `<table><thead><tr><th>Email</th><th>Minecraft</th><th>Note</th><th>Submitted</th><th>Status / code</th><th>Actions</th></tr></thead><tbody>${rows}</tbody></table>`
}`;

  return c.html(layout({ title: "Waitlist", user, active: "/admin/waitlist", flash: flashFrom(new URL(c.req.url)), body }));
});

admin.post("/waitlist/:id/approve", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.redirect("/admin/login", 302);
  if (!isAdmin(user)) return back(c, "/admin/waitlist", "Only admins can approve waitlist entries", "err");

  const id = c.req.param("id");
  const row = await c.env.DB.prepare(
    "SELECT id, email, invite_code FROM aos_waitlist WHERE id = ?",
  )
    .bind(id)
    .first<{ id: string; email: string; invite_code: string | null }>();
  if (!row) return back(c, "/admin/waitlist", "Waitlist entry not found", "err");
  if (row.invite_code) {
    return back(c, "/admin/waitlist?status=all", `Already approved — code ${row.invite_code}`, "ok");
  }

  const code = randomCode();
  const now = nowSec();
  await c.env.DB.prepare(
    `INSERT INTO aip_invites (code, created_by, note, max_uses, uses, expires_at, created_at)
     VALUES (?, ?, ?, 1, 0, NULL, ?)`,
  )
    .bind(code, user.id, `waitlist: ${row.email}`.slice(0, 200), now)
    .run();
  await c.env.DB.prepare(
    `UPDATE aos_waitlist
     SET status = 'approved', invite_code = ?, reviewed_at = ?, reviewed_by = ?
     WHERE id = ?`,
  )
    .bind(code, now, user.id, id)
    .run();
  await audit(c, user, "waitlist.approve", row.email, code);
  return back(c, "/admin/waitlist?status=approved", `Approved ${row.email} — invite code ${code}`);
});

admin.post("/waitlist/:id/reject", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.redirect("/admin/login", 302);
  if (!isAdmin(user)) return back(c, "/admin/waitlist", "Only admins can reject waitlist entries", "err");

  const id = c.req.param("id");
  const row = await c.env.DB.prepare(
    "SELECT id, email, invite_code FROM aos_waitlist WHERE id = ?",
  )
    .bind(id)
    .first<{ id: string; email: string; invite_code: string | null }>();
  if (!row) return back(c, "/admin/waitlist", "Waitlist entry not found", "err");
  if (row.invite_code) {
    return back(c, "/admin/waitlist", "Already approved — revoke the invite in Invites instead", "err");
  }

  await c.env.DB.prepare(
    "UPDATE aos_waitlist SET status = 'rejected', reviewed_at = ?, reviewed_by = ? WHERE id = ?",
  )
    .bind(nowSec(), user.id, id)
    .run();
  await audit(c, user, "waitlist.reject", row.email, null);
  return back(c, "/admin/waitlist", `Rejected ${row.email}`);
});

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

admin.get("/settings", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.redirect("/admin/login", 302);
  if (!isAdmin(user)) return c.redirect("/admin/dashboard", 302);

  const config: Record<string, string> = {};
  const { results } = await c.env.DB.prepare("SELECT key, value FROM aip_config").all<{
    key: string;
    value: string;
  }>();
  for (const row of results) config[row.key] = row.value;

  const mode = config.registration_mode ?? "invite";
  const body = `<h1>Settings</h1>
<div class="panel">
  <form method="post" action="/admin/settings">
    <label class="muted">Registration</label><br>
    <select name="registration_mode">
      ${["closed", "invite", "open"]
        .map(
          (value) =>
            `<option value="${value}"${value === mode ? " selected" : ""}>${value}</option>`,
        )
        .join("")}
    </select>
    <p class="hint"><code>closed</code> = no new accounts · <code>invite</code> = invite code required ·
    <code>open</code> = anyone can register</p>

    <label class="muted">Features</label><br>
    <label><input type="checkbox" name="social_enabled"${config.social_enabled !== "false" ? " checked" : ""}> Social (ASS)</label><br>
    <label><input type="checkbox" name="telemetry_enabled"${config.telemetry_enabled !== "false" ? " checked" : ""}> Telemetry</label>

    <p><label class="muted">Minimum supported client version</label><br>
    <input type="text" name="min_supported_version" value="${escapeHtml(config.min_supported_version ?? "1.0.0")}"></p>

    <button class="primary">Save</button>
  </form>
</div>
<div class="panel">
  <b>Environment</b>
  <p class="muted">JWT issuer <code>${escapeHtml(c.env.JWT_ISSUER ?? "aurora")}</code> ·
  environment <code>${escapeHtml(c.env.ENVIRONMENT ?? "unknown")}</code></p>
</div>`;

  return c.html(layout({ title: "Settings", user, active: "/admin/settings", flash: flashFrom(new URL(c.req.url)), body }));
});

admin.post("/settings", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.redirect("/admin/login", 302);
  if (!isAdmin(user)) return back(c, "/admin/settings", "Only admins can change settings", "err");

  const body = await form(c);
  const mode = body.registration_mode ?? "invite";
  if (!REGISTRATION_MODES.has(mode)) {
    return back(c, "/admin/settings", "Invalid registration mode", "err");
  }
  const currentVersion = (await configValue(c, "min_supported_version")) ?? "1.0.0";
  const minVersion =
    body.min_supported_version === undefined
      ? currentVersion
      : (body.min_supported_version.trim().slice(0, 32) || "1.0.0");

  const updates: Array<[string, string]> = [
    ["registration_mode", mode],
    ["social_enabled", body.social_enabled === "on" ? "true" : "false"],
    ["telemetry_enabled", body.telemetry_enabled === "on" ? "true" : "false"],
    ["min_supported_version", minVersion],
  ];
  const now = nowSec();
  for (const [key, value] of updates) {
    await c.env.DB.prepare(
      `INSERT INTO aip_config (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
      .bind(key, value, now)
      .run();
  }
  await audit(c, user, "settings.update", null, `mode=${mode}`);
  return back(c, "/admin/settings", "Settings saved");
});

/* ------------------------------------------------------------------ */
/* Apps (AAS moderation)                                               */
/* ------------------------------------------------------------------ */

interface AdminAppRow {
  id: string;
  name: string;
  package_name: string;
  status: string;
  updated_at: number;
  developer_handle: string | null;
  versions: number;
}

admin.get("/apps", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.redirect("/admin/login", 302);

  const statusRaw = c.req.query("status") ?? "all";
  const status = APP_STATUSES.has(statusRaw) ? statusRaw : "all";
  const q = (c.req.query("q") ?? "").trim().slice(0, 64);
  const page = pageOf(c);

  const clauses: string[] = [];
  const binds: unknown[] = [];
  if (status !== "all") {
    clauses.push("a.status = ?");
    binds.push(status);
  }
  if (q) {
    clauses.push("(a.name LIKE ? OR a.package_name LIKE ?)");
    binds.push(`%${q}%`, `%${q}%`);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";

  const total = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n FROM aas_apps a ${where}`,
  )
    .bind(...binds)
    .first<{ n: number }>();
  const { results } = await c.env.DB.prepare(
    `SELECT a.id, a.name, a.package_name, a.status, a.updated_at,
            u.handle AS developer_handle,
            (SELECT COUNT(*) FROM aas_versions v WHERE v.app_id = a.id) AS versions
     FROM aas_apps a LEFT JOIN aip_users u ON u.id = a.developer_id
     ${where} ORDER BY a.updated_at DESC LIMIT ? OFFSET ?`,
  )
    .bind(...binds, PAGE_SIZE, (page - 1) * PAGE_SIZE)
    .all<AdminAppRow>();

  const rows = results
    .map(
      (row) => `<tr>
  <td><b>${escapeHtml(row.name)}</b><br><code>${escapeHtml(row.package_name)}</code></td>
  <td>${escapeHtml(row.developer_handle ?? "—")}</td>
  <td>${row.versions}</td>
  <td><span class="badge">${escapeHtml(row.status)}</span></td>
  <td>${formatTime(row.updated_at)}</td>
  <td><form class="inline" method="post" action="/admin/apps/${escapeHtml(row.id)}/status">
    <select name="status">
      ${["published", "draft", "unlisted"]
        .map(
          (value) =>
            `<option value="${value}"${value === row.status ? " selected" : ""}>${value}</option>`,
        )
        .join("")}
    </select><button>Set</button>
  </form></td>
</tr>`,
    )
    .join("");

  const filters = ["all", "published", "draft", "unlisted"]
    .map((value) => {
      const params = new URLSearchParams({ status: value, ...(q ? { q } : {}) });
      return `<a href="/admin/apps?${params.toString()}"${value === status ? ' style="font-weight:600"' : ""}>${value}</a>`;
    })
    .join(" · ");

  const body = `<h1>Apps</h1>
<p class="muted">${filters}</p>
<form method="get" action="/admin/apps" class="inline">
  <input type="hidden" name="status" value="${escapeHtml(status)}">
  <input type="text" name="q" value="${escapeHtml(q)}" placeholder="search name or package">
  <button>Search</button>
</form>
<p class="muted">${total?.n ?? 0} apps</p>
${
  results.length === 0
    ? `<div class="panel muted">No apps match.</div>`
    : `<table><thead><tr><th>App</th><th>Developer</th><th>Versions</th><th>Status</th><th>Updated</th><th>Set status</th></tr></thead><tbody>${rows}</tbody></table>`
}
${pager("/admin/apps", page, PAGE_SIZE, total?.n ?? 0, { status, ...(q ? { q } : {}) })}`;

  return c.html(layout({ title: "Apps", user, active: "/admin/apps", flash: flashFrom(new URL(c.req.url)), body }));
});

admin.post("/apps/:id/status", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.redirect("/admin/login", 302);

  const body = await form(c);
  const status = body.status ?? "";
  if (!APP_STATUSES.has(status)) return back(c, "/admin/apps", "Invalid status", "err");

  const result = await c.env.DB.prepare(
    "UPDATE aas_apps SET status = ?, updated_at = ? WHERE id = ?",
  )
    .bind(status, nowSec(), c.req.param("id"))
    .run();
  if (!result.meta.changes) return back(c, "/admin/apps", "App not found", "err");
  await audit(c, user, "app.status", c.req.param("id"), status);
  return back(c, "/admin/apps", `App set to ${status}`);
});

/* ------------------------------------------------------------------ */
/* Posts (ASS moderation)                                              */
/* ------------------------------------------------------------------ */

interface AdminPostRow {
  id: string;
  content: string;
  created_at: number;
  deleted_at: number | null;
  author_handle: string | null;
}

admin.get("/posts", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.redirect("/admin/login", 302);

  const page = pageOf(c);
  const total = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM ass_posts").first<{
    n: number;
  }>();
  const { results } = await c.env.DB.prepare(
    `SELECT p.id, p.content, p.created_at, p.deleted_at, u.handle AS author_handle
     FROM ass_posts p LEFT JOIN aip_users u ON u.id = p.author_id
     ORDER BY p.created_at DESC LIMIT ? OFFSET ?`,
  )
    .bind(PAGE_SIZE, (page - 1) * PAGE_SIZE)
    .all<AdminPostRow>();

  const rows = results
    .map(
      (row) => `<tr>
  <td>${escapeHtml(row.author_handle ?? "—")}</td>
  <td class="pre">${escapeHtml(row.content.length > 280 ? `${row.content.slice(0, 280)}…` : row.content)}</td>
  <td>${formatTime(row.created_at)}</td>
  <td>${row.deleted_at ? `<span class="badge banned">deleted</span>` : `<span class="badge">live</span>`}</td>
  <td>${
    row.deleted_at
      ? ""
      : `<form class="inline" method="post" action="/admin/posts/${escapeHtml(row.id)}/delete">
           <button class="danger">Delete</button>
         </form>`
  }</td>
</tr>`,
    )
    .join("");

  const body = `<h1>Posts</h1>
<p class="muted">${total?.n ?? 0} posts (including deleted)</p>
${
  results.length === 0
    ? `<div class="panel muted">No posts yet.</div>`
    : `<table><thead><tr><th>Author</th><th>Content</th><th>When</th><th>State</th><th></th></tr></thead><tbody>${rows}</tbody></table>`
}
${pager("/admin/posts", page, PAGE_SIZE, total?.n ?? 0)}`;

  return c.html(layout({ title: "Posts", user, active: "/admin/posts", flash: flashFrom(new URL(c.req.url)), body }));
});

admin.post("/posts/:id/delete", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.redirect("/admin/login", 302);

  const now = nowSec();
  const result = await c.env.DB.prepare(
    "UPDATE ass_posts SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
  )
    .bind(now, now, c.req.param("id"))
    .run();
  if (!result.meta.changes) return back(c, "/admin/posts", "Post not found", "err");
  await audit(c, user, "post.delete", c.req.param("id"), null);
  return back(c, "/admin/posts", "Post deleted");
});

/* ------------------------------------------------------------------ */
/* Audit log                                                           */
/* ------------------------------------------------------------------ */

admin.get("/audit", async (c) => {
  const user = await currentUser(c);
  if (!user) return c.redirect("/admin/login", 302);
  if (!isAdmin(user)) return c.redirect("/admin/dashboard", 302);

  const { results } = await c.env.DB.prepare(
    `SELECT a.id, a.action, a.target, a.detail, a.created_at, u.handle AS actor_handle
     FROM aip_audit a LEFT JOIN aip_users u ON u.id = a.actor_id
     ORDER BY a.id DESC LIMIT 200`,
  ).all<{
    id: number;
    action: string;
    target: string | null;
    detail: string | null;
    created_at: number;
    actor_handle: string | null;
  }>();

  const rows = results
    .map(
      (row) => `<tr>
  <td>${formatTime(row.created_at)}</td>
  <td>${escapeHtml(row.actor_handle ?? "—")}</td>
  <td><code>${escapeHtml(row.action)}</code></td>
  <td class="mono">${escapeHtml(row.target ?? "—")}</td>
  <td>${escapeHtml(row.detail ?? "")}</td>
</tr>`,
    )
    .join("");

  const body = `<h1>Audit log</h1>
${
  results.length === 0
    ? `<div class="panel muted">No entries yet.</div>`
    : `<table><thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Target</th><th>Detail</th></tr></thead><tbody>${rows}</tbody></table>`
}`;

  return c.html(layout({ title: "Audit", user, active: "/admin/audit", flash: flashFrom(new URL(c.req.url)), body }));
});
