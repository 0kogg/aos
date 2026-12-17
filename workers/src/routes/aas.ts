import { Hono } from "hono";
import type { AppEnv } from "../types";
import { authRequired } from "../middleware";
import { nowSec, ulid } from "../lib/ids";
import {
  cleanText,
  optionalHttpUrl,
  optionalText,
  parseLimit,
  parseOffset,
} from "../lib/http";

export const aas = new Hono<AppEnv>();

const PACKAGE_RE = /^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+$/;
const APP_STATUSES = new Set(["published", "draft", "unlisted"]);

interface AppRow {
  id: string;
  package_name: string;
  developer_id: string;
  name: string;
  summary: string | null;
  description: string | null;
  category: string;
  license: string | null;
  source_url: string | null;
  website_url: string | null;
  status: string;
  created_at: number;
  updated_at: number;
  latest_version?: string | null;
  latest_version_code?: number | null;
  latest_arch?: string | null;
  latest_file_size?: number | null;
}

interface VersionRow {
  id: string;
  app_id: string;
  version_code: number;
  version_name: string;
  min_os_version: string | null;
  target_os_version: string | null;
  arch: string;
  file_key: string;
  file_size: number;
  sha256: string;
  signature: string | null;
  changelog: string | null;
  status: string;
  created_at: number;
}

function publicApp(row: AppRow) {
  return {
    id: row.id,
    package_name: row.package_name,
    developer_id: row.developer_id,
    name: row.name,
    summary: row.summary,
    description: row.description,
    category: row.category,
    license: row.license,
    source_url: row.source_url,
    website_url: row.website_url,
    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at,
    latest_version: row.latest_version
      ? {
          version_name: row.latest_version,
          version_code: row.latest_version_code,
          arch: row.latest_arch,
          file_size: row.latest_file_size,
        }
      : null,
  };
}

const APP_SELECT = `
  SELECT a.id, a.package_name, a.developer_id, a.name, a.summary, a.description,
         a.category, a.license, a.source_url, a.website_url, a.status,
         a.created_at, a.updated_at,
         v.version_name AS latest_version,
         v.version_code AS latest_version_code,
         v.arch AS latest_arch,
         v.file_size AS latest_file_size
  FROM aas_apps a
  LEFT JOIN aas_versions v ON v.id = (
    SELECT v2.id FROM aas_versions v2
    WHERE v2.app_id = a.id AND v2.status = 'published'
    ORDER BY v2.version_code DESC LIMIT 1
  )
`;

async function loadApp(db: D1Database, id: string): Promise<AppRow | null> {
  return db
    .prepare(`${APP_SELECT} WHERE a.id = ?`)
    .bind(id)
    .first<AppRow>();
}

async function canManageApp(
  db: D1Database,
  appId: string,
  userId: string,
  role: string,
): Promise<AppRow | null> {
  const app = await db
    .prepare(
      `SELECT id, package_name, developer_id, name, summary, description,
              category, license, source_url, website_url, status,
              created_at, updated_at
       FROM aas_apps WHERE id = ?`,
    )
    .bind(appId)
    .first<AppRow>();
  if (!app) return null;
  if (app.developer_id !== userId && role !== "admin" && role !== "moderator") {
    return null;
  }
  return app;
}

aas.get("/apps", async (c) => {
  const limit = parseLimit(c.req.query("limit"), 50, 100);
  const offset = parseOffset(c.req.query("offset"));
  const category = c.req.query("category")?.toLowerCase();
  const search = c.req.query("search")?.trim();

  const clauses = ["a.status = 'published'"];
  const binds: unknown[] = [];
  if (category) {
    clauses.push("LOWER(a.category) = ?");
    binds.push(category);
  }
  if (search) {
    clauses.push("(a.name LIKE ? OR a.package_name LIKE ? OR a.summary LIKE ?)");
    const pattern = `%${search.slice(0, 64)}%`;
    binds.push(pattern, pattern, pattern);
  }

  const { results } = await c.env.DB.prepare(
    `${APP_SELECT} WHERE ${clauses.join(" AND ")}
     ORDER BY a.updated_at DESC LIMIT ? OFFSET ?`,
  )
    .bind(...binds, limit, offset)
    .all<AppRow>();

  const count = await c.env.DB.prepare(
    `SELECT COUNT(*) AS total FROM aas_apps a WHERE ${clauses.join(" AND ")}`,
  )
    .bind(...binds)
    .first<{ total: number }>();

  return c.json({
    apps: results.map(publicApp),
    total: count?.total ?? results.length,
    limit,
    offset,
  });
});

aas.get("/apps/:id", async (c) => {
  const key = c.req.param("id");
  const row = await c.env.DB.prepare(
    `${APP_SELECT} WHERE (a.id = ? OR a.package_name = ?) AND a.status = 'published'`,
  )
    .bind(key, key)
    .first<AppRow>();
  if (!row) return c.json({ error: "app not found" }, 404);

  const rating = await c.env.DB.prepare(
    `SELECT COUNT(*) AS count, COALESCE(AVG(rating), 0) AS average
     FROM aas_ratings WHERE app_id = ?`,
  )
    .bind(row.id)
    .first<{ count: number; average: number }>();

  return c.json({
    app: publicApp(row),
    rating: {
      count: rating?.count ?? 0,
      average: Math.round((rating?.average ?? 0) * 100) / 100,
    },
  });
});

aas.get("/apps/:id/versions", async (c) => {
  const key = c.req.param("id");
  const app = await c.env.DB.prepare(
    "SELECT id FROM aas_apps WHERE (id = ? OR package_name = ?) AND status = 'published'",
  )
    .bind(key, key)
    .first<{ id: string }>();
  if (!app) return c.json({ error: "app not found" }, 404);

  const limit = parseLimit(c.req.query("limit"), 20, 100);
  const { results } = await c.env.DB.prepare(
    `SELECT id, app_id, version_code, version_name, min_os_version, target_os_version,
            arch, file_key, file_size, sha256, signature, changelog, status, created_at
     FROM aas_versions
     WHERE app_id = ? AND status = 'published'
     ORDER BY version_code DESC LIMIT ?`,
  )
    .bind(app.id, limit)
    .all<VersionRow>();

  return c.json({ app_id: app.id, versions: results });
});

interface CreateAppBody {
  package_name?: string;
  name?: string;
  summary?: string | null;
  description?: string | null;
  category?: string;
  license?: string | null;
  source_url?: string | null;
  website_url?: string | null;
}

aas.post("/apps", authRequired, async (c) => {
  let body: CreateAppBody;
  try {
    body = await c.req.json<CreateAppBody>();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }

  const packageName = cleanText(body.package_name, 128)?.toLowerCase();
  if (!packageName || !PACKAGE_RE.test(packageName)) {
    return c.json(
      { error: "package_name must be reverse-DNS (e.g. dev.aurora.notes)" },
      400,
    );
  }
  const name = cleanText(body.name, 64);
  if (!name) return c.json({ error: "name required (<= 64 chars)" }, 400);

  const fields = {
    summary: optionalText(body.summary, 256),
    description: optionalText(body.description, 20000),
    category: optionalText(body.category, 32),
    license: optionalText(body.license, 64),
    source_url: optionalHttpUrl(body.source_url, 512),
    website_url: optionalHttpUrl(body.website_url, 512),
  };
  for (const [field, value] of Object.entries(fields)) {
    if (value === null) return c.json({ error: `invalid ${field}` }, 400);
  }

  const id = ulid();
  const now = nowSec();
  try {
    await c.env.DB.prepare(
      `INSERT INTO aas_apps
         (id, package_name, developer_id, name, summary, description, category,
          license, source_url, website_url, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'published', ?, ?)`,
    )
      .bind(
        id,
        packageName,
        c.get("userId"),
        name,
        fields.summary ?? null,
        fields.description ?? null,
        (fields.category ?? "other").toLowerCase(),
        fields.license ?? null,
        fields.source_url ?? null,
        fields.website_url ?? null,
        now,
        now,
      )
      .run();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("UNIQUE")) {
      return c.json({ error: "package_name already registered" }, 409);
    }
    throw err;
  }

  const app = await loadApp(c.env.DB, id);
  return c.json({ app: app ? publicApp(app) : { id } }, 201);
});

aas.patch("/apps/:id", authRequired, async (c) => {
  const app = await canManageApp(
    c.env.DB,
    c.req.param("id"),
    c.get("userId"),
    c.get("role"),
  );
  if (!app) return c.json({ error: "app not found or not owned by you" }, 404);

  let body: Partial<CreateAppBody> & { status?: string };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }

  const next = {
    name: app.name,
    summary: app.summary,
    description: app.description,
    category: app.category,
    license: app.license,
    source_url: app.source_url,
    website_url: app.website_url,
    status: app.status,
  };

  if (body.name !== undefined) {
    const name = cleanText(body.name, 64);
    if (!name) return c.json({ error: "invalid name" }, 400);
    next.name = name;
  }
  for (const field of ["summary", "description", "category", "license", "source_url", "website_url"] as const) {
    if (body[field] === undefined) continue;
    const max =
      field === "description" ? 20000 : field === "summary" ? 256 : field === "source_url" || field === "website_url" ? 512 : 64;
    if (body[field] === null) {
      if (field === "category") return c.json({ error: "category cannot be null" }, 400);
      next[field] = null;
      continue;
    }
    if (field === "source_url" || field === "website_url") {
      const url = optionalHttpUrl(body[field], 512);
      if (url === null || url === undefined) {
        return c.json({ error: `invalid ${field} (http/https URL)` }, 400);
      }
      next[field] = url;
      continue;
    }
    const cleaned = cleanText(body[field], max);
    if (cleaned === null) return c.json({ error: `invalid ${field}` }, 400);
    next[field] = field === "category" ? cleaned.toLowerCase() : cleaned;
  }
  if (body.status !== undefined) {
    if (!APP_STATUSES.has(body.status)) {
      return c.json({ error: "status must be published, draft or unlisted" }, 400);
    }
    next.status = body.status;
  }

  await c.env.DB.prepare(
    `UPDATE aas_apps SET name = ?, summary = ?, description = ?, category = ?,
       license = ?, source_url = ?, website_url = ?, status = ?, updated_at = ?
     WHERE id = ?`,
  )
    .bind(
      next.name,
      next.summary,
      next.description,
      next.category,
      next.license,
      next.source_url,
      next.website_url,
      next.status,
      nowSec(),
      app.id,
    )
    .run();

  const updated = await loadApp(c.env.DB, app.id);
  return c.json({ app: updated ? publicApp(updated) : null });
});

aas.delete("/apps/:id", authRequired, async (c) => {
  const app = await canManageApp(
    c.env.DB,
    c.req.param("id"),
    c.get("userId"),
    c.get("role"),
  );
  if (!app) return c.json({ error: "app not found or not owned by you" }, 404);
  await c.env.DB.prepare("UPDATE aas_apps SET status = 'unlisted', updated_at = ? WHERE id = ?")
    .bind(nowSec(), app.id)
    .run();
  return c.json({ ok: true });
});

interface VersionBody {
  version_code?: number;
  version_name?: string;
  min_os_version?: string | null;
  target_os_version?: string | null;
  arch?: string;
  file_key?: string;
  file_size?: number;
  sha256?: string;
  signature?: string | null;
  changelog?: string | null;
  status?: string;
}

const VERSION_STATUSES = new Set(["published", "draft"]);

aas.post("/apps/:id/versions", authRequired, async (c) => {
  const app = await canManageApp(
    c.env.DB,
    c.req.param("id"),
    c.get("userId"),
    c.get("role"),
  );
  if (!app) return c.json({ error: "app not found or not owned by you" }, 404);

  let body: VersionBody;
  try {
    body = await c.req.json<VersionBody>();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }

  if (!Number.isInteger(body.version_code) || (body.version_code as number) < 1) {
    return c.json({ error: "version_code must be a positive integer" }, 400);
  }
  const versionName = cleanText(body.version_name, 32);
  if (!versionName) return c.json({ error: "version_name required" }, 400);
  const fileKey = cleanText(body.file_key, 512);
  if (!fileKey) return c.json({ error: "file_key required" }, 400);
  if (!Number.isInteger(body.file_size) || (body.file_size as number) <= 0) {
    return c.json({ error: "file_size must be a positive integer" }, 400);
  }
  const sha256 = cleanText(body.sha256, 64)?.toLowerCase();
  if (!sha256 || !/^[0-9a-f]{64}$/.test(sha256)) {
    return c.json({ error: "sha256 must be 64 hex characters" }, 400);
  }

  const minOs = optionalText(body.min_os_version, 32);
  const targetOs = optionalText(body.target_os_version, 32);
  const signature = optionalText(body.signature, 4096);
  const changelog = optionalText(body.changelog, 20000);
  if (minOs === null || targetOs === null || signature === null || changelog === null) {
    return c.json({ error: "invalid version metadata" }, 400);
  }
  const arch = (optionalText(body.arch, 16) ?? "amd64").toLowerCase();
  const status = body.status ?? "published";
  if (!VERSION_STATUSES.has(status)) {
    return c.json({ error: "status must be published or draft" }, 400);
  }

  const id = ulid();
  try {
    await c.env.DB.prepare(
      `INSERT INTO aas_versions
         (id, app_id, version_code, version_name, min_os_version, target_os_version,
          arch, file_key, file_size, sha256, signature, changelog, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        id,
        app.id,
        body.version_code,
        versionName,
        minOs ?? null,
        targetOs ?? null,
        arch,
        fileKey,
        body.file_size,
        sha256,
        signature ?? null,
        changelog ?? null,
        status,
        nowSec(),
      )
      .run();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("UNIQUE")) {
      return c.json({ error: "version_code already exists for this app" }, 409);
    }
    throw err;
  }

  await c.env.DB.prepare("UPDATE aas_apps SET updated_at = ? WHERE id = ?")
    .bind(nowSec(), app.id)
    .run();

  const version = await c.env.DB.prepare(
    `SELECT id, app_id, version_code, version_name, min_os_version, target_os_version,
            arch, file_key, file_size, sha256, signature, changelog, status, created_at
     FROM aas_versions WHERE id = ?`,
  )
    .bind(id)
    .first<VersionRow>();
  return c.json({ version }, 201);
});

async function resolveAppId(db: D1Database, key: string): Promise<string | null> {
  const app = await db
    .prepare(
      "SELECT id FROM aas_apps WHERE (id = ? OR package_name = ?) AND status = 'published'",
    )
    .bind(key, key)
    .first<{ id: string }>();
  return app?.id ?? null;
}

aas.get("/apps/:id/ratings", async (c) => {
  const appId = await resolveAppId(c.env.DB, c.req.param("id"));
  if (!appId) return c.json({ error: "app not found" }, 404);

  const summary = await c.env.DB.prepare(
    `SELECT COUNT(*) AS count, COALESCE(AVG(rating), 0) AS average
     FROM aas_ratings WHERE app_id = ?`,
  )
    .bind(appId)
    .first<{ count: number; average: number }>();

  const { results } = await c.env.DB.prepare(
    `SELECT r.user_id, r.rating, r.review, r.created_at, r.updated_at,
            u.handle, u.display_name
     FROM aas_ratings r
     LEFT JOIN aip_users u ON u.id = r.user_id
     WHERE r.app_id = ?
     ORDER BY r.updated_at DESC LIMIT 100`,
  )
    .bind(appId)
    .all();

  return c.json({
    app_id: appId,
    count: summary?.count ?? 0,
    average: Math.round((summary?.average ?? 0) * 100) / 100,
    ratings: results,
  });
});

aas.post("/apps/:id/ratings", authRequired, async (c) => {
  const appId = await resolveAppId(c.env.DB, c.req.param("id"));
  if (!appId) return c.json({ error: "app not found" }, 404);

  let body: { rating?: number; review?: string | null };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  if (!Number.isInteger(body.rating) || (body.rating as number) < 1 || (body.rating as number) > 5) {
    return c.json({ error: "rating must be an integer 1..5" }, 400);
  }
  const review = optionalText(body.review, 4000);
  if (review === null) return c.json({ error: "review too long" }, 400);

  const now = nowSec();
  await c.env.DB.prepare(
    `INSERT INTO aas_ratings (app_id, user_id, rating, review, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(app_id, user_id) DO UPDATE SET
       rating = excluded.rating,
       review = excluded.review,
       updated_at = excluded.updated_at`,
  )
    .bind(appId, c.get("userId"), body.rating, review ?? null, now, now)
    .run();
  return c.json({ ok: true });
});

aas.delete("/apps/:id/ratings/me", authRequired, async (c) => {
  const appId = await resolveAppId(c.env.DB, c.req.param("id"));
  if (!appId) return c.json({ error: "app not found" }, 404);
  await c.env.DB.prepare("DELETE FROM aas_ratings WHERE app_id = ? AND user_id = ?")
    .bind(appId, c.get("userId"))
    .run();
  return c.json({ ok: true });
});
