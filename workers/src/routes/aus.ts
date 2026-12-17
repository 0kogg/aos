import { Hono } from "hono";
import type { AppEnv } from "../types";
import { adminRequired, authRequired, optionalAuth } from "../middleware";
import { nowSec, ulid } from "../lib/ids";
import { cleanText, optionalText, parseBooleanFlag, parseLimit } from "../lib/http";

export const aus = new Hono<AppEnv>();

interface ReleaseRow {
  id: string;
  channel: string;
  version: string;
  target: string;
  arch: string;
  min_version: string | null;
  release_date: string;
  changelog: string | null;
  manifest: string;
  published: number;
  created_at: number;
}

function publicRelease(row: ReleaseRow, includeManifest = true) {
  let manifest: unknown = undefined;
  if (includeManifest) {
    try {
      manifest = JSON.parse(row.manifest);
    } catch {
      manifest = row.manifest;
    }
  }
  return {
    id: row.id,
    channel: row.channel,
    version: row.version,
    target: row.target,
    arch: row.arch,
    min_version: row.min_version,
    release_date: row.release_date,
    changelog: row.changelog,
    ...(includeManifest ? { manifest } : {}),
    published: Boolean(row.published),
    created_at: row.created_at,
  };
}

const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/;

aus.get("/latest", async (c) => {
  const channel = (c.req.query("channel") ?? "stable").toLowerCase();
  const target = (c.req.query("target") ?? "desktop").toLowerCase();
  const arch = (c.req.query("arch") ?? "amd64").toLowerCase();
  const current = c.req.query("current");

  const row = await c.env.DB.prepare(
    `SELECT id, channel, version, target, arch, min_version, release_date,
            changelog, manifest, published, created_at
     FROM aus_releases
     WHERE channel = ? AND target = ? AND arch = ? AND published = 1
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
  )
    .bind(channel, target, arch)
    .first<ReleaseRow>();

  if (!row) return c.json({ error: "no release found" }, 404);
  const updateAvailable = current ? row.version !== current : true;
  return c.json({
    update_available: updateAvailable,
    release: publicRelease(row),
  });
});

aus.get("/releases", async (c) => {
  const channel = c.req.query("channel");
  const target = c.req.query("target");
  const limit = parseLimit(c.req.query("limit"), 20, 100);
  const clauses = ["published = 1"];
  const binds: unknown[] = [];
  if (channel) {
    clauses.push("channel = ?");
    binds.push(channel.toLowerCase());
  }
  if (target) {
    clauses.push("target = ?");
    binds.push(target.toLowerCase());
  }
  const { results } = await c.env.DB.prepare(
    `SELECT id, channel, version, target, arch, min_version, release_date,
            changelog, manifest, published, created_at
     FROM aus_releases
     WHERE ${clauses.join(" AND ")}
     ORDER BY created_at DESC LIMIT ?`,
  )
    .bind(...binds, limit)
    .all<ReleaseRow>();
  return c.json({
    releases: results.map((r) => publicRelease(r, false)),
  });
});

aus.get("/releases/:id", async (c) => {
  const row = await c.env.DB.prepare(
    `SELECT id, channel, version, target, arch, min_version, release_date,
            changelog, manifest, published, created_at
     FROM aus_releases WHERE id = ?`,
  )
    .bind(c.req.param("id"))
    .first<ReleaseRow>();
  if (!row || !row.published) return c.json({ error: "release not found" }, 404);
  return c.json({ release: publicRelease(row) });
});

interface ReleaseBody {
  channel?: string;
  version?: string;
  target?: string;
  arch?: string;
  min_version?: string | null;
  release_date?: string;
  changelog?: string | null;
  manifest?: unknown;
  published?: boolean;
}

aus.post("/admin/releases", authRequired, adminRequired, async (c) => {
  let body: ReleaseBody;
  try {
    body = await c.req.json<ReleaseBody>();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }

  const version = cleanText(body.version, 64);
  if (!version || !VERSION_RE.test(version)) {
    return c.json({ error: "version must be semver (e.g. 1.2.3)" }, 400);
  }
  const channel = (optionalText(body.channel, 32) ?? "stable").toLowerCase();
  const target = (optionalText(body.target, 32) ?? "desktop").toLowerCase();
  const arch = (optionalText(body.arch, 16) ?? "amd64").toLowerCase();
  const minVersion = optionalText(body.min_version, 64);
  if (minVersion === null) return c.json({ error: "invalid min_version" }, 400);
  if (minVersion && !VERSION_RE.test(minVersion)) {
    return c.json({ error: "min_version must be semver" }, 400);
  }
  const changelog = optionalText(body.changelog, 20000);
  if (changelog === null) return c.json({ error: "changelog too long" }, 400);

  if (body.manifest === undefined || body.manifest === null) {
    return c.json({ error: "manifest required" }, 400);
  }
  const manifest =
    typeof body.manifest === "string" ? body.manifest : JSON.stringify(body.manifest);
  if (manifest.length > 100_000) {
    return c.json({ error: "manifest too large" }, 400);
  }

  const id = ulid();
  const now = nowSec();
  const releaseDate =
    cleanText(body.release_date, 64) ?? new Date().toISOString();

  try {
    await c.env.DB.prepare(
      `INSERT INTO aus_releases
         (id, channel, version, target, arch, min_version, release_date,
          changelog, manifest, published, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        id,
        channel,
        version,
        target,
        arch,
        minVersion ?? null,
        releaseDate,
        changelog ?? null,
        manifest,
        body.published === false ? 0 : 1,
        now,
      )
      .run();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("UNIQUE")) {
      return c.json(
        { error: "release with this channel/version/target/arch already exists" },
        409,
      );
    }
    throw err;
  }

  const row = await c.env.DB.prepare(
    `SELECT id, channel, version, target, arch, min_version, release_date,
            changelog, manifest, published, created_at
     FROM aus_releases WHERE id = ?`,
  )
    .bind(id)
    .first<ReleaseRow>();
  return c.json({ release: row ? publicRelease(row) : { id } }, 201);
});

aus.patch("/admin/releases/:id", authRequired, adminRequired, async (c) => {
  const id = c.req.param("id");
  let body: { published?: boolean; changelog?: string | null };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }

  const row = await c.env.DB.prepare(
    "SELECT published, changelog FROM aus_releases WHERE id = ?",
  )
    .bind(id)
    .first<{ published: number; changelog: string | null }>();
  if (!row) return c.json({ error: "release not found" }, 404);

  let published = row.published;
  let changelog = row.changelog;
  if (body.published !== undefined) published = parseBooleanFlag(body.published) ? 1 : 0;
  if (body.changelog !== undefined) {
    if (body.changelog === null) changelog = null;
    else {
      const cleaned = cleanText(body.changelog, 20000);
      if (cleaned === null) return c.json({ error: "invalid changelog" }, 400);
      changelog = cleaned;
    }
  }

  await c.env.DB.prepare(
    "UPDATE aus_releases SET published = ?, changelog = ? WHERE id = ?",
  )
    .bind(published, changelog, id)
    .run();
  return c.json({ ok: true, id, published: Boolean(published) });
});

aus.delete("/admin/releases/:id", authRequired, adminRequired, async (c) => {
  const result = await c.env.DB.prepare(
    "UPDATE aus_releases SET published = 0 WHERE id = ?",
  )
    .bind(c.req.param("id"))
    .run();
  if (!result.meta.changes) return c.json({ error: "release not found" }, 404);
  return c.json({ ok: true });
});

aus.post("/report", optionalAuth, async (c) => {
  let body: {
    from_version?: string;
    to_version?: string;
    status?: string;
    error?: string;
    device_id?: string;
  };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  const fromVersion = optionalText(body.from_version, 64);
  const toVersion = optionalText(body.to_version, 64);
  const status = cleanText(body.status, 32);
  const error = optionalText(body.error, 2000);
  const deviceId = optionalText(body.device_id, 64);
  if (fromVersion === null || toVersion === null || error === null || deviceId === null) {
    return c.json({ error: "invalid report field" }, 400);
  }
  if (!status) return c.json({ error: "status required" }, 400);

  await c.env.DB.prepare(
    `INSERT INTO aus_update_reports
       (user_id, device_id, from_version, to_version, status, error, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      c.get("userId") ?? null,
      deviceId ?? null,
      fromVersion ?? null,
      toVersion ?? null,
      status,
      error ?? null,
      nowSec(),
    )
    .run();
  return c.json({ ok: true });
});
