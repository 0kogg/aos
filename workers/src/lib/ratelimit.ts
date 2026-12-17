import type { Context } from "hono";
import type { AppEnv } from "../types";

export function clientIp(c: Context<AppEnv>): string {
  return (
    c.req.header("cf-connecting-ip") ??
    c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ??
    "local"
  );
}

/**
 * Fixed-window rate limit backed by KV. Returns a 429 response when the caller
 * exceeded `limit` requests in `windowSeconds`, otherwise null.
 */
export async function rateLimit(
  c: Context<AppEnv>,
  bucket: string,
  limit: number,
  windowSeconds: number,
): Promise<Response | null> {
  const key = `rl:${bucket}:${clientIp(c)}`;
  const current = Number((await c.env.KV.get(key)) ?? "0");
  if (current >= limit) {
    return c.json({ error: "rate limit exceeded" }, 429, {
      "Retry-After": String(windowSeconds),
    });
  }
  await c.env.KV.put(key, String(current + 1), {
    expirationTtl: Math.max(windowSeconds, 60),
  });
  return null;
}
