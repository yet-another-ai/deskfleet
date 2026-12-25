-- Persist the sidebar independently of the complete notification ledger.
-- A list or single-ID read never needs to detoast the historical arrays.
CREATE FUNCTION cp_sidebar_summary(value JSONB) RETURNS JSONB
LANGUAGE SQL IMMUTABLE STRICT PARALLEL SAFE AS $$
 WITH activity AS (
   SELECT max(v->>'endedAt') FILTER (WHERE v->>'state'='completed') AS last_completed,
          max(v->>'id') FILTER (WHERE v->>'state' IN ('starting','running','cancelling')) AS active_id
   FROM jsonb_array_elements(COALESCE(value->'turns','[]')) v
 ), requests AS (
   SELECT 'permissions' AS kind, v FROM jsonb_array_elements(COALESCE(value->'permissions','[]')) v
   UNION ALL
   SELECT 'elicitations', v FROM jsonb_array_elements(COALESCE(value->'elicitations','[]')) v
 ), pending AS (
   SELECT kind, count(*) AS total, min(v->>'id') AS first_id
   FROM requests WHERE v->>'state'='pending' GROUP BY kind
 )
 SELECT jsonb_build_object(
   'session', CASE WHEN value->'session'->>'lastMessageAt' IS NULL AND last_completed IS NOT NULL
                   THEN (value->'session') || jsonb_build_object('lastMessageAt',last_completed)
                   ELSE value->'session' END,
   'turns', COALESCE((SELECT jsonb_build_array(jsonb_build_object('id',v->'id','state',v->'state'))
                       FROM jsonb_array_elements(COALESCE(value->'turns','[]')) v
                       WHERE v->>'id'=active_id LIMIT 1), '[]'),
   'permissions', COALESCE((SELECT jsonb_build_array(jsonb_build_object('id',first_id,'state','pending'))
                             FROM pending WHERE kind='permissions'), '[]'),
   'elicitations', COALESCE((SELECT jsonb_build_array(jsonb_build_object('id',first_id,'state','pending'))
                              FROM pending WHERE kind='elicitations'), '[]'),
   'pendingPermissions', COALESCE((SELECT total FROM pending WHERE kind='permissions'),0),
   'pendingElicitations', COALESCE((SELECT total FROM pending WHERE kind='elicitations'),0)
 ) FROM activity;
$$;
ALTER TABLE cp_sessions ADD COLUMN sidebar JSONB GENERATED ALWAYS AS (cp_sidebar_summary(snapshot)) STORED;

CREATE OR REPLACE VIEW cp_session_listing AS
 SELECT registration_id, session_id,
   CASE WHEN s.snapshot_seq IS NULL OR h.seq > s.snapshot_seq
        THEN h.summary ELSE s.sidebar END AS summary
 FROM cp_sessions s FULL JOIN cp_session_heads h USING (registration_id, session_id)
 WHERE s.deleted_at IS NULL;
