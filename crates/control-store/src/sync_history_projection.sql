-- Mid-backfill event pages must not occupy every RegistrationSync reader.
-- Snapshot and receipt updates still publish. Closing a contiguous gap
-- (event_seq catching snapshot_seq) publishes once so an offline open
-- conversation can re-checkpoint without a reconnect.
-- INSERT and UPDATE need separate triggers: INSERT WHEN cannot reference OLD.
DROP TRIGGER IF EXISTS cp_history_change ON cp_sessions;
DROP TRIGGER IF EXISTS cp_history_insert ON cp_sessions;
DROP TRIGGER IF EXISTS cp_history_update ON cp_sessions;
CREATE CONSTRAINT TRIGGER cp_history_insert
 AFTER INSERT ON cp_sessions
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
 WHEN (NEW.deleted_at IS NULL)
 EXECUTE FUNCTION cp_publish_sync_change();
CREATE CONSTRAINT TRIGGER cp_history_update
 AFTER UPDATE OF snapshot, event_seq, receipt_revision ON cp_sessions
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
 WHEN (
   NEW.deleted_at IS NULL
   AND (
     OLD.snapshot IS DISTINCT FROM NEW.snapshot
     OR OLD.receipt_revision IS DISTINCT FROM NEW.receipt_revision
     OR (
       OLD.event_seq IS DISTINCT FROM NEW.event_seq
       AND OLD.event_seq < OLD.snapshot_seq
       AND NEW.event_seq >= NEW.snapshot_seq
     )
   )
 )
 EXECUTE FUNCTION cp_publish_sync_change();
