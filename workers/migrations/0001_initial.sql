-- Aurora edge worker schema (D1 / SQLite).
-- Owns: AIP identity (users, sessions, devices), AUS update manifests,
-- AAS app store catalog, ASS social graph + posts.

-- ============================================================================
-- AIP — Aurora Identity Platform
-- ============================================================================

CREATE TABLE IF NOT EXISTS aip_users (
    id            TEXT PRIMARY KEY,
    email         TEXT NOT NULL UNIQUE,
    handle        TEXT NOT NULL UNIQUE,
    display_name  TEXT,
    password_hash TEXT NOT NULL,
    role          TEXT NOT NULL DEFAULT 'user',
    email_verified INTEGER NOT NULL DEFAULT 0,
    created_at    INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS aip_sessions (
    id                 TEXT PRIMARY KEY,
    user_id            TEXT NOT NULL REFERENCES aip_users(id) ON DELETE CASCADE,
    device_id          TEXT,
    refresh_token_hash TEXT NOT NULL,
    expires_at         INTEGER NOT NULL,
    created_at         INTEGER NOT NULL,
    revoked_at         INTEGER
);
CREATE INDEX IF NOT EXISTS idx_aip_sessions_user ON aip_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_aip_sessions_token ON aip_sessions(refresh_token_hash);

CREATE TABLE IF NOT EXISTS aip_devices (
    id           TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL REFERENCES aip_users(id) ON DELETE CASCADE,
    platform     TEXT,
    name         TEXT,
    created_at   INTEGER NOT NULL,
    last_seen_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_aip_devices_user ON aip_devices(user_id);

CREATE TABLE IF NOT EXISTS aip_config (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS aip_telemetry (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    TEXT,
    device_id  TEXT,
    event      TEXT NOT NULL,
    data       TEXT,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_aip_telemetry_created ON aip_telemetry(created_at);

-- ============================================================================
-- AUS — Aurora Update Service (.asp)
-- ============================================================================

CREATE TABLE IF NOT EXISTS aus_releases (
    id           TEXT PRIMARY KEY,
    channel      TEXT NOT NULL DEFAULT 'stable',
    version      TEXT NOT NULL,
    target       TEXT NOT NULL DEFAULT 'desktop',
    arch         TEXT NOT NULL DEFAULT 'amd64',
    min_version  TEXT,
    release_date TEXT NOT NULL,
    changelog    TEXT,
    manifest     TEXT NOT NULL,
    published    INTEGER NOT NULL DEFAULT 1,
    created_at   INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_aus_release_unique
    ON aus_releases(channel, version, target, arch);
CREATE INDEX IF NOT EXISTS idx_aus_release_lookup
    ON aus_releases(channel, target, arch, published);

CREATE TABLE IF NOT EXISTS aus_update_reports (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id      TEXT,
    device_id    TEXT,
    from_version TEXT,
    to_version   TEXT,
    status       TEXT NOT NULL,
    error        TEXT,
    created_at   INTEGER NOT NULL
);

-- ============================================================================
-- AAS — Aurora App Store (.aap)
-- ============================================================================

CREATE TABLE IF NOT EXISTS aas_apps (
    id           TEXT PRIMARY KEY,
    package_name TEXT NOT NULL UNIQUE,
    developer_id TEXT NOT NULL,
    name         TEXT NOT NULL,
    summary      TEXT,
    description  TEXT,
    category     TEXT NOT NULL DEFAULT 'other',
    license      TEXT,
    source_url   TEXT,
    website_url  TEXT,
    status       TEXT NOT NULL DEFAULT 'published',
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_aas_apps_developer ON aas_apps(developer_id);
CREATE INDEX IF NOT EXISTS idx_aas_apps_category ON aas_apps(category, status);

CREATE TABLE IF NOT EXISTS aas_versions (
    id                TEXT PRIMARY KEY,
    app_id            TEXT NOT NULL REFERENCES aas_apps(id) ON DELETE CASCADE,
    version_code      INTEGER NOT NULL,
    version_name      TEXT NOT NULL,
    min_os_version    TEXT,
    target_os_version TEXT,
    arch              TEXT NOT NULL DEFAULT 'amd64',
    file_key          TEXT NOT NULL,
    file_size         INTEGER NOT NULL,
    sha256            TEXT NOT NULL,
    signature         TEXT,
    changelog         TEXT,
    status            TEXT NOT NULL DEFAULT 'published',
    created_at        INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_aas_versions_unique
    ON aas_versions(app_id, version_code);

CREATE TABLE IF NOT EXISTS aas_ratings (
    app_id     TEXT NOT NULL REFERENCES aas_apps(id) ON DELETE CASCADE,
    user_id    TEXT NOT NULL,
    rating     INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
    review     TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (app_id, user_id)
);

-- ============================================================================
-- ASS — Aurora Social Service
-- ============================================================================

CREATE TABLE IF NOT EXISTS ass_profiles (
    user_id    TEXT PRIMARY KEY,
    bio        TEXT,
    avatar_key TEXT,
    status     TEXT,
    links      TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ass_follows (
    follower_id TEXT NOT NULL,
    followee_id TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    PRIMARY KEY (follower_id, followee_id)
);
CREATE INDEX IF NOT EXISTS idx_ass_follows_followee ON ass_follows(followee_id);

CREATE TABLE IF NOT EXISTS ass_posts (
    id         TEXT PRIMARY KEY,
    author_id  TEXT NOT NULL,
    content    TEXT NOT NULL,
    reply_to   TEXT,
    visibility TEXT NOT NULL DEFAULT 'public',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_ass_posts_author ON ass_posts(author_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ass_posts_reply ON ass_posts(reply_to);

CREATE TABLE IF NOT EXISTS ass_post_likes (
    post_id    TEXT NOT NULL,
    user_id    TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (post_id, user_id)
);

INSERT OR IGNORE INTO aip_config (key, value, updated_at) VALUES
    ('min_supported_version', '1.0.0', 0),
    ('telemetry_enabled', 'true', 0),
    ('social_enabled', 'true', 0);
