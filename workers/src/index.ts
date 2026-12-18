import { Hono } from "hono";
import type { AppEnv } from "./types";
import { aip } from "./routes/aip";
import { aus } from "./routes/aus";
import { aas } from "./routes/aas";
import { ass } from "./routes/ass";
import { site, waitlistApi } from "./routes/waitlist";
import { adminApi } from "./routes/admin-api";
import { oauth } from "./routes/oauth";
import { pushApi } from "./routes/push";
import { admin } from "./admin";

const app = new Hono<AppEnv>();

// Defense-in-depth response headers for every API response.
app.use("*", async (c, next) => {
  await next();
  c.header("X-Content-Type-Options", "nosniff");
  c.header("X-Frame-Options", "DENY");
  c.header("Referrer-Policy", "no-referrer");
  c.header("Permissions-Policy", "geolocation=(), microphone=(), camera=()");
  if (new URL(c.req.url).protocol === "https:") {
    c.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
});

// CORS is an explicit allowlist (`CORS_ORIGINS`, comma-separated, `*` = any).
// Native clients (no Origin header) and same-origin requests are unaffected.
app.use("*", async (c, next) => {
  if (c.req.path.startsWith("/admin")) {
    await next();
    return;
  }
  const origin = c.req.header("origin");
  const allowed = (c.env.CORS_ORIGINS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const allowOrigin =
    origin && (allowed.includes("*") || allowed.includes(origin)) ? origin : null;

  if (allowOrigin) {
    c.header("Access-Control-Allow-Origin", allowOrigin);
    c.header("Vary", "Origin");
    if (c.req.method === "OPTIONS") {
      c.header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
      c.header("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Conv-Id");
      c.header("Access-Control-Max-Age", "86400");
      return c.body(null, 204);
    }
  } else if (c.req.method === "OPTIONS") {
    return c.body(null, 204);
  }
  await next();
});

// Workers JSON APIs never need large bodies (largest is an AUS manifest, 100k).
app.use("/v1/*", async (c, next) => {
  const length = Number(c.req.header("content-length") ?? "0");
  if (Number.isFinite(length) && length > 2 * 1024 * 1024) {
    return c.json({ error: "request body too large" }, 413);
  }
  await next();
});

// The React app owns the public pages. Everything else stays on the Worker.
const SPA_PATHS = new Set([
  "/",
  "/login",
  "/register",
  "/check-status",
  "/account",
  "/chat",
  "/oauth/finish",
]);
app.use("*", async (c, next) => {
  if (!c.env.ASSETS || (c.req.method !== "GET" && c.req.method !== "HEAD")) {
    await next();
    return;
  }
  const path = new URL(c.req.url).pathname;
  if (path.startsWith("/assets/") || SPA_PATHS.has(path)) {
    return c.env.ASSETS.fetch(c.req.url);
  }
  await next();
});

app.get("/healthz", (c) =>
  c.json({ ok: true, service: "aurora-workers", environment: c.env.ENVIRONMENT ?? "unknown" }),
);

app.route("/v1/aip", aip);
app.route("/v1/aus", aus);
app.route("/v1/aas", aas);
app.route("/v1/waitlist", waitlistApi);
app.route("/v1/admin", adminApi);
app.route("/v1", oauth);
app.route("/v1/push", pushApi);
app.route("/v1/ass", ass);
app.route("/admin", admin);
app.route("/", site);

app.notFound((c) => c.json({ error: "not found" }, 404));

app.onError((err, c) => {
  if (err instanceof SyntaxError) {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  console.error("unhandled worker error", err);
  return c.json({ error: "internal error" }, 500);
});

export default app;
