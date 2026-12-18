import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { AppEnv } from "./types";
import { verifyAccessToken } from "./lib/auth";

/**
 * A ban recorded in D1 is cached in KV for 60s so authenticated requests do
 * not hit D1 on every call. Admin ban/unban writes the KV entry directly.
 */
export async function bannedCached(
  c: Context<AppEnv>,
  userId: string,
): Promise<boolean> {
  const key = `acct:banned:${userId}`;
  const cached = await c.env.KV.get(key);
  if (cached !== null) return cached === "1";
  const row = await c.env.DB.prepare(
    "SELECT banned_at FROM aip_users WHERE id = ?",
  )
    .bind(userId)
    .first<{ banned_at: number | null }>();
  const banned = Boolean(row?.banned_at);
  await c.env.KV.put(key, banned ? "1" : "0", { expirationTtl: 60 });
  return banned;
}

export const authRequired = createMiddleware<AppEnv>(async (c, next) => {
  const header = c.req.header("authorization");
  if (!header?.startsWith("Bearer ")) {
    return c.json({ error: "unauthorized" }, 401);
  }
  try {
    const claims = await verifyAccessToken(
      header.slice(7),
      c.env.JWT_SECRET,
      c.env.JWT_ISSUER ?? "aurora",
    );
    c.set("userId", claims.sub);
    c.set("sessionId", claims.sid);
    c.set("role", claims.role);
  } catch {
    return c.json({ error: "unauthorized" }, 401);
  }
  if (await bannedCached(c, c.get("userId"))) {
    return c.json({ error: "account suspended" }, 403);
  }
  const session = await c.env.DB.prepare(
    "SELECT revoked_at, expires_at FROM aip_sessions WHERE id = ? AND user_id = ?",
  )
    .bind(c.get("sessionId"), c.get("userId"))
    .first<{ revoked_at: number | null; expires_at: number }>();
  if (
    !session ||
    session.revoked_at !== null ||
    session.expires_at <= Math.floor(Date.now() / 1000)
  ) {
    return c.json({ error: "session revoked" }, 401);
  }
  await next();
});

/** Parses a Bearer token when present, but never rejects the request. */
export const optionalAuth = createMiddleware<AppEnv>(async (c, next) => {
  const header = c.req.header("authorization");
  if (header?.startsWith("Bearer ")) {
    try {
      const claims = await verifyAccessToken(
        header.slice(7),
        c.env.JWT_SECRET,
        c.env.JWT_ISSUER ?? "aurora",
      );
      c.set("userId", claims.sub);
      c.set("sessionId", claims.sid);
      c.set("role", claims.role);
    } catch {
      // Anonymous request.
    }
  }
  await next();
});

/**
 * Staff-only guard. Re-reads the role from D1 instead of trusting the JWT
 * claim so demotions and bans apply immediately (tokens live 15 minutes).
 */
export const adminRequired = createMiddleware<AppEnv>(async (c, next) => {
  const userId = c.get("userId");
  if (!userId) return c.json({ error: "forbidden" }, 403);
  const row = await c.env.DB.prepare(
    "SELECT role, banned_at FROM aip_users WHERE id = ?",
  )
    .bind(userId)
    .first<{ role: string; banned_at: number | null }>();
  if (
    !row ||
    row.banned_at !== null ||
    (row.role !== "admin" && row.role !== "moderator")
  ) {
    return c.json({ error: "forbidden" }, 403);
  }
  c.set("role", row.role);
  await next();
});
