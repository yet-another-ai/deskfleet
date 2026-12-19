CREATE TABLE cp_cloud_sync (
    user_id TEXT NOT NULL REFERENCES cp_users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    document JSONB NOT NULL,
    revision BIGINT NOT NULL CHECK (revision >= 0),
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (user_id, kind)
);
