-- A missing inventory is distinct from an authoritative, empty inventory.
-- The catalog row and its membership delta must become visible together,
-- including when an older server publishes a catalog during deployment.
ALTER TABLE cp_catalogs ADD COLUMN inventory_complete BOOLEAN GENERATED ALWAYS AS
 (COALESCE(jsonb_typeof(snapshot->'sessionIds') = 'array', FALSE)) STORED;

CREATE TABLE cp_catalog_members (
 registration_id BIGINT NOT NULL REFERENCES cp_catalogs(registration_id) ON DELETE CASCADE,
 session_id TEXT NOT NULL,
 PRIMARY KEY (registration_id, session_id)
);

INSERT INTO cp_catalog_members (registration_id, session_id)
SELECT DISTINCT c.registration_id, item #>> '{}'
FROM cp_catalogs c
CROSS JOIN LATERAL jsonb_array_elements(
 CASE WHEN c.inventory_complete THEN c.snapshot->'sessionIds' ELSE '[]'::jsonb END
) AS item
WHERE jsonb_typeof(item) = 'string';

CREATE FUNCTION cp_refresh_catalog_members() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
 -- A Workspace rename or a provider update often keeps every Session.
 IF TG_OP = 'UPDATE' AND (OLD.snapshot->'sessionIds') IS NOT DISTINCT FROM (NEW.snapshot->'sessionIds') THEN
   RETURN NEW;
 END IF;
 -- Never delete and reinsert retained members. An upload holds a key-share
 -- lock on just its own membership while it updates the Session.
 WITH wanted AS MATERIALIZED (
   SELECT DISTINCT item #>> '{}' AS session_id
   FROM jsonb_array_elements(
     CASE WHEN NEW.inventory_complete THEN NEW.snapshot->'sessionIds' ELSE '[]'::jsonb END
   ) AS item
   WHERE jsonb_typeof(item) = 'string'
 ), removed AS (
   DELETE FROM cp_catalog_members m
   WHERE m.registration_id = NEW.registration_id
     AND NOT EXISTS (SELECT 1 FROM wanted w WHERE w.session_id = m.session_id)
 )
 INSERT INTO cp_catalog_members (registration_id, session_id)
 SELECT NEW.registration_id, session_id FROM wanted
 ON CONFLICT DO NOTHING;
 RETURN NEW;
END
$$;
CREATE TRIGGER cp_catalog_members_updated AFTER INSERT OR UPDATE OF snapshot ON cp_catalogs
 FOR EACH ROW EXECUTE FUNCTION cp_refresh_catalog_members();
