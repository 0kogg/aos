-- Aurora Messaging Service (AMS) — PostgreSQL schema.
-- Runs on the NUC as the single source of truth for messaging data.

CREATE TABLE IF NOT EXISTS ams_conversations (
    id           TEXT PRIMARY KEY,
    kind         TEXT NOT NULL DEFAULT 'direct',
    name         TEXT,
    created_by   TEXT NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ams_conversation_members (
    conversation_id TEXT NOT NULL REFERENCES ams_conversations(id) ON DELETE CASCADE,
    user_id         TEXT NOT NULL,
    role            TEXT NOT NULL DEFAULT 'member',
    joined_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_read_msg_id BIGINT,
    muted_until     TIMESTAMPTZ,
    PRIMARY KEY (conversation_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_ams_members_user ON ams_conversation_members(user_id);

CREATE TABLE IF NOT EXISTS ams_messages (
    id             BIGSERIAL PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES ams_conversations(id) ON DELETE CASCADE,
    sender_id      TEXT NOT NULL,
    client_msg_id  TEXT NOT NULL,
    kind           TEXT NOT NULL DEFAULT 'text',
    content        BYTEA NOT NULL,
    attachment_key TEXT,
    mime           TEXT,
    duration_ms    INTEGER,
    reply_to_id    BIGINT,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    edited_at      TIMESTAMPTZ,
    deleted_at     TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_ams_messages_conv ON ams_messages(conversation_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ams_messages_dedup
    ON ams_messages(conversation_id, sender_id, client_msg_id);

CREATE TABLE IF NOT EXISTS ams_read_receipts (
    conversation_id TEXT NOT NULL,
    user_id         TEXT NOT NULL,
    msg_id          TEXT NOT NULL,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (conversation_id, user_id)
);

CREATE TABLE IF NOT EXISTS ams_push_tokens (
    id         BIGSERIAL PRIMARY KEY,
    user_id    TEXT NOT NULL,
    device_id  TEXT NOT NULL,
    platform   TEXT NOT NULL,
    token      TEXT NOT NULL,
    active     BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (user_id, device_id, platform)
);
CREATE INDEX IF NOT EXISTS idx_ams_push_user ON ams_push_tokens(user_id) WHERE active;

CREATE TABLE IF NOT EXISTS ams_media (
    id             TEXT PRIMARY KEY,
    owner_id       TEXT NOT NULL,
    conversation_id TEXT,
    bucket         TEXT NOT NULL,
    object_key     TEXT NOT NULL,
    thumb_key      TEXT,
    preview_key    TEXT,
    mime           TEXT NOT NULL,
    width          INTEGER NOT NULL,
    height         INTEGER NOT NULL,
    size_bytes     BIGINT NOT NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- MLS key directory (server never holds private keys or plaintext).
CREATE TABLE IF NOT EXISTS ams_mls_keys (
    user_id     TEXT NOT NULL,
    device_id   TEXT NOT NULL,
    x25519_pub  TEXT NOT NULL,
    ed25519_pub TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, device_id)
);

CREATE TABLE IF NOT EXISTS ams_mls_groups (
    id         TEXT PRIMARY KEY,
    created_by TEXT NOT NULL,
    epoch      INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ams_mls_group_members (
    group_id    TEXT NOT NULL REFERENCES ams_mls_groups(id) ON DELETE CASCADE,
    user_id     TEXT NOT NULL,
    device_id   TEXT NOT NULL,
    wrapped_key TEXT,
    added_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (group_id, device_id)
);
