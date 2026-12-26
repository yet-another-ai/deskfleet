CREATE TABLE cp_cloud_agent_memory (
    team_id BIGINT NOT NULL,
    user_id TEXT NOT NULL,
    document JSONB NOT NULL,
    PRIMARY KEY (team_id, user_id),
    FOREIGN KEY (team_id, user_id) REFERENCES cp_members(team_id, user_id) ON DELETE CASCADE
);
