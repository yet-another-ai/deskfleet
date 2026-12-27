-- The small counter row orders commits for just one registration. A sequence
-- object would allow an earlier allocation to commit behind an acknowledged
-- cursor. Both the counter and the journal below roll back with the writer.
CREATE TABLE cp_sync_watermarks (
 registration_id BIGINT PRIMARY KEY REFERENCES cp_machine_registrations(id) ON DELETE CASCADE,
 seq BIGINT NOT NULL CHECK (seq > 0),
 roster_seq BIGINT NOT NULL,
 last_tx TEXT NOT NULL,
 last_session TEXT
);
CREATE TABLE cp_sync_changes (
 registration_id BIGINT NOT NULL REFERENCES cp_sync_watermarks(registration_id) ON DELETE CASCADE,
 seq BIGINT NOT NULL,
 session_id TEXT,
 recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (registration_id, seq)
);

-- Deferred triggers acquire the watermark only when the caller is ready to
-- commit. Encoding, indexing, inventory deletion and credential fencing run
-- first. The triggers also cover older writers during a rolling deployment.
CREATE FUNCTION cp_publish_sync_change() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
 registration BIGINT;
 affected TEXT;
 position BIGINT;
 roster BOOLEAN := TG_TABLE_NAME = 'cp_machine_registrations';
BEGIN
 IF roster THEN
   registration := NEW.id;
 ELSIF TG_OP = 'DELETE' THEN
   registration := OLD.registration_id;
   -- Team teardown removes the registration and cascades its whole feed.
   IF NOT EXISTS (SELECT 1 FROM cp_machine_registrations WHERE id = registration) THEN
     RETURN NULL;
   END IF;
 ELSE
   registration := NEW.registration_id;
   IF TG_TABLE_NAME IN ('cp_sessions', 'cp_session_heads') THEN
     affected := NEW.session_id;
   ELSIF TG_TABLE_NAME = 'cp_commands' THEN
     IF jsonb_typeof(NEW.record->'sessionId') = 'string' THEN
       affected := NEW.record->>'sessionId';
     END IF;
   END IF;
 END IF;

 -- A history commit can insert a Session, change its event watermark and
 -- commit many receipts. One hint covers all of them. An inventory hint
 -- covers any subsequent Session changes in the same transaction.
 INSERT INTO cp_sync_watermarks AS current (registration_id, seq, roster_seq, last_tx, last_session)
 VALUES (registration, 1, CASE WHEN roster THEN 1 ELSE 0 END, pg_current_xact_id()::text, affected)
 ON CONFLICT (registration_id) DO UPDATE
 SET seq = current.seq + 1,
     roster_seq = CASE WHEN roster THEN current.seq + 1 ELSE current.roster_seq END,
     last_tx = EXCLUDED.last_tx, last_session = EXCLUDED.last_session
 WHERE roster OR current.last_tx <> EXCLUDED.last_tx
    OR (current.last_session IS NOT NULL AND current.last_session IS DISTINCT FROM EXCLUDED.last_session)
 RETURNING seq INTO position;
 IF NOT FOUND THEN
   RETURN NULL;
 END IF;
 INSERT INTO cp_sync_changes (registration_id, seq, session_id) VALUES (registration, position, affected);
 -- Trim in chunks. A client behind the retained prefix will get a reset.
 IF position > 4096 AND position % 128 = 0 THEN
   DELETE FROM cp_sync_changes WHERE registration_id = registration AND seq <= position - 4096;
 END IF;
 RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER cp_catalog_initial_change AFTER INSERT ON cp_catalogs
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION cp_publish_sync_change();
-- The inventory also covers every removed Session. Replaying the same
-- snapshot with a new upload revision does not invalidate every viewer.
CREATE CONSTRAINT TRIGGER cp_catalog_change AFTER UPDATE OF snapshot, providers ON cp_catalogs
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
 WHEN (OLD.snapshot IS DISTINCT FROM NEW.snapshot OR OLD.providers IS DISTINCT FROM NEW.providers)
 EXECUTE FUNCTION cp_publish_sync_change();
CREATE CONSTRAINT TRIGGER cp_registration_change
 AFTER UPDATE OF name, capabilities, revoked ON cp_machine_registrations
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
 WHEN (NOT NEW.revoked AND (OLD.name IS DISTINCT FROM NEW.name
     OR OLD.capabilities IS DISTINCT FROM NEW.capabilities OR OLD.revoked))
 EXECUTE FUNCTION cp_publish_sync_change();
CREATE CONSTRAINT TRIGGER cp_head_change AFTER INSERT OR UPDATE ON cp_session_heads
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION cp_publish_sync_change();
-- The history writer already guards snapshot changes with IS DISTINCT FROM
-- and event/receipt progress with increasing cursors. Do not detoast a
-- snapshot a second time or publish purge work for a hidden tombstone.
CREATE CONSTRAINT TRIGGER cp_history_change
 AFTER INSERT OR UPDATE OF snapshot, event_seq, receipt_revision ON cp_sessions
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.deleted_at IS NULL)
 EXECUTE FUNCTION cp_publish_sync_change();
CREATE CONSTRAINT TRIGGER cp_command_change AFTER INSERT OR UPDATE OF record ON cp_commands
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION cp_publish_sync_change();
CREATE CONSTRAINT TRIGGER cp_schedule_initial_change AFTER INSERT ON cp_schedule_snapshots
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION cp_publish_sync_change();
CREATE CONSTRAINT TRIGGER cp_schedule_change AFTER INSERT OR UPDATE OR DELETE ON cp_schedules
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION cp_publish_sync_change();
