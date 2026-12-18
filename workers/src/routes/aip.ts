import { Hono } from "hono";
import type { AppEnv } from "../types";
import { adminRequired, authRequired, optionalAuth } from "../middleware";
import {
  createAccessToken,
  hashPassword,
  randomHex,
  sha256Hex,
  verifyPassword,
} from "../lib/auth";
import { nowSec, ulid } from "../lib/ids";
import { rateLimit } from "../lib/ratelimit";
import {
  cleanText,
  normalizeEmail,
  normalizeHandle,
  normalizeInviteCode,
  optionalText,
} from "../lib/http";

export const aip = new Hono<AppEnv>();

const ACCESS_TTL_SECONDS = 900;
const REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;
const ISSUER = (env: { JWT_ISSUER?: string }) => env.JWT_ISSUER ?? "aurora";

/** Verifies against a throwaway hash when the email is unknown (timing parity). */
let dummyHashPromise: Promise<string> | null = null;
function dummyPasswordHash(): Promise<string> {
  dummyHashPromise ??= hashPassword("aurora-timing-equalization-only");
  return dummyHashPromise;
}

interface UserRow {
  id: string;
  email: string;
  handle: string;
  display_name: string | null;
  role: string;
  tier?: string;
  email_verified: number;
  created_at: number;
}

function publicUser(row: UserRow) {
  return {
    id: row.id,
    email: row.email,
    handle: row.handle,
    display_name: row.display_name,
    role: row.role,
    tier: row.tier ?? "free",
    email_verified: Boolean(row.email_verified),
    created_at: row.created_at,
  };
}

async function createSession(
  db: D1Database,
  userId: string,
  deviceId?: string,
): Promise<{ sessionId: string; refreshToken: string }> {
  const sessionId = ulid();
  const refreshToken = randomHex(32);
  const refreshHash = await sha256Hex(refreshToken);
  const now = nowSec();
  await db
    .prepare(
      `INSERT INTO aip_sessions
         (id, user_id, device_id, refresh_token_hash, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      sessionId,
      userId,
      deviceId ?? null,
      refreshHash,
      now + REFRESH_TTL_SECONDS,
      now,
    )
    .run();
  return { sessionId, refreshToken };
}

async function registerDevice(
  db: D1Database,
  userId: string,
  deviceId: string | undefined,
  platform: string | undefined,
  name: string | undefined,
): Promise<string> {
  const id = deviceId?.trim() || `dev_${ulid()}`;
  const now = nowSec();
  await db
    .prepare(
      `INSERT INTO aip_devices (id, user_id, platform, name, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         platform = excluded.platform,
         name = COALESCE(excluded.name, aip_devices.name),
         last_seen_at = excluded.last_seen_at
       WHERE aip_devices.user_id = excluded.user_id`,
    )
    .bind(
      id,
      userId,
      platform ?? null,
      name ?? null,
      now,
      now,
    )
    .run();
  return id;
}

async function pickHandle(
  db: D1Database,
  email: string,
  requested: unknown,
): Promise<{ handle?: string; error?: string }> {
  if (requested !== undefined && requested !== null && requested !== "") {
    const normalized = normalizeHandle(requested);
    if (!normalized) {
      return { error: "handle must match ^[a-z0-9_]{3,32}$" };
    }
    const taken = await db
      .prepare("SELECT 1 AS x FROM aip_users WHERE handle = ?")
      .bind(normalized)
      .first<{ x: number }>();
    if (taken) return { error: "handle already taken" };
    return { handle: normalized };
  }

  let base = email
    .split("@")[0]
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_")
    .slice(0, 24);
  if (base.length < 3) base = `${base}user`.slice(0, 24);
  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate =
      attempt === 0 ? base : `${base.slice(0, 24)}_${randomHex(2)}`;
    const taken = await db
      .prepare("SELECT 1 AS x FROM aip_users WHERE handle = ?")
      .bind(candidate)
      .first<{ x: number }>();
    if (!taken) return { handle: candidate };
  }
  return { handle: `${base.slice(0, 20)}_${randomHex(4)}` };
}

interface RegisterBody {
  email?: string;
  password?: string;
  display_name?: string;
  handle?: string;
  device_id?: string;
  platform?: string;
  device_name?: string;
  invite_code?: string;
}

async function registrationMode(
  db: D1Database,
  userCount: number,
): Promise<string> {
  if (userCount === 0) return "open"; // bootstrap: first account becomes admin
  const row = await db
    .prepare("SELECT value FROM aip_config WHERE key = 'registration_mode'")
    .first<{ value: string }>();
  return row?.value ?? "invite";
}

aip.post("/auth/register", async (c) => {
  const limited = await rateLimit(c, "register", 20, 600);
  if (limited) return limited;

  let body: RegisterBody;
  try {
    body = await c.req.json<RegisterBody>();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }

  const email = normalizeEmail(body.email);
  if (!email) return c.json({ error: "invalid email" }, 400);
  if (typeof body.password !== "string" || body.password.length < 8 || body.password.length > 128) {
    return c.json({ error: "password must be 8..128 characters" }, 400);
  }
  const displayName = optionalText(body.display_name, 64);
  if (displayName === null) {
    return c.json({ error: "display_name must be <= 64 characters" }, 400);
  }

  const existing = await c.env.DB.prepare(
    "SELECT id FROM aip_users WHERE email = ?",
  )
    .bind(email)
    .first<{ id: string }>();
  if (existing) return c.json({ error: "email already registered" }, 409);

  const countRow = await c.env.DB.prepare(
    "SELECT COUNT(*) AS n FROM aip_users",
  ).first<{ n: number }>();
  const userCount = countRow?.n ?? 0;
  const mode = await registrationMode(c.env.DB, userCount);
  const role = userCount === 0 ? "admin" : "user";

  let inviteCode: string | null = null;
  if (userCount > 0) {
    if (mode === "closed") {
      return c.json({ error: "registration is closed" }, 403);
    }
    if (mode === "invite") {
      inviteCode = normalizeInviteCode(body.invite_code);
      if (!inviteCode) {
        return c.json({ error: "invite code required" }, 400);
      }
      const consumed = await c.env.DB.prepare(
        `UPDATE aip_invites SET uses = uses + 1
         WHERE code = ? AND revoked_at IS NULL AND uses < max_uses
           AND (expires_at IS NULL OR expires_at > ?)`,
      )
        .bind(inviteCode, nowSec())
        .run();
      if (!consumed.meta.changes) {
        return c.json({ error: "invalid or expired invite code" }, 403);
      }
    }
  }

  const picked = await pickHandle(c.env.DB, email, body.handle);
  if (!picked.handle) return c.json({ error: picked.error ?? "invalid handle" }, 409);

  const id = ulid();
  const now = nowSec();
  const passwordHash = await hashPassword(body.password);

  try {
    await c.env.DB.prepare(
      `INSERT INTO aip_users
         (id, email, handle, display_name, password_hash, role, email_verified, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    )
      .bind(
        id,
        email,
        picked.handle,
        displayName ?? null,
        passwordHash,
        role,
        now,
        now,
      )
      .run();
  } catch (err) {
    if (inviteCode) {
      await c.env.DB.prepare("UPDATE aip_invites SET uses = uses - 1 WHERE code = ?")
        .bind(inviteCode)
        .run();
    }
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("UNIQUE")) {
      return c.json({ error: "email or handle already exists" }, 409);
    }
    throw err;
  }

  const deviceId = await registerDevice(
    c.env.DB,
    id,
    body.device_id,
    optionalText(body.platform, 32) ?? undefined,
    optionalText(body.device_name, 64) ?? undefined,
  );
  const session = await createSession(c.env.DB, id, deviceId);
  const accessToken = await createAccessToken(
    c.env.JWT_SECRET,
    ISSUER(c.env),
    id,
    session.sessionId,
    role,
    "free",
  );

  const user: UserRow = {
    id,
    email,
    handle: picked.handle,
    display_name: displayName ?? null,
    role,
    tier: "free",
    email_verified: 0,
    created_at: now,
  };

  return c.json(
    {
      user: publicUser(user),
      access_token: accessToken,
      refresh_token: session.refreshToken,
      token_type: "Bearer",
      expires_in: ACCESS_TTL_SECONDS,
      device_id: deviceId,
    },
    201,
  );
});

interface LoginBody {
  email?: string;
  password?: string;
  device_id?: string;
  platform?: string;
  device_name?: string;
}

aip.post("/auth/login", async (c) => {
  const limited = await rateLimit(c, "login", 20, 300);
  if (limited) return limited;

  let body: LoginBody;
  try {
    body = await c.req.json<LoginBody>();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }

  const email = normalizeEmail(body.email);
  if (!email || typeof body.password !== "string") {
    return c.json({ error: "email and password required" }, 400);
  }

  const row = await c.env.DB.prepare(
    `SELECT id, email, handle, display_name, password_hash, role, tier, email_verified, created_at, banned_at
     FROM aip_users WHERE email = ?`,
  )
    .bind(email)
    .first<UserRow & { password_hash: string; banned_at: number | null }>();

  let passwordOk = false;
  if (row) {
    passwordOk = await verifyPassword(body.password, row.password_hash);
  } else {
    // Burn the same PBKDF2 work for unknown emails so timing does not reveal
    // whether an account exists.
    await verifyPassword(body.password, await dummyPasswordHash());
  }
  if (!row || !passwordOk) {
    return c.json({ error: "invalid credentials" }, 401);
  }
  if (row.banned_at) {
    return c.json({ error: "account suspended" }, 403);
  }

  const deviceId = await registerDevice(
    c.env.DB,
    row.id,
    body.device_id,
    optionalText(body.platform, 32) ?? undefined,
    optionalText(body.device_name, 64) ?? undefined,
  );
  const session = await createSession(c.env.DB, row.id, deviceId);
  const accessToken = await createAccessToken(
    c.env.JWT_SECRET,
    ISSUER(c.env),
    row.id,
    session.sessionId,
    row.role,
    row.tier ?? "free",
  );

  return c.json({
    user: publicUser(row),
    access_token: accessToken,
    refresh_token: session.refreshToken,
    token_type: "Bearer",
    expires_in: ACCESS_TTL_SECONDS,
    device_id: deviceId,
  });
});

aip.post("/auth/refresh", async (c) => {
  const limited = await rateLimit(c, "refresh", 60, 300);
  if (limited) return limited;

  let body: { refresh_token?: string };
  try {
    body = await c.req.json<{ refresh_token?: string }>();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  if (typeof body.refresh_token !== "string" || body.refresh_token.length < 16) {
    return c.json({ error: "refresh_token required" }, 400);
  }

  const tokenHash = await sha256Hex(body.refresh_token);
  const row = await c.env.DB.prepare(
    `SELECT s.id, s.user_id, s.expires_at, s.revoked_at, u.role, u.tier, u.banned_at
     FROM aip_sessions s
     JOIN aip_users u ON u.id = s.user_id
     WHERE s.refresh_token_hash = ?`,
  )
    .bind(tokenHash)
    .first<{
      id: string;
      user_id: string;
      expires_at: number;
      revoked_at: number | null;
      role: string;
      tier?: string;
      banned_at: number | null;
    }>();

  const now = nowSec();
  if (!row || row.revoked_at !== null || row.expires_at <= now) {
    return c.json({ error: "invalid or expired refresh token" }, 401);
  }
  if (row.banned_at) {
    return c.json({ error: "account suspended" }, 403);
  }

  const refreshToken = randomHex(32);
  const refreshHash = await sha256Hex(refreshToken);
  await c.env.DB.prepare(
    `UPDATE aip_sessions
     SET refresh_token_hash = ?, expires_at = ?
     WHERE id = ? AND revoked_at IS NULL`,
  )
    .bind(refreshHash, now + REFRESH_TTL_SECONDS, row.id)
    .run();

  const accessToken = await createAccessToken(
    c.env.JWT_SECRET,
    ISSUER(c.env),
    row.user_id,
    row.id,
    row.role,
    row.tier ?? "free",
  );

  return c.json({
    access_token: accessToken,
    refresh_token: refreshToken,
    token_type: "Bearer",
    expires_in: ACCESS_TTL_SECONDS,
  });
});

aip.post("/auth/logout", authRequired, async (c) => {
  const now = nowSec();
  await c.env.DB.prepare(
    "UPDATE aip_sessions SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
  )
    .bind(now, c.get("sessionId"), c.get("userId"))
    .run();
  return c.json({ ok: true });
});

aip.get("/auth/me", authRequired, async (c) => {
  const row = await c.env.DB.prepare(
    `SELECT id, email, handle, display_name, role, email_verified, created_at
     FROM aip_users WHERE id = ?`,
  )
    .bind(c.get("userId"))
    .first<UserRow>();
  if (!row) return c.json({ error: "user not found" }, 404);
  return c.json({ user: publicUser(row) });
});

aip.patch("/auth/me", authRequired, async (c) => {
  let body: { display_name?: string | null; handle?: string };
  try {
    body = await c.req.json<{ display_name?: string | null; handle?: string }>();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  if (body.display_name === undefined && body.handle === undefined) {
    return c.json({ error: "nothing to update" }, 400);
  }

  const sets: string[] = [];
  const binds: unknown[] = [];
  if (body.display_name !== undefined) {
    let displayName: string | null = null;
    if (body.display_name !== null) {
      const cleaned = cleanText(body.display_name, 64);
      if (cleaned === null) {
        return c.json({ error: "display_name must be 1..64 characters" }, 400);
      }
      displayName = cleaned;
    }
    sets.push("display_name = ?");
    binds.push(displayName);
  }
  if (body.handle !== undefined) {
    const handle = normalizeHandle(body.handle);
    if (!handle) return c.json({ error: "handle must match ^[a-z0-9_]{3,32}$" }, 400);
    const taken = await c.env.DB.prepare(
      "SELECT id FROM aip_users WHERE handle = ? AND id <> ?",
    )
      .bind(handle, c.get("userId"))
      .first<{ id: string }>();
    if (taken) return c.json({ error: "handle already taken" }, 409);
    sets.push("handle = ?");
    binds.push(handle);
  }

  sets.push("updated_at = ?");
  binds.push(nowSec(), c.get("userId"));
  try {
    await c.env.DB.prepare(
      `UPDATE aip_users SET ${sets.join(", ")} WHERE id = ?`,
    )
      .bind(...binds)
      .run();
  } catch {
    return c.json({ error: "update failed" }, 400);
  }
  return c.json({ ok: true });
});

aip.get("/devices", authRequired, async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT id, platform, name, created_at, last_seen_at
     FROM aip_devices WHERE user_id = ? ORDER BY last_seen_at DESC`,
  )
    .bind(c.get("userId"))
    .all();
  return c.json({ devices: results });
});

aip.post("/devices", authRequired, async (c) => {
  let body: { device_id?: string; platform?: string; name?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  const platform = optionalText(body.platform, 32);
  const name = optionalText(body.name, 64);
  if (platform === null || name === null) {
    return c.json({ error: "invalid device fields" }, 400);
  }
  const id = await registerDevice(
    c.env.DB,
    c.get("userId"),
    body.device_id,
    platform ?? undefined,
    name ?? undefined,
  );
  return c.json({ ok: true, device_id: id }, 201);
});

aip.post("/auth/password", authRequired, async (c) => {
  let body: { current_password?: string; new_password?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  if (
    typeof body.current_password !== "string" ||
    typeof body.new_password !== "string"
  ) {
    return c.json({ error: "both passwords are required" }, 400);
  }
  if (body.new_password.length < 8 || body.new_password.length > 128) {
    return c.json({ error: "new password must be 8..128 characters" }, 400);
  }
  const row = await c.env.DB.prepare(
    "SELECT password_hash FROM aip_users WHERE id = ?",
  )
    .bind(c.get("userId"))
    .first<{ password_hash: string }>();
  if (!row || !(await verifyPassword(body.current_password, row.password_hash))) {
    return c.json({ error: "current password is incorrect" }, 403);
  }
  const hash = await hashPassword(body.new_password);
  const now = nowSec();
  await c.env.DB.prepare(
    "UPDATE aip_users SET password_hash = ?, updated_at = ? WHERE id = ?",
  )
    .bind(hash, now, c.get("userId"))
    .run();
  await c.env.DB.prepare(
    "UPDATE aip_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
  )
    .bind(now, c.get("userId"))
    .run();
  return c.json({ ok: true, signed_out: true });
});

aip.get("/sessions", authRequired, async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT id, device_id, created_at, expires_at, revoked_at
     FROM aip_sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 100`,
  )
    .bind(c.get("userId"))
    .all<{
      id: string;
      device_id: string | null;
      created_at: number;
      expires_at: number;
      revoked_at: number | null;
    }>();
  return c.json({
    sessions: results.map((row) => ({
      ...row,
      current: row.id === c.get("sessionId"),
      active: row.revoked_at === null && row.expires_at > nowSec(),
    })),
  });
});

aip.delete("/sessions/:id", authRequired, async (c) => {
  const id = c.req.param("id");
  const result = await c.env.DB.prepare(
    `UPDATE aip_sessions SET revoked_at = ?
     WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
  )
    .bind(nowSec(), id, c.get("userId"))
    .run();
  return c.json({ ok: true, revoked: result.meta.changes > 0 });
});

aip.delete("/sessions", authRequired, async (c) => {
  const result = await c.env.DB.prepare(
    `UPDATE aip_sessions SET revoked_at = ?
     WHERE user_id = ? AND revoked_at IS NULL`,
  )
    .bind(nowSec(), c.get("userId"))
    .run();
  return c.json({ ok: true, revoked: result.meta.changes });
});

aip.delete("/devices/:id", authRequired, async (c) => {
  const id = c.req.param("id");
  const now = nowSec();
  const device = await c.env.DB.prepare(
    "SELECT id FROM aip_devices WHERE id = ? AND user_id = ?",
  )
    .bind(id, c.get("userId"))
    .first<{ id: string }>();
  if (!device) return c.json({ error: "device not found" }, 404);
  await c.env.DB.prepare(
    `UPDATE aip_sessions SET revoked_at = ?
     WHERE user_id = ? AND device_id = ? AND revoked_at IS NULL`,
  )
    .bind(now, c.get("userId"), id)
    .run();
  await c.env.DB.prepare(
    "DELETE FROM aip_devices WHERE id = ? AND user_id = ?",
  )
    .bind(id, c.get("userId"))
    .run();
  return c.json({ ok: true });
});

aip.post("/security/panic", authRequired, async (c) => {
  const now = nowSec();
  const sessions = await c.env.DB.prepare(
    "UPDATE aip_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
  )
    .bind(now, c.get("userId"))
    .run();
  await c.env.DB.prepare(
    "DELETE FROM aip_admin_sessions WHERE user_id = ?",
  )
    .bind(c.get("userId"))
    .run();
  return c.json({ ok: true, sessions_revoked: sessions.meta.changes });
});

aip.get("/config", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT key, value FROM aip_config",
  ).all<{ key: string; value: string }>();
  const config: Record<string, string> = {};
  for (const row of results) config[row.key] = row.value;
  return c.json({ config });
});

aip.put("/config/:key", authRequired, adminRequired, async (c) => {
  const key = c.req.param("key");
  if (!/^[a-z0-9_]{1,64}$/.test(key)) {
    return c.json({ error: "key must match ^[a-z0-9_]{1,64}$" }, 400);
  }
  let body: { value?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  const value =
    typeof body.value === "string" ? body.value : JSON.stringify(body.value);
  if (value === undefined || value.length > 4096) {
    return c.json({ error: "value required (<= 4096 chars)" }, 400);
  }
  await c.env.DB.prepare(
    `INSERT INTO aip_config (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  )
    .bind(key, value, nowSec())
    .run();
  return c.json({ ok: true, key, value });
});

aip.post("/telemetry", optionalAuth, async (c) => {
  const limited = await rateLimit(c, "telemetry", 120, 60);
  if (limited) return limited;

  let body: { event?: string; data?: unknown; device_id?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  const event = cleanText(body.event, 64);
  if (!event) return c.json({ error: "event required (<= 64 chars)" }, 400);
  const data =
    body.data === undefined ? null : JSON.stringify(body.data).slice(0, 4096);
  const deviceId = typeof body.device_id === "string" ? body.device_id.slice(0, 64) : null;
  const enabled = await c.env.DB.prepare(
    "SELECT value FROM aip_config WHERE key = 'telemetry_enabled'",
  ).first<{ value: string }>();
  if (enabled?.value === "false") {
    return c.json({ ok: true, stored: false });
  }
  await c.env.DB.prepare(
    `INSERT INTO aip_telemetry (user_id, device_id, event, data, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(c.get("userId") ?? null, deviceId, event, data, nowSec())
    .run();
  return c.json({ ok: true, stored: true });
});
