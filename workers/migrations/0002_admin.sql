-- Admin panel + invite-only registration (AIP additions).
-- Applied by `wrangler d1 migrations apply aurora-d1 --local|--remote`.

ALTER TABLE aip_users ADD COLUMN banned_at INTEGER;
ALTER TABLE aip_users ADD COLUMN ban_reason TEXT;

CREATE TABLE IF NOT EXISTS aip_invites (
    code       TEXT PRIMARY KEY,
    created_by TEXT NOT NULL,
    note       TEXT,
    max_uses   INTEGER NOT NULL DEFAULT 1,
    uses       INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER,
    revoked_at INTEGER,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_aip_invites_created ON aip_invites(created_at DESC);

CREATE TABLE IF NOT EXISTS aip_admin_sessions (
    id           TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL REFERENCES aip_users(id) ON DELETE CASCADE,
    token_hash   TEXT NOT NULL UNIQUE,
    expires_at   INTEGER NOT NULL,
    created_at   INTEGER NOT NULL,
    last_seen_at INTEGER,
    user_agent   TEXT
);
CREATE INDEX IF NOT EXISTS idx_aip_admin_sessions_user ON aip_admin_sessions(user_id);

CREATE TABLE IF NOT EXISTS aip_audit (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_id   TEXT NOT NULL,
    action     TEXT NOT NULL,
    target     TEXT,
    detail     TEXT,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_aip_audit_created ON aip_audit(created_at DESC);

INSERT OR IGNORE INTO aip_config (key, value, updated_at) VALUES
    ('registration_mode', 'invite', 0);
