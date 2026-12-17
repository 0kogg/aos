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
}

export type AppEnv = {
  Bindings: Env;
  Variables: {
    userId: string;
    sessionId: string;
    role: string;
  };
};
