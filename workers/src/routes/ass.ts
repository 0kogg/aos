import { Hono } from "hono";
import type { AppEnv } from "../types";
import { authRequired, optionalAuth } from "../middleware";
import { nowSec, ulid } from "../lib/ids";
import {
  cleanText,
  optionalText,
  parseLimit,
  parseOffset,
} from "../lib/http";

export const ass = new Hono<AppEnv>();

// `social_enabled` is toggled from the admin panel settings page.
ass.use("*", async (c, next) => {
  const row = await c.env.DB.prepare(
    "SELECT value FROM aip_config WHERE key = 'social_enabled'",
  ).first<{ value: string }>();
  if (row?.value === "false") {
    return c.json({ error: "social is disabled" }, 503);
  }
  await next();
});

const VISIBILITIES = new Set(["public", "unlisted", "followers"]);

interface PostRow {
  id: string;
  author_id: string;
  content: string;
  reply_to: string | null;
  visibility: string;
  created_at: number;
  updated_at: number;
  like_count: number;
  reply_count: number;
  author_handle: string | null;
  author_display_name: string | null;
  liked_by_me?: number;
}

const POST_SELECT = `
  SELECT p.id, p.author_id, p.content, p.reply_to, p.visibility,
         p.created_at, p.updated_at,
         (SELECT COUNT(*) FROM ass_post_likes l WHERE l.post_id = p.id) AS like_count,
         (SELECT COUNT(*) FROM ass_posts r WHERE r.reply_to = p.id AND r.deleted_at IS NULL) AS reply_count,
         u.handle AS author_handle, u.display_name AS author_display_name
  FROM ass_posts p
  LEFT JOIN aip_users u ON u.id = p.author_id
`;

function publicPost(row: PostRow, viewerId?: string) {
  return {
    id: row.id,
    author_id: row.author_id,
    author_handle: row.author_handle,
    author_display_name: row.author_display_name,
    content: row.content,
    reply_to: row.reply_to,
    visibility: row.visibility,
    created_at: row.created_at,
    updated_at: row.updated_at,
    like_count: row.like_count,
    reply_count: row.reply_count,
    liked_by_me: Boolean(row.liked_by_me),
    is_mine: viewerId === row.author_id,
  };
}

async function attachLikes(
  db: D1Database,
  rows: PostRow[],
  viewerId?: string,
): Promise<PostRow[]> {
  if (!viewerId || rows.length === 0) return rows;
  const placeholders = rows.map(() => "?").join(",");
  const { results } = await db
    .prepare(
      `SELECT post_id FROM ass_post_likes WHERE user_id = ? AND post_id IN (${placeholders})`,
    )
    .bind(viewerId, ...rows.map((r) => r.id))
    .all<{ post_id: string }>();
  const liked = new Set(results.map((r) => r.post_id));
  return rows.map((r) => ({ ...r, liked_by_me: liked.has(r.id) ? 1 : 0 }));
}

async function canViewPost(
  db: D1Database,
  post: { author_id: string; visibility: string },
  viewerId?: string,
): Promise<boolean> {
  if (post.visibility === "public" || post.visibility === "unlisted") return true;
  if (!viewerId) return false;
  if (viewerId === post.author_id) return true;
  if (post.visibility !== "followers") return false;
  const follows = await db
    .prepare("SELECT 1 AS x FROM ass_follows WHERE follower_id = ? AND followee_id = ?")
    .bind(viewerId, post.author_id)
    .first<{ x: number }>();
  return Boolean(follows);
}

async function cursorClause(
  db: D1Database,
  before: string | undefined,
): Promise<{ sql: string; binds: unknown[] }> {
  if (!before) return { sql: "", binds: [] };
  const row = await db
    .prepare("SELECT created_at FROM ass_posts WHERE id = ?")
    .bind(before)
    .first<{ created_at: number }>();
  if (!row) return { sql: "AND 0", binds: [] };
  return {
    sql: "AND (p.created_at < ? OR (p.created_at = ? AND p.id < ?))",
    binds: [row.created_at, row.created_at, before],
  };
}

/* ------------------------------------------------------------------ */
/* Profiles                                                            */
/* ------------------------------------------------------------------ */

interface ProfileBody {
  bio?: string | null;
  avatar_key?: string | null;
  status?: string | null;
  links?: unknown;
}

function normalizeLinks(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) && typeof raw !== "object") return null;
  const encoded = JSON.stringify(raw);
  return encoded.length <= 4000 ? encoded : null;
}

ass.get("/profiles/:userId", optionalAuth, async (c) => {
  const userId = c.req.param("userId");
  const user = await c.env.DB.prepare(
    "SELECT id, handle, display_name FROM aip_users WHERE id = ?",
  )
    .bind(userId)
    .first<{ id: string; handle: string; display_name: string | null }>();
  if (!user) return c.json({ error: "user not found" }, 404);

  const profile = await c.env.DB.prepare(
    "SELECT bio, avatar_key, status, links, created_at, updated_at FROM ass_profiles WHERE user_id = ?",
  )
    .bind(userId)
    .first<{
      bio: string | null;
      avatar_key: string | null;
      status: string | null;
      links: string | null;
      created_at: number;
      updated_at: number;
    }>();

  const counts = await c.env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM ass_follows WHERE followee_id = ?) AS followers,
       (SELECT COUNT(*) FROM ass_follows WHERE follower_id = ?) AS following,
       (SELECT COUNT(*) FROM ass_posts WHERE author_id = ? AND deleted_at IS NULL) AS posts`,
  )
    .bind(userId, userId, userId)
    .first<{ followers: number; following: number; posts: number }>();

  const viewerId = c.get("userId");
  let isFollowing = false;
  if (viewerId && viewerId !== userId) {
    const row = await c.env.DB.prepare(
      "SELECT 1 AS x FROM ass_follows WHERE follower_id = ? AND followee_id = ?",
    )
      .bind(viewerId, userId)
      .first<{ x: number }>();
    isFollowing = Boolean(row);
  }

  let links: unknown = [];
  if (profile?.links) {
    try {
      links = JSON.parse(profile.links);
    } catch {
      links = [];
    }
  }

  return c.json({
    user_id: user.id,
    handle: user.handle,
    display_name: user.display_name,
    bio: profile?.bio ?? null,
    avatar_key: profile?.avatar_key ?? null,
    status: profile?.status ?? null,
    links,
    followers: counts?.followers ?? 0,
    following: counts?.following ?? 0,
    posts: counts?.posts ?? 0,
    is_following: isFollowing,
    created_at: profile?.created_at ?? null,
    updated_at: profile?.updated_at ?? null,
  });
});

ass.put("/profiles/me", authRequired, async (c) => {
  let body: ProfileBody;
  try {
    body = await c.req.json<ProfileBody>();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }

  const userId = c.get("userId");
  const current = await c.env.DB.prepare(
    "SELECT bio, avatar_key, status, links FROM ass_profiles WHERE user_id = ?",
  )
    .bind(userId)
    .first<{
      bio: string | null;
      avatar_key: string | null;
      status: string | null;
      links: string | null;
    }>();

  const bio = body.bio === undefined ? current?.bio ?? null : optionalText(body.bio, 500);
  const avatarKey =
    body.avatar_key === undefined ? current?.avatar_key ?? null : optionalText(body.avatar_key, 512);
  const status = body.status === undefined ? current?.status ?? null : optionalText(body.status, 128);
  const links = body.links === undefined ? current?.links ?? null : normalizeLinks(body.links);
  if (body.bio !== undefined && body.bio !== null && bio === null) {
    return c.json({ error: "invalid bio" }, 400);
  }
  if (
    body.avatar_key !== undefined &&
    body.avatar_key !== null &&
    avatarKey === null
  ) {
    return c.json({ error: "invalid avatar_key" }, 400);
  }
  if (body.status !== undefined && body.status !== null && status === null) {
    return c.json({ error: "invalid status" }, 400);
  }
  if (body.links !== undefined && body.links !== null && links === null) {
    return c.json({ error: "links must be a JSON object/array <= 4000 chars" }, 400);
  }

  const now = nowSec();
  await c.env.DB.prepare(
    `INSERT INTO ass_profiles (user_id, bio, avatar_key, status, links, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       bio = excluded.bio,
       avatar_key = excluded.avatar_key,
       status = excluded.status,
       links = excluded.links,
       updated_at = excluded.updated_at`,
  )
    .bind(userId, bio, avatarKey, status, links, now, now)
    .run();

  return c.json({ ok: true, bio, avatar_key: avatarKey, status, links });
});

/* ------------------------------------------------------------------ */
/* Follows                                                             */
/* ------------------------------------------------------------------ */

ass.post("/follows/:userId", authRequired, async (c) => {
  const target = c.req.param("userId");
  const userId = c.get("userId");
  if (target === userId) return c.json({ error: "cannot follow yourself" }, 400);

  const exists = await c.env.DB.prepare("SELECT 1 AS x FROM aip_users WHERE id = ?")
    .bind(target)
    .first<{ x: number }>();
  if (!exists) return c.json({ error: "user not found" }, 404);

  await c.env.DB.prepare(
    "INSERT INTO ass_follows (follower_id, followee_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
  )
    .bind(userId, target, nowSec())
    .run();
  return c.json({ ok: true, following: true });
});

ass.delete("/follows/:userId", authRequired, async (c) => {
  await c.env.DB.prepare(
    "DELETE FROM ass_follows WHERE follower_id = ? AND followee_id = ?",
  )
    .bind(c.get("userId"), c.req.param("userId"))
    .run();
  return c.json({ ok: true, following: false });
});

ass.get("/profiles/:userId/followers", async (c) => {
  const limit = parseLimit(c.req.query("limit"), 50, 100);
  const offset = parseOffset(c.req.query("offset"));
  const { results } = await c.env.DB.prepare(
    `SELECT u.id AS user_id, u.handle, u.display_name, f.created_at
     FROM ass_follows f JOIN aip_users u ON u.id = f.follower_id
     WHERE f.followee_id = ? ORDER BY f.created_at DESC LIMIT ? OFFSET ?`,
  )
    .bind(c.req.param("userId"), limit, offset)
    .all();
  return c.json({ users: results });
});

ass.get("/profiles/:userId/following", async (c) => {
  const limit = parseLimit(c.req.query("limit"), 50, 100);
  const offset = parseOffset(c.req.query("offset"));
  const { results } = await c.env.DB.prepare(
    `SELECT u.id AS user_id, u.handle, u.display_name, f.created_at
     FROM ass_follows f JOIN aip_users u ON u.id = f.followee_id
     WHERE f.follower_id = ? ORDER BY f.created_at DESC LIMIT ? OFFSET ?`,
  )
    .bind(c.req.param("userId"), limit, offset)
    .all();
  return c.json({ users: results });
});

/* ------------------------------------------------------------------ */
/* Posts                                                               */
/* ------------------------------------------------------------------ */

interface CreatePostBody {
  content?: string;
  reply_to?: string | null;
  visibility?: string;
}

ass.post("/posts", authRequired, async (c) => {
  let body: CreatePostBody;
  try {
    body = await c.req.json<CreatePostBody>();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  const content = cleanText(body.content, 2000);
  if (!content) return c.json({ error: "content required (<= 2000 chars)" }, 400);
  const visibility = body.visibility ?? "public";
  if (!VISIBILITIES.has(visibility)) {
    return c.json({ error: "visibility must be public, unlisted or followers" }, 400);
  }
  const replyTo = body.reply_to?.trim() || null;
  if (replyTo) {
    const parent = await c.env.DB.prepare(
      "SELECT id FROM ass_posts WHERE id = ? AND deleted_at IS NULL",
    )
      .bind(replyTo)
      .first<{ id: string }>();
    if (!parent) return c.json({ error: "reply_to post not found" }, 404);
  }

  const id = ulid();
  const now = nowSec();
  await c.env.DB.prepare(
    `INSERT INTO ass_posts (id, author_id, content, reply_to, visibility, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, c.get("userId"), content, replyTo, visibility, now, now)
    .run();

  const row = await c.env.DB.prepare(`${POST_SELECT} WHERE p.id = ? AND p.deleted_at IS NULL`)
    .bind(id)
    .first<PostRow>();
  return c.json({ post: row ? publicPost(row, c.get("userId")) : null }, 201);
});

ass.get("/posts", optionalAuth, async (c) => {
  const limit = parseLimit(c.req.query("limit"), 25, 100);
  const author = c.req.query("author_id");
  const replyTo = c.req.query("reply_to");
  const cursor = await cursorClause(c.env.DB, c.req.query("before"));

  const clauses = ["p.deleted_at IS NULL", "p.visibility = 'public'"];
  const binds: unknown[] = [];
  if (author) {
    clauses.push("p.author_id = ?");
    binds.push(author);
  }
  if (replyTo) {
    clauses.push("p.reply_to = ?");
    binds.push(replyTo);
  } else if (c.req.query("include_replies") !== "true") {
    clauses.push("p.reply_to IS NULL");
  }
  clauses.push("1 = 1 " + cursor.sql);

  const { results } = await c.env.DB.prepare(
    `${POST_SELECT} WHERE ${clauses.join(" AND ")}
     ORDER BY p.created_at DESC, p.id DESC LIMIT ?`,
  )
    .bind(...binds, ...cursor.binds, limit)
    .all<PostRow>();

  const viewerId = c.get("userId");
  const posts = await attachLikes(c.env.DB, results, viewerId);
  const last = posts[posts.length - 1];
  return c.json({
    posts: posts.map((p) => publicPost(p, viewerId)),
    next_before: posts.length === limit && last ? last.id : null,
  });
});

ass.get("/feed", authRequired, async (c) => {
  const limit = parseLimit(c.req.query("limit"), 25, 100);
  const userId = c.get("userId");
  const cursor = await cursorClause(c.env.DB, c.req.query("before"));

  const { results } = await c.env.DB.prepare(
    `${POST_SELECT}
     WHERE p.deleted_at IS NULL
       AND (
         p.author_id = ?
         OR (
           p.visibility IN ('public', 'followers')
           AND EXISTS (
             SELECT 1 FROM ass_follows f
             WHERE f.follower_id = ? AND f.followee_id = p.author_id
           )
         )
       )
       ${cursor.sql}
     ORDER BY p.created_at DESC, p.id DESC LIMIT ?`,
  )
    .bind(userId, userId, ...cursor.binds, limit)
    .all<PostRow>();

  const posts = await attachLikes(c.env.DB, results, userId);
  const last = posts[posts.length - 1];
  return c.json({
    posts: posts.map((p) => publicPost(p, userId)),
    next_before: posts.length === limit && last ? last.id : null,
  });
});

ass.get("/posts/:id", optionalAuth, async (c) => {
  const viewerId = c.get("userId");
  const row = await c.env.DB.prepare(
    `${POST_SELECT} WHERE p.id = ? AND p.deleted_at IS NULL`,
  )
    .bind(c.req.param("id"))
    .first<PostRow>();
  if (!row) return c.json({ error: "post not found" }, 404);
  if (!(await canViewPost(c.env.DB, row, viewerId))) {
    return c.json({ error: "post not found" }, 404);
  }
  const [withLikes] = await attachLikes(c.env.DB, [row], viewerId);
  return c.json({ post: publicPost(withLikes, viewerId) });
});

ass.get("/posts/:id/replies", optionalAuth, async (c) => {
  const viewerId = c.get("userId");
  const parent = await c.env.DB.prepare(
    "SELECT author_id, visibility FROM ass_posts WHERE id = ? AND deleted_at IS NULL",
  )
    .bind(c.req.param("id"))
    .first<{ author_id: string; visibility: string }>();
  if (!parent || !(await canViewPost(c.env.DB, parent, viewerId))) {
    return c.json({ error: "post not found" }, 404);
  }

  const limit = parseLimit(c.req.query("limit"), 25, 100);
  const { results } = await c.env.DB.prepare(
    `${POST_SELECT}
     WHERE p.reply_to = ? AND p.deleted_at IS NULL AND p.visibility IN ('public', 'unlisted')
     ORDER BY p.created_at ASC, p.id ASC LIMIT ?`,
  )
    .bind(c.req.param("id"), limit)
    .all<PostRow>();

  const posts = await attachLikes(c.env.DB, results, viewerId);
  return c.json({ replies: posts.map((p) => publicPost(p, viewerId)) });
});

ass.delete("/posts/:id", authRequired, async (c) => {
  const row = await c.env.DB.prepare(
    "SELECT author_id FROM ass_posts WHERE id = ? AND deleted_at IS NULL",
  )
    .bind(c.req.param("id"))
    .first<{ author_id: string }>();
  if (!row) return c.json({ error: "post not found" }, 404);

  const role = c.get("role");
  if (row.author_id !== c.get("userId") && role !== "admin" && role !== "moderator") {
    return c.json({ error: "forbidden" }, 403);
  }
  await c.env.DB.prepare(
    "UPDATE ass_posts SET deleted_at = ?, updated_at = ? WHERE id = ?",
  )
    .bind(nowSec(), nowSec(), c.req.param("id"))
    .run();
  return c.json({ ok: true });
});

ass.post("/posts/:id/like", authRequired, async (c) => {
  const postId = c.req.param("id");
  const post = await c.env.DB.prepare(
    "SELECT 1 AS x FROM ass_posts WHERE id = ? AND deleted_at IS NULL",
  )
    .bind(postId)
    .first<{ x: number }>();
  if (!post) return c.json({ error: "post not found" }, 404);

  await c.env.DB.prepare(
    "INSERT INTO ass_post_likes (post_id, user_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
  )
    .bind(postId, c.get("userId"), nowSec())
    .run();
  const count = await c.env.DB.prepare(
    "SELECT COUNT(*) AS count FROM ass_post_likes WHERE post_id = ?",
  )
    .bind(postId)
    .first<{ count: number }>();
  return c.json({ ok: true, liked: true, like_count: count?.count ?? 0 });
});

ass.delete("/posts/:id/like", authRequired, async (c) => {
  const postId = c.req.param("id");
  await c.env.DB.prepare(
    "DELETE FROM ass_post_likes WHERE post_id = ? AND user_id = ?",
  )
    .bind(postId, c.get("userId"))
    .run();
  const count = await c.env.DB.prepare(
    "SELECT COUNT(*) AS count FROM ass_post_likes WHERE post_id = ?",
  )
    .bind(postId)
    .first<{ count: number }>();
  return c.json({ ok: true, liked: false, like_count: count?.count ?? 0 });
});
