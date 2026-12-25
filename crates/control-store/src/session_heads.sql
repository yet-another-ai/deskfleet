-- History and its receipt cursor commit together. NULL means no receipt ACK yet.
ALTER TABLE cp_sessions ADD COLUMN receipt_revision BIGINT,
 ADD COLUMN receipt_capture BIGINT;

-- A live sidebar update must never advance the journal or provision a history row.
CREATE TABLE cp_session_heads (
 registration_id BIGINT NOT NULL REFERENCES cp_machine_registrations(id) ON DELETE CASCADE,
 session_id TEXT NOT NULL, seq BIGINT NOT NULL, summary JSONB NOT NULL,
 PRIMARY KEY(registration_id,session_id)
);

-- A tombstoned Session masks even a late head. Inventory filtering applies
-- outside the view, including to Sessions with no journal page yet.
CREATE VIEW cp_session_listing AS
 SELECT registration_id, session_id,
   CASE WHEN s.snapshot_seq IS NULL OR h.seq > s.snapshot_seq
        THEN h.summary ELSE s.summary END AS summary
 FROM cp_sessions s FULL JOIN cp_session_heads h USING (registration_id, session_id)
 WHERE s.deleted_at IS NULL;
