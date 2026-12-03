CREATE TABLE cp_session_exchanges (
    id TEXT PRIMARY KEY,
    team_id BIGINT NOT NULL REFERENCES cp_teams(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES cp_users(id) ON DELETE CASCADE,
    owner_key TEXT NOT NULL,
    recipient_key TEXT NOT NULL,
    binding JSONB NOT NULL,
    answer TEXT,
    superseded_by TEXT,
    delivered BOOLEAN NOT NULL DEFAULT FALSE,
    returned BOOLEAN NOT NULL DEFAULT FALSE,
    retained BOOLEAN NOT NULL DEFAULT FALSE,
    waiting_turn_id TEXT,
    waiting_input_id TEXT,
    failure TEXT,
    updated_at BIGINT NOT NULL
);
CREATE INDEX cp_session_exchanges_owner ON cp_session_exchanges(team_id, user_id, owner_key, updated_at DESC);
CREATE INDEX cp_session_exchanges_wait ON cp_session_exchanges(team_id, user_id, owner_key, waiting_input_id) WHERE waiting_input_id IS NOT NULL;
