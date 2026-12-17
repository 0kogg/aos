-- Public waitlist signups (served by the public site). Admins approve entries,
-- which generates a single-use AIP invite code for registration.

CREATE TABLE IF NOT EXISTS aos_waitlist (
    id             TEXT PRIMARY KEY,
    email          TEXT NOT NULL UNIQUE,
    minecraft_name TEXT,
    note           TEXT,
    status         TEXT NOT NULL DEFAULT 'pending',
    invite_code    TEXT,
    created_at     INTEGER NOT NULL,
    reviewed_at    INTEGER,
    reviewed_by    TEXT
);
CREATE INDEX IF NOT EXISTS idx_aos_waitlist_status ON aos_waitlist(status, created_at DESC);
