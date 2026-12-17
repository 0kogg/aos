-- Aurora Sync Service (ASY) — zero-knowledge sync/backup schema.
-- Items are small client-encrypted records; blobs live in MinIO. The server
-- stores only opaque ciphertext plus minimal routing metadata.

CREATE SEQUENCE IF NOT EXISTS asy_change_seq;

CREATE TABLE IF NOT EXISTS asy_items (
    user_id    TEXT NOT NULL,
    collection TEXT NOT NULL,
    item_id    TEXT NOT NULL,
    revision   BIGINT NOT NULL CHECK (revision >= 0),
    deleted    BOOLEAN NOT NULL DEFAULT FALSE,
    ciphertext BYTEA,
    size_bytes BIGINT NOT NULL DEFAULT 0,
    seq        BIGINT NOT NULL DEFAULT nextval('asy_change_seq'),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, collection, item_id)
);
CREATE INDEX IF NOT EXISTS idx_asy_items_user_seq ON asy_items(user_id, seq);

CREATE TABLE IF NOT EXISTS asy_blobs (
    owner_id   TEXT NOT NULL,
    blob_id    TEXT NOT NULL,
    size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (owner_id, blob_id)
);
CREATE INDEX IF NOT EXISTS idx_asy_blobs_owner ON asy_blobs(owner_id);
