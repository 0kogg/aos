-- OAuth identities, external login links, and Aurora as an OAuth provider.

CREATE TABLE IF NOT EXISTS aip_identities (
    provider        TEXT NOT NULL,
    provider_user_id TEXT NOT NULL,
    user_id         TEXT NOT NULL REFERENCES aip_users(id) ON DELETE CASCADE,
    email           TEXT,
    created_at      INTEGER NOT NULL,
    PRIMARY KEY (provider, provider_user_id)
);

CREATE TABLE IF NOT EXISTS aip_oauth_pending (
    token           TEXT PRIMARY KEY,
    provider        TEXT NOT NULL,
    provider_user_id TEXT NOT NULL,
    email           TEXT,
    user_id         TEXT,
    created_at      INTEGER NOT NULL,
    expires_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS aip_oauth_clients (
    client_id      TEXT PRIMARY KEY,
    owner_id       TEXT NOT NULL REFERENCES aip_users(id) ON DELETE CASCADE,
    name           TEXT NOT NULL,
    redirect_uris  TEXT NOT NULL,
    scopes         TEXT NOT NULL,
    secret_hash    TEXT,
    created_at     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS aip_oauth_codes (
    code           TEXT PRIMARY KEY,
    client_id      TEXT NOT NULL,
    user_id        TEXT NOT NULL,
    scopes         TEXT NOT NULL,
    redirect_uri   TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    expires_at     INTEGER NOT NULL,
    used_at        INTEGER,
    created_at     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS aip_oauth_tokens (
    token_hash   TEXT PRIMARY KEY,
    client_id    TEXT NOT NULL,
    user_id      TEXT NOT NULL,
    scopes       TEXT NOT NULL,
    refresh_hash TEXT,
    expires_at   INTEGER NOT NULL,
    created_at   INTEGER NOT NULL,
    revoked_at   INTEGER
);

CREATE TABLE IF NOT EXISTS aip_oauth_grants (
    client_id  TEXT NOT NULL,
    user_id    TEXT NOT NULL,
    scopes     TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (client_id, user_id)
);
