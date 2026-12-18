export interface Env {
  DB: D1Database;
  KV: KVNamespace;
  JWT_SECRET: string;
  JWT_ISSUER?: string;
  ENVIRONMENT?: string;
  /** Comma-separated browser origins allowed via CORS (`*` allows any). */
  CORS_ORIGINS?: string;
  /** Cloudflare Turnstile (captcha) keys; blank disables verification (dev). */
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  /** Static React app, configured in the local deploy config. */
  ASSETS?: Fetcher;
  DISCORD_CLIENT_ID?: string;
  DISCORD_CLIENT_SECRET?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  PUSH_INGEST_URL?: string;
  PUSH_INGEST_SECRET?: string;
}

export type AppEnv = {
  Bindings: Env;
  Variables: {
    userId: string;
    sessionId: string;
    role: string;
  };
};
