CREATE OR REPLACE VIEW cp_session_listing AS
 SELECT registration_id, session_id,
   CASE WHEN s.snapshot_seq IS NULL OR h.seq > s.snapshot_seq
        THEN h.summary ELSE s.summary END AS summary
 FROM cp_sessions s FULL JOIN cp_session_heads h USING (registration_id, session_id)
 WHERE s.deleted_at IS NULL;

ALTER TABLE cp_sessions DROP COLUMN sidebar;
DROP FUNCTION cp_sidebar_summary(JSONB);
