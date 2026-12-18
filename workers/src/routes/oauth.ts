import { Hono } from "hono";
import type { Context } from "hono";
import {
  createAccessToken,
  hashPassword,
  randomHex,
  sha256Hex,
  verifyAccessToken,
  verifyPassword,
} from "../lib/auth";
import { nowSec } from "../lib/ids";
import { normalizeEmail, normalizeHandle } from "../lib/http";
import { authRequired } from "../middleware";
import { rateLimit } from "../lib/ratelimit";
import type { AppEnv } from "../types";

export const oauth = new Hono<AppEnv>();

const ALLOWED_SCOPES = new Set([
  "profile",
  "email",
  "messages:read",
  "sync:read",
  "push:send",
]);
const TICKET_TTL = 600;

function b64url(data: ArrayBuffer | Uint8Array): string {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  let binary = "";
  bytes.forEach((byte) => (binary += String.fromCharCode(byte)));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    if (char === "&") return "&amp;";
    if (char === "<") return "&lt;";
    if (char === ">") return "&gt;";
    if (char === '"') return "&quot;";
    return "&#39;";
  });
}

function providerConfig(
  provider: string,
  env: AppEnv["Bindings"],
  redirectUri: string,
): { clientId: string; secret: string; authorize: string; token: string; userinfo: string; scopes: string } | null {
  const ids: Record<string, [string | undefined, string | undefined, string, string, string, string]> = {
    discord: [
      env.DISCORD_CLIENT_ID,
      env.DISCORD_CLIENT_SECRET,
      "https://discord.com/oauth2/authorize",
      "https://discord.com/api/oauth2/token",
      "https://discord.com/api/users/@me",
      "identify email",
    ],
    github: [
      env.GITHUB_CLIENT_ID,
      env.GITHUB_CLIENT_SECRET,
      "https://github.com/login/oauth/authorize",
      "https://github.com/login/oauth/access_token",
      "https://api.github.com/user",
      "read:user user:email",
    ],
    google: [
      env.GOOGLE_CLIENT_ID,
      env.GOOGLE_CLIENT_SECRET,
      "https://accounts.google.com/o/oauth2/v2/auth",
      "https://oauth2.googleapis.com/token",
      "https://openidconnect.googleapis.com/v1/userinfo",
      "openid email profile",
    ],
  };
  const row = ids[provider];
  if (!row || !row[0] || !row[1]) return null;
  return {
    clientId: row[0],
    secret: row[1],
    authorize: row[2],
    token: row[3],
    userinfo: row[4],
    scopes: row[5],
  };
}

function redirectToFrontend(c: Context<AppEnv>, ticket: string): Response {
  const origin = c.req.header("origin") ?? new URL(c.req.url).origin;
  const frontend = origin.replace(/^https:\/\/api\./, "https://");
  return c.redirect(`${frontend}/oauth/finish?ticket=${encodeURIComponent(ticket)}`, 302);
}

async function issueSession(c: Context<AppEnv>, userId: string) {
  const sid = randomHex(16);
  const refresh = randomHex(32);
  const now = nowSec();
  await c.env.DB.prepare(
    `INSERT INTO aip_sessions (id, user_id, device_id, refresh_token_hash, expires_at, created_at)
     VALUES (?, ?, NULL, ?, ?, ?)`,
  )
    .bind(sid, userId, await sha256Hex(refresh), now + 30 * 24 * 60 * 60, now)
    .run();
  const user = await c.env.DB.prepare("SELECT role, tier FROM aip_users WHERE id = ?")
    .bind(userId)
    .first<{ role: string; tier: string }>();
  const access = await createAccessToken(
    c.env.JWT_SECRET,
    c.env.JWT_ISSUER ?? "aurora",
    userId,
    sid,
    user?.role ?? "user",
    user?.tier ?? "free",
  );
  return { access_token: access, refresh_token: refresh };
}

async function tokenFromRequest(c: Context<AppEnv>): Promise<string | null> {
  const queryToken = c.req.query("token");
  if (queryToken) return queryToken;
  const header = c.req.header("authorization");
  return header?.startsWith("Bearer ") ? header.slice(7) : null;
}

/* ------------------------------------------------------------------ */
/* Login with Discord / GitHub / Google                                */
/* ------------------------------------------------------------------ */

oauth.get("/aip/oauth/:provider/start", async (c) => {
  const provider = c.req.param("provider");
  const state = randomHex(16);
  const verifier = randomHex(32);
  const origin = new URL(c.req.url).origin;
  const redirectUri = `${origin}/v1/aip/oauth/${provider}/callback`;
  const config = providerConfig(provider, c.env, redirectUri);
  if (!config) return c.json({ error: "provider is not configured" }, 501);

  await c.env.KV.put(
    `oauth:state:${state}`,
    JSON.stringify({ provider, verifier, redirect: c.req.query("redirect") ?? "" }),
    { expirationTtl: 600 },
  );
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: config.scopes,
    state,
    code_challenge: b64url(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    ),
    code_challenge_method: "S256",
  });
  return c.redirect(`${config.authorize}?${params.toString()}`, 302);
});

oauth.get("/aip/oauth/:provider/callback", async (c) => {
  const provider = c.req.param("provider");
  const state = c.req.query("state") ?? "";
  const code = c.req.query("code") ?? "";
  const raw = await c.env.KV.get(`oauth:state:${state}`);
  if (!raw || !code) return c.json({ error: "invalid oauth callback" }, 400);
  await c.env.KV.delete(`oauth:state:${state}`);
  const parsed = JSON.parse(raw) as { provider: string; verifier: string };
  if (parsed.provider !== provider) return c.json({ error: "provider mismatch" }, 400);

  const origin = new URL(c.req.url).origin;
  const redirectUri = `${origin}/v1/aip/oauth/${provider}/callback`;
  const config = providerConfig(provider, c.env, redirectUri);
  if (!config) return c.json({ error: "provider is not configured" }, 501);

  const form = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.secret,
    code,
    grant_type: "authorization_code",
    redirect_uri: redirectUri,
    code_verifier: parsed.verifier,
  });
  const tokenResponse = await fetch(config.token, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: form.toString(),
  });
  if (!tokenResponse.ok) return c.json({ error: "token exchange failed" }, 502);
  const tokenData = (await tokenResponse.json()) as { access_token?: string };
  if (!tokenData.access_token) return c.json({ error: "no access token" }, 502);

  const profileResponse = await fetch(config.userinfo, {
    headers: { Authorization: `Bearer ${tokenData.access_token}`, Accept: "application/json" },
  });
  const profile = (await profileResponse.json()) as {
    id?: string;
    login?: string;
    sub?: string;
    email?: string;
  };
  const providerUserId = String(profile.id ?? profile.login ?? profile.sub ?? "");
  if (!providerUserId) return c.json({ error: "no provider identity" }, 502);
  let email = normalizeEmail(profile.email);

  if (provider === "github" && !email) {
    const emailsResponse = await fetch("https://api.github.com/user/emails", {
      headers: { Authorization: `Bearer ${tokenData.access_token}`, Accept: "application/json", "User-Agent": "aurora" },
    });
    if (emailsResponse.ok) {
      const emails = (await emailsResponse.json()) as Array<{ email: string; primary: boolean; verified: boolean }>;
      email = normalizeEmail(emails.find((row) => row.primary && row.verified)?.email);
    }
  }

  const identity = await c.env.DB.prepare(
    "SELECT user_id FROM aip_identities WHERE provider = ? AND provider_user_id = ?",
  )
    .bind(provider, providerUserId)
    .first<{ user_id: string }>();

  const ticket = randomHex(24);
  await c.env.DB.prepare(
    `INSERT INTO aip_oauth_pending (token, provider, provider_user_id, email, user_id, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      ticket,
      provider,
      providerUserId,
      email ?? null,
      identity?.user_id ?? null,
      nowSec(),
      nowSec() + TICKET_TTL,
    )
    .run();
  return redirectToFrontend(c, ticket);
});

oauth.post("/aip/oauth/ticket", async (c) => {
  const body = (await c.req.json()) as { ticket?: string };
  const ticket = body.ticket ?? "";
  const row = await c.env.DB.prepare(
    "SELECT * FROM aip_oauth_pending WHERE token = ? AND expires_at > ?",
  )
    .bind(ticket, nowSec())
    .first<{ provider: string; provider_user_id: string; email: string | null; user_id: string | null }>();
  if (!row) return c.json({ error: "invalid or expired ticket" }, 400);
  if (!row.user_id) {
    return c.json({ linked: false, provider: row.provider, email: row.email ?? null });
  }
  await c.env.DB.prepare("DELETE FROM aip_oauth_pending WHERE token = ?").bind(ticket).run();
  return c.json({ linked: true, ...(await issueSession(c, row.user_id)) });
});

oauth.post("/aip/oauth/link", async (c) => {
  const limited = await rateLimit(c, "oauth-link", 10, 600);
  if (limited) return limited;
  const body = (await c.req.json()) as {
    ticket?: string;
    mode?: string;
    email?: string;
    handle?: string;
    password?: string;
    invite_code?: string;
  };
  const ticket = body.ticket ?? "";
  const pending = await c.env.DB.prepare(
    "SELECT * FROM aip_oauth_pending WHERE token = ? AND expires_at > ?",
  )
    .bind(ticket, nowSec())
    .first<{ provider: string; provider_user_id: string; email: string | null }>();
  if (!pending) return c.json({ error: "invalid or expired ticket" }, 400);

  const email = normalizeEmail(body.email ?? pending.email);
  if (!email) return c.json({ error: "invalid email" }, 400);
  if (typeof body.password !== "string" || body.password.length < 8 || body.password.length > 128) {
    return c.json({ error: "password must be 8..128 characters" }, 400);
  }

  let userId: string | null = null;
  if (body.mode === "link") {
    const row = await c.env.DB.prepare(
      "SELECT id, password_hash FROM aip_users WHERE email = ?",
    )
      .bind(email)
      .first<{ id: string; password_hash: string }>();
    if (!row || !(await verifyPassword(body.password, row.password_hash))) {
      return c.json({ error: "invalid credentials" }, 403);
    }
    userId = row.id;
  } else {
    const invite = String(body.invite_code ?? "").trim().toUpperCase();
    const used = await c.env.DB.prepare(
      `UPDATE aip_invites SET uses = uses + 1
       WHERE code = ? AND revoked_at IS NULL AND uses < max_uses
         AND (expires_at IS NULL OR expires_at > ?)`,
    )
      .bind(invite, nowSec())
      .run();
    if (!used.meta.changes) return c.json({ error: "valid invite code required" }, 403);
    const handle = normalizeHandle(body.handle) ?? email.split("@")[0].replace(/[^a-z0-9_]/g, "_").slice(0, 24);
    userId = randomHex(12);
    try {
      await c.env.DB.prepare(
        `INSERT INTO aip_users (id, email, handle, display_name, password_hash, role, tier, email_verified, created_at, updated_at)
         VALUES (?, ?, ?, NULL, ?, 'user', 'free', 1, ?, ?)`,
      )
        .bind(userId, email, handle, await hashPassword(body.password), nowSec(), nowSec())
        .run();
    } catch {
      await c.env.DB.prepare("UPDATE aip_invites SET uses = uses - 1 WHERE code = ?").bind(invite).run();
      return c.json({ error: "email or handle already registered" }, 409);
    }
  }

  await c.env.DB.prepare(
    `INSERT INTO aip_identities (provider, provider_user_id, user_id, email, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(provider, provider_user_id) DO UPDATE SET user_id = excluded.user_id`,
  )
    .bind(pending.provider, pending.provider_user_id, userId, email, nowSec())
    .run();
  await c.env.DB.prepare("DELETE FROM aip_oauth_pending WHERE token = ?").bind(ticket).run();
  return c.json({ linked: true, ...(await issueSession(c, userId)) });
});

/* ------------------------------------------------------------------ */
/* Aurora as an OAuth provider                                         */
/* ------------------------------------------------------------------ */

oauth.post("/oauth/clients", authRequired, async (c) => {
  const body = (await c.req.json()) as { name?: string; redirect_uris?: string[]; scopes?: string[] };
  const name = (body.name ?? "").trim().slice(0, 80);
  const redirects = Array.isArray(body.redirect_uris)
    ? body.redirect_uris.map((value) => String(value).slice(0, 512)).slice(0, 10)
    : [];
  const scopes = Array.isArray(body.scopes)
    ? body.scopes.filter((scope) => ALLOWED_SCOPES.has(scope)).slice(0, 20)
    : [];
  if (!name || redirects.length === 0 || scopes.length === 0) {
    return c.json({ error: "name, redirect_uris and scopes are required" }, 400);
  }
  const clientId = randomHex(12);
  const secret = randomHex(32);
  await c.env.DB.prepare(
    `INSERT INTO aip_oauth_clients (client_id, owner_id, name, redirect_uris, scopes, secret_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(clientId, c.get("userId"), name, JSON.stringify(redirects), JSON.stringify(scopes), await sha256Hex(secret), nowSec())
    .run();
  return c.json({ client_id: clientId, client_secret: secret }, 201);
});

oauth.get("/oauth/clients", authRequired, async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT client_id, name, redirect_uris, scopes, created_at FROM aip_oauth_clients
     WHERE owner_id = ? ORDER BY created_at DESC`,
  )
    .bind(c.get("userId"))
    .all();
  return c.json({ clients: results });
});

oauth.get("/oauth/authorize", async (c) => {
  const clientId = c.req.query("client_id") ?? "";
  const redirectUri = c.req.query("redirect_uri") ?? "";
  const state = c.req.query("state") ?? "";
  const requested = (c.req.query("scope") ?? "profile").split(" ").filter(Boolean);
  const challenge = c.req.query("code_challenge") ?? "";
  const token = await tokenFromRequest(c);

  const client = await c.env.DB.prepare(
    "SELECT redirect_uris, scopes, name FROM aip_oauth_clients WHERE client_id = ?",
  )
    .bind(clientId)
    .first<{ redirect_uris: string; scopes: string; name: string }>();
  if (!client) return c.json({ error: "unknown client" }, 400);
  const redirects = JSON.parse(client.redirect_uris) as string[];
  if (!redirects.includes(redirectUri)) return c.json({ error: "invalid redirect_uri" }, 400);
  const allowed = JSON.parse(client.scopes) as string[];
  const scopes = requested.filter((scope) => allowed.includes(scope));
  if (scopes.length === 0 || !challenge) return c.json({ error: "invalid scope or missing PKCE challenge" }, 400);
  if (!token) return c.json({ error: "sign in first" }, 401);

  const hidden = (key: string, value: string) =>
    `<input type="hidden" name="${key}" value="${escapeHtml(value)}">`;
  return c.html(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorize ${escapeHtml(client.name)}</title>
<style>body{font-family:Inter,Arial,sans-serif;background:#f6f9fc;color:#1a1f36;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}.card{background:#fff;border-radius:12px;padding:36px;max-width:420px;box-shadow:0 30px 70px -25px rgba(60,65,120,.35)}button{border:0;border-radius:6px;padding:12px 18px;font-weight:600;cursor:pointer}.allow{background:#635bff;color:#fff}.deny{background:#eef1f6;color:#1a1f36}li{font-size:13px;color:#697386}</style></head>
<body><div class="card"><h1>Authorize ${escapeHtml(client.name)}</h1><p style="color:#697386;font-size:14px">This app is requesting access to your Aurora account.</p><ul>${scopes.map((scope) => `<li>${escapeHtml(scope)}</li>`).join("")}</ul>
<form method="post" action="/v1/oauth/authorize">${hidden("client_id", clientId)}${hidden("redirect_uri", redirectUri)}${hidden("state", state)}${hidden("scope", scopes.join(" "))}${hidden("code_challenge", challenge)}${hidden("token", token)}
<button class="allow" type="submit" name="decision" value="allow">Allow</button> <button class="deny" type="submit" name="decision" value="deny">Deny</button></form></div></body></html>`);
});

oauth.post("/oauth/authorize", async (c) => {
  const form = await c.req.parseBody();
  const field = (name: string) => String(form[name] ?? "");
  const clientId = field("client_id");
  const redirectUri = field("redirect_uri");
  const state = field("state");
  const token = field("token");
  let userId: string | null = null;
  try {
    const claims = await verifyAccessToken(token, c.env.JWT_SECRET, c.env.JWT_ISSUER ?? "aurora");
    const session = await c.env.DB.prepare(
      "SELECT revoked_at, expires_at FROM aip_sessions WHERE id = ? AND user_id = ?",
    )
      .bind(claims.sid, claims.sub)
      .first<{ revoked_at: number | null; expires_at: number }>();
    if (session && session.revoked_at === null && session.expires_at > nowSec()) {
      userId = claims.sub;
    }
  } catch {
    userId = null;
  }
  if (!userId) return c.json({ error: "invalid session" }, 401);

  const client = await c.env.DB.prepare("SELECT redirect_uris FROM aip_oauth_clients WHERE client_id = ?")
    .bind(clientId)
    .first<{ redirect_uris: string }>();
  if (!client || !(JSON.parse(client.redirect_uris) as string[]).includes(redirectUri)) {
    return c.json({ error: "invalid client" }, 400);
  }
  const deny = field("decision") === "deny";
  const url = new URL(redirectUri);
  if (deny) {
    url.searchParams.set("error", "access_denied");
    url.searchParams.set("state", state);
    return c.redirect(url.toString(), 302);
  }
  const code = randomHex(24);
  await c.env.DB.prepare(
    `INSERT INTO aip_oauth_codes (code, client_id, user_id, scopes, redirect_uri, code_challenge, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      await sha256Hex(code),
      clientId,
      userId,
      field("scope"),
      redirectUri,
      field("code_challenge"),
      nowSec() + 600,
      nowSec(),
    )
    .run();
  url.searchParams.set("code", code);
  url.searchParams.set("state", state);
  return c.redirect(url.toString(), 302);
});

oauth.post("/oauth/token", async (c) => {
  const form = await c.req.parseBody();
  const field = (name: string) => String(form[name] ?? "");
  const clientId = field("client_id");
  const client = await c.env.DB.prepare("SELECT secret_hash FROM aip_oauth_clients WHERE client_id = ?")
    .bind(clientId)
    .first<{ secret_hash: string | null }>();
  if (!client) return c.json({ error: "invalid client" }, 400);
  if (client.secret_hash && (await sha256Hex(field("client_secret"))) !== client.secret_hash) {
    return c.json({ error: "invalid client secret" }, 401);
  }

  if (field("grant_type") === "refresh_token") {
    const refreshHash = await sha256Hex(field("refresh_token"));
    const row = await c.env.DB.prepare(
      `SELECT client_id, user_id, scopes FROM aip_oauth_tokens
       WHERE refresh_hash = ? AND revoked_at IS NULL AND expires_at > ?`,
    )
      .bind(refreshHash, nowSec())
      .first<{ client_id: string; user_id: string; scopes: string }>();
    if (!row || row.client_id !== clientId) return c.json({ error: "invalid refresh token" }, 401);
    const access = randomHex(32);
    await c.env.DB.prepare(
      `INSERT INTO aip_oauth_tokens (token_hash, client_id, user_id, scopes, refresh_hash, expires_at, created_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?)`,
    )
      .bind(await sha256Hex(access), clientId, row.user_id, row.scopes, nowSec() + 3600, nowSec())
      .run();
    return c.json({ access_token: access, token_type: "Bearer", expires_in: 3600, scope: row.scopes });
  }

  const codeHash = await sha256Hex(field("code"));
  const row = await c.env.DB.prepare(
    `SELECT user_id, scopes, redirect_uri, code_challenge, expires_at, used_at
     FROM aip_oauth_codes WHERE code = ? AND client_id = ?`,
  )
    .bind(codeHash, clientId)
    .first<{
      user_id: string;
      scopes: string;
      redirect_uri: string;
      code_challenge: string;
      expires_at: number;
      used_at: number | null;
    }>();
  if (!row || row.used_at !== null || row.expires_at <= nowSec()) {
    return c.json({ error: "invalid code" }, 400);
  }
  if (field("redirect_uri") !== row.redirect_uri) {
    return c.json({ error: "redirect_uri mismatch" }, 400);
  }
  const verifierHash = b64url(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(field("code_verifier"))),
  );
  if (verifierHash !== row.code_challenge) return c.json({ error: "PKCE failed" }, 400);

  await c.env.DB.prepare("UPDATE aip_oauth_codes SET used_at = ? WHERE code = ?")
    .bind(nowSec(), codeHash)
    .run();
  const access = randomHex(32);
  const refresh = randomHex(32);
  await c.env.DB.prepare(
    `INSERT INTO aip_oauth_tokens (token_hash, client_id, user_id, scopes, refresh_hash, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      await sha256Hex(access),
      clientId,
      row.user_id,
      row.scopes,
      await sha256Hex(refresh),
      nowSec() + 3600,
      nowSec(),
    )
    .run();
  await c.env.DB.prepare(
    `INSERT INTO aip_oauth_grants (client_id, user_id, scopes, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(client_id, user_id) DO UPDATE SET scopes = excluded.scopes, updated_at = excluded.updated_at`,
  )
    .bind(clientId, row.user_id, row.scopes, nowSec(), nowSec())
    .run();
  return c.json({
    access_token: access,
    refresh_token: refresh,
    token_type: "Bearer",
    expires_in: 3600,
    scope: row.scopes,
  });
});

oauth.get("/oauth/userinfo", async (c) => {
  const token = await tokenFromRequest(c);
  if (!token) return c.json({ error: "unauthorized" }, 401);
  const row = await c.env.DB.prepare(
    `SELECT user_id, scopes, expires_at, revoked_at FROM aip_oauth_tokens WHERE token_hash = ?`,
  )
    .bind(await sha256Hex(token))
    .first<{ user_id: string; scopes: string; expires_at: number; revoked_at: number | null }>();
  if (!row || row.revoked_at !== null || row.expires_at <= nowSec()) {
    return c.json({ error: "invalid token" }, 401);
  }
  const user = await c.env.DB.prepare(
    "SELECT id, email, handle, display_name, role, tier FROM aip_users WHERE id = ?",
  )
    .bind(row.user_id)
    .first<Record<string, unknown>>();
  if (!user) return c.json({ error: "user not found" }, 404);
  const scopes = row.scopes.split(" ");
  const result: Record<string, unknown> = { sub: user.id };
  if (scopes.includes("profile")) {
    result.handle = user.handle;
    result.display_name = user.display_name;
    result.role = user.role;
    result.tier = user.tier;
  }
  if (scopes.includes("email")) result.email = user.email;
  return c.json(result);
});

oauth.post("/oauth/revoke", async (c) => {
  const token = await tokenFromRequest(c);
  if (!token) return c.json({ error: "unauthorized" }, 401);
  await c.env.DB.prepare(
    "UPDATE aip_oauth_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
  )
    .bind(nowSec(), await sha256Hex(token))
    .run();
  return c.json({ ok: true });
});

oauth.get("/aip/oauth/grants", authRequired, async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT g.client_id, g.scopes, g.created_at, g.updated_at, c.name
     FROM aip_oauth_grants g JOIN aip_oauth_clients c ON c.client_id = g.client_id
     WHERE g.user_id = ? ORDER BY g.updated_at DESC`,
  )
    .bind(c.get("userId"))
    .all();
  return c.json({ grants: results });
});

oauth.delete("/aip/oauth/grants/:client_id", authRequired, async (c) => {
  await c.env.DB.prepare(
    "DELETE FROM aip_oauth_grants WHERE client_id = ? AND user_id = ?",
  )
    .bind(c.req.param("client_id"), c.get("userId"))
    .run();
  await c.env.DB.prepare(
    "UPDATE aip_oauth_tokens SET revoked_at = ? WHERE client_id = ? AND user_id = ? AND revoked_at IS NULL",
  )
    .bind(nowSec(), c.req.param("client_id"), c.get("userId"))
    .run();
  return c.json({ ok: true });
});
