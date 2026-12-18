import { Hono } from "hono";
import type { Context } from "hono";
import type { AppEnv } from "../types";
import { adminRequired, authRequired } from "../middleware";
import { nowSec } from "../lib/ids";

export const adminApi = new Hono<AppEnv>();

adminApi.use("*", authRequired, adminRequired);

async function isFullAdmin(c: Context<AppEnv>): Promise<boolean> {
  const row = await c.env.DB.prepare("SELECT role FROM aip_users WHERE id = ?")
    .bind(c.get("userId"))
    .first<{ role: string }>();
  return row?.role === "admin";
}

async function audit(
  c: Context<AppEnv>,
  action: string,
  target: string | null,
  detail?: string | null,
) {
  await c.env.DB.prepare(
    `INSERT INTO aip_audit (actor_id, action, target, detail, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(c.get("userId"), action, target, detail?.slice(0, 500) ?? null, nowSec())
    .run();
}

function inviteCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const chars = Array.from(bytes, (byte) => alphabet[byte % alphabet.length]);
  return `AUR-${chars.slice(0, 4).join("")}-${chars.slice(4, 8).join("")}-${chars.slice(8).join("")}`;
}

adminApi.get("/dashboard", async (c) => {
  const stats = await c.env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM aip_users) AS users,
       (SELECT COUNT(*) FROM aip_users WHERE created_at > ?) AS users_7d,
       (SELECT COUNT(*) FROM aip_users WHERE banned_at IS NOT NULL) AS banned,
       (SELECT COUNT(*) FROM aos_waitlist WHERE status = 'pending') AS waitlist_pending,
       (SELECT COUNT(*) FROM aip_invites
          WHERE revoked_at IS NULL AND uses < max_uses
            AND (expires_at IS NULL OR expires_at > ?)) AS invites_open,
       (SELECT COUNT(*) FROM aas_apps WHERE status = 'published') AS apps,
       (SELECT COUNT(*) FROM ass_posts WHERE deleted_at IS NULL) AS posts`,
  )
    .bind(nowSec() - 7 * 24 * 60 * 60, nowSec())
    .first();
  const { results: recent } = await c.env.DB.prepare(
    `SELECT a.action, a.target, a.detail, a.created_at, u.handle AS actor
     FROM aip_audit a LEFT JOIN aip_users u ON u.id = a.actor_id
     ORDER BY a.id DESC LIMIT 20`,
  ).all();
  return c.json({ stats, recent });
});

adminApi.get("/users", async (c) => {
  const q = (c.req.query("q") ?? "").trim().slice(0, 64);
  const where = q
    ? "WHERE (email LIKE ? OR handle LIKE ? OR display_name LIKE ?)"
    : "";
  const pattern = `%${q}%`;
  const binds = q ? [pattern, pattern, pattern] : [];
  const { results } = await c.env.DB.prepare(
    `SELECT id, email, handle, display_name, role, tier, banned_at, ban_reason, created_at
     FROM aip_users ${where} ORDER BY created_at DESC LIMIT 100`,
  )
    .bind(...binds)
    .all();
  return c.json({ users: results });
});

adminApi.patch("/users/:id/role", async (c) => {
  if (!(await isFullAdmin(c))) return c.json({ error: "forbidden" }, 403);
  const role = ((await c.req.json()).role ?? "") as string;
  if (!["user", "moderator", "admin"].includes(role)) {
    return c.json({ error: "invalid role" }, 400);
  }
  if (c.req.param("id") === c.get("userId")) {
    return c.json({ error: "cannot change your own role" }, 400);
  }
  await c.env.DB.prepare(
    "UPDATE aip_users SET role = ?, updated_at = ? WHERE id = ?",
  )
    .bind(role, nowSec(), c.req.param("id"))
    .run();
  await audit(c, "user.role", c.req.param("id"), role);
  return c.json({ ok: true });
});

adminApi.patch("/users/:id/tier", async (c) => {
  if (!(await isFullAdmin(c))) return c.json({ error: "forbidden" }, 403);
  const tier = ((await c.req.json()).tier ?? "") as string;
  if (tier !== "free" && tier !== "gold") {
    return c.json({ error: "invalid tier" }, 400);
  }
  await c.env.DB.prepare(
    "UPDATE aip_users SET tier = ?, updated_at = ? WHERE id = ?",
  )
    .bind(tier, nowSec(), c.req.param("id"))
    .run();
  await audit(c, "user.tier", c.req.param("id"), tier);
  return c.json({ ok: true });
});

adminApi.post("/users/:id/ban", async (c) => {
  if (!(await isFullAdmin(c))) return c.json({ error: "forbidden" }, 403);
  const id = c.req.param("id");
  if (id === c.get("userId")) return c.json({ error: "cannot ban yourself" }, 400);
  const body = (await c.req.json()) as { action?: string; reason?: string };
  const now = nowSec();
  if (body.action === "unban") {
    await c.env.DB.prepare(
      "UPDATE aip_users SET banned_at = NULL, ban_reason = NULL WHERE id = ?",
    )
      .bind(id)
      .run();
    await c.env.KV.put(`acct:banned:${id}`, "0", { expirationTtl: 60 });
    await audit(c, "user.unban", id, null);
    return c.json({ ok: true });
  }
  const reason = (body.reason ?? "").trim().slice(0, 200) || "no reason given";
  await c.env.DB.prepare(
    "UPDATE aip_users SET banned_at = ?, ban_reason = ?, updated_at = ? WHERE id = ?",
  )
    .bind(now, reason, now, id)
    .run();
  await c.env.DB.prepare(
    "UPDATE aip_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
  )
    .bind(now, id)
    .run();
  await c.env.DB.prepare("DELETE FROM aip_admin_sessions WHERE user_id = ?")
    .bind(id)
    .run();
  await c.env.KV.put(`acct:banned:${id}`, "1", { expirationTtl: 60 });
  await audit(c, "user.ban", id, reason);
  return c.json({ ok: true });
});

adminApi.get("/waitlist", async (c) => {
  const status = c.req.query("status") ?? "pending";
  const where = ["all", "pending", "approved", "rejected"].includes(status)
    ? status === "all"
      ? ""
      : "WHERE status = ?"
    : "WHERE status = 'pending'";
  const binds = where ? [status] : [];
  const { results } = await c.env.DB.prepare(
    `SELECT id, email, minecraft_name, note, status, invite_code, created_at, reviewed_at
     FROM aos_waitlist ${where} ORDER BY created_at DESC LIMIT 200`,
  )
    .bind(...binds)
    .all();
  return c.json({ entries: results });
});

adminApi.post("/waitlist/:id/approve", async (c) => {
  if (!(await isFullAdmin(c))) return c.json({ error: "forbidden" }, 403);
  const row = await c.env.DB.prepare(
    "SELECT email, invite_code FROM aos_waitlist WHERE id = ?",
  )
    .bind(c.req.param("id"))
    .first<{ email: string; invite_code: string | null }>();
  if (!row) return c.json({ error: "not found" }, 404);
  if (row.invite_code) {
    return c.json({ ok: true, invite_code: row.invite_code });
  }
  const code = inviteCode();
  const now = nowSec();
  await c.env.DB.prepare(
    `INSERT INTO aip_invites (code, created_by, note, max_uses, uses, expires_at, created_at)
     VALUES (?, ?, ?, 1, 0, NULL, ?)`,
  )
    .bind(code, c.get("userId"), `waitlist: ${row.email}`.slice(0, 200), now)
    .run();
  await c.env.DB.prepare(
    `UPDATE aos_waitlist SET status = 'approved', invite_code = ?, reviewed_at = ?, reviewed_by = ?
     WHERE id = ?`,
  )
    .bind(code, now, c.get("userId"), c.req.param("id"))
    .run();
  await audit(c, "waitlist.approve", row.email, code);
  return c.json({ ok: true, invite_code: code });
});

adminApi.post("/waitlist/:id/reject", async (c) => {
  if (!(await isFullAdmin(c))) return c.json({ error: "forbidden" }, 403);
  const row = await c.env.DB.prepare("SELECT email FROM aos_waitlist WHERE id = ?")
    .bind(c.req.param("id"))
    .first<{ email: string }>();
  if (!row) return c.json({ error: "not found" }, 404);
  await c.env.DB.prepare(
    "UPDATE aos_waitlist SET status = 'rejected', reviewed_at = ?, reviewed_by = ? WHERE id = ?",
  )
    .bind(nowSec(), c.get("userId"), c.req.param("id"))
    .run();
  await audit(c, "waitlist.reject", row.email, null);
  return c.json({ ok: true });
});

adminApi.get("/invites", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT i.code, i.note, i.max_uses, i.uses, i.expires_at, i.revoked_at, i.created_at,
            u.handle AS created_by
     FROM aip_invites i LEFT JOIN aip_users u ON u.id = i.created_by
     ORDER BY i.created_at DESC LIMIT 200`,
  ).all();
  return c.json({ invites: results });
});

adminApi.post("/invites", async (c) => {
  if (!(await isFullAdmin(c))) return c.json({ error: "forbidden" }, 403);
  const body = (await c.req.json()) as {
    count?: number;
    max_uses?: number;
    note?: string;
  };
  const count = Math.min(Math.max(Number(body.count) || 1, 1), 20);
  const maxUses = Math.min(Math.max(Number(body.max_uses) || 1, 1), 1000);
  const note = (body.note ?? "").trim().slice(0, 200) || null;
  const now = nowSec();
  const codes: string[] = [];
  for (let index = 0; index < count; index++) {
    const code = inviteCode();
    codes.push(code);
    await c.env.DB.prepare(
      `INSERT INTO aip_invites (code, created_by, note, max_uses, uses, expires_at, created_at)
       VALUES (?, ?, ?, ?, 0, NULL, ?)`,
    )
      .bind(code, c.get("userId"), note, maxUses, now)
      .run();
  }
  await audit(c, "invite.create", null, `${count} x ${maxUses}`);
  return c.json({ ok: true, codes });
});

adminApi.post("/invites/:code/revoke", async (c) => {
  if (!(await isFullAdmin(c))) return c.json({ error: "forbidden" }, 403);
  const result = await c.env.DB.prepare(
    "UPDATE aip_invites SET revoked_at = ? WHERE code = ? AND revoked_at IS NULL",
  )
    .bind(nowSec(), c.req.param("code").toUpperCase())
    .run();
  if (!result.meta.changes) return c.json({ error: "not found" }, 404);
  await audit(c, "invite.revoke", c.req.param("code").toUpperCase(), null);
  return c.json({ ok: true });
});

adminApi.get("/settings", async (c) => {
  if (!(await isFullAdmin(c))) return c.json({ error: "forbidden" }, 403);
  const { results } = await c.env.DB.prepare("SELECT key, value FROM aip_config").all<{
    key: string;
    value: string;
  }>();
  return c.json({ config: Object.fromEntries(results.map((row) => [row.key, row.value])) });
});

adminApi.put("/settings", async (c) => {
  if (!(await isFullAdmin(c))) return c.json({ error: "forbidden" }, 403);
  const body = (await c.req.json()) as Record<string, unknown>;
  const mode = String(body.registration_mode ?? "invite");
  if (!["closed", "invite", "open"].includes(mode)) {
    return c.json({ error: "invalid registration mode" }, 400);
  }
  const values: Record<string, string> = {
    registration_mode: mode,
    social_enabled: body.social_enabled === true ? "true" : "false",
    telemetry_enabled: body.telemetry_enabled === true ? "true" : "false",
    min_supported_version: String(body.min_supported_version ?? "1.0.0").slice(0, 32),
  };
  for (const [key, value] of Object.entries(values)) {
    await c.env.DB.prepare(
      `INSERT INTO aip_config (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
      .bind(key, value, nowSec())
      .run();
  }
  await audit(c, "settings.update", null, `mode=${mode}`);
  return c.json({ ok: true });
});

adminApi.get("/apps", async (c) => {
  const status = c.req.query("status") ?? "all";
  const where = ["published", "draft", "unlisted"].includes(status)
    ? "WHERE status = ?"
    : "";
  const { results } = await c.env.DB.prepare(
    `SELECT id, package_name, name, developer_id, status, updated_at
     FROM aas_apps ${where} ORDER BY updated_at DESC LIMIT 200`,
  )
    .bind(...(where ? [status] : []))
    .all();
  return c.json({ apps: results });
});

adminApi.patch("/apps/:id/status", async (c) => {
  const status = ((await c.req.json()).status ?? "") as string;
  if (!["published", "draft", "unlisted"].includes(status)) {
    return c.json({ error: "invalid status" }, 400);
  }
  await c.env.DB.prepare(
    "UPDATE aas_apps SET status = ?, updated_at = ? WHERE id = ?",
  )
    .bind(status, nowSec(), c.req.param("id"))
    .run();
  await audit(c, "app.status", c.req.param("id"), status);
  return c.json({ ok: true });
});

adminApi.get("/posts", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT p.id, p.content, p.created_at, p.deleted_at, u.handle AS author
     FROM ass_posts p LEFT JOIN aip_users u ON u.id = p.author_id
     ORDER BY p.created_at DESC LIMIT 200`,
  ).all();
  return c.json({ posts: results });
});

adminApi.delete("/posts/:id", async (c) => {
  const result = await c.env.DB.prepare(
    "UPDATE ass_posts SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
  )
    .bind(nowSec(), nowSec(), c.req.param("id"))
    .run();
  if (!result.meta.changes) return c.json({ error: "not found" }, 404);
  await audit(c, "post.delete", c.req.param("id"), null);
  return c.json({ ok: true });
});

adminApi.get("/audit", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT a.id, a.action, a.target, a.detail, a.created_at, u.handle AS actor
     FROM aip_audit a LEFT JOIN aip_users u ON u.id = a.actor_id
     ORDER BY a.id DESC LIMIT 200`,
  ).all();
  return c.json({ audit: results });
});

adminApi.get("/me", async (c) => {
  return c.json({ user_id: c.get("userId"), role: c.get("role"), admin: await isFullAdmin(c) });
});
