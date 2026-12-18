import { Hono } from "hono";
import type { AppEnv } from "../types";
import { sha256Hex } from "../lib/auth";
import { nowSec } from "../lib/ids";
import { rateLimit } from "../lib/ratelimit";

export const pushApi = new Hono<AppEnv>();

pushApi.post("/send", async (c) => {
  const header = c.req.header("authorization");
  if (!header?.startsWith("Bearer ")) return c.json({ error: "unauthorized" }, 401);
  const tokenHash = await sha256Hex(header.slice(7));
  const token = await c.env.DB.prepare(
    `SELECT client_id, user_id, scopes, expires_at, revoked_at
     FROM aip_oauth_tokens WHERE token_hash = ?`,
  )
    .bind(tokenHash)
    .first<{
      client_id: string;
      user_id: string;
      scopes: string;
      expires_at: number;
      revoked_at: number | null;
    }>();
  if (!token || token.revoked_at !== null || token.expires_at <= nowSec()) {
    return c.json({ error: "invalid token" }, 401);
  }
  if (!token.scopes.split(" ").includes("push:send")) {
    return c.json({ error: "missing push:send scope" }, 403);
  }

  const limited = await rateLimit(c, `push:${token.client_id}`, 60, 60);
  if (limited) return limited;

  let body: {
    user_id?: string;
    handle?: string;
    title?: string;
    body?: string;
    data?: unknown;
    ttl?: number;
    collapse_key?: string;
  };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  const title = (body.title ?? "").trim().slice(0, 128);
  const message = (body.body ?? "").trim().slice(0, 1024);
  if (!title || !message) return c.json({ error: "title and body are required" }, 400);

  let userId = body.user_id?.trim() ?? "";
  if (!userId && body.handle) {
    const row = await c.env.DB.prepare("SELECT id FROM aip_users WHERE handle = ?")
      .bind(body.handle.trim().toLowerCase())
      .first<{ id: string }>();
    userId = row?.id ?? "";
  }
  if (!userId) return c.json({ error: "unknown target user" }, 404);

  const url = (c.env.PUSH_INGEST_URL ?? "").trim();
  const secret = (c.env.PUSH_INGEST_SECRET ?? "").trim();
  if (!url || !secret) return c.json({ error: "push ingest is not configured" }, 503);

  const response = await fetch(`${url.replace(/\/$/, "")}/v1/push/enqueue`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${secret}`,
    },
    body: JSON.stringify({
      user_id: userId,
      client_id: token.client_id,
      sender_id: token.user_id,
      title,
      body: message,
      data: body.data ?? null,
      ttl: Math.min(Math.max(Number(body.ttl) || 3600, 1), 604800),
      collapse_key: (body.collapse_key ?? "").slice(0, 128) || null,
    }),
  });
  if (!response.ok) return c.json({ error: "push delivery failed" }, 502);
  return c.json({ ok: true });
});

pushApi.get("/apps", async (c) => {
  const header = c.req.header("authorization");
  if (!header?.startsWith("Bearer ")) return c.json({ error: "unauthorized" }, 401);
  const row = await c.env.DB.prepare(
    "SELECT client_id, scopes, expires_at, revoked_at FROM aip_oauth_tokens WHERE token_hash = ?",
  )
    .bind(await sha256Hex(header.slice(7)))
    .first<{ client_id: string; scopes: string; expires_at: number; revoked_at: number | null }>();
  if (!row || row.revoked_at !== null || row.expires_at <= nowSec()) {
    return c.json({ error: "invalid token" }, 401);
  }
  return c.json({ client_id: row.client_id, scopes: row.scopes.split(" ") });
});
