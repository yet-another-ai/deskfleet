DROP TRIGGER IF EXISTS cp_history_insert ON cp_sessions;
DROP TRIGGER IF EXISTS cp_history_update ON cp_sessions;
DROP TRIGGER IF EXISTS cp_history_change ON cp_sessions;
CREATE CONSTRAINT TRIGGER cp_history_change
 AFTER INSERT OR UPDATE OF snapshot, event_seq, receipt_revision ON cp_sessions
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.deleted_at IS NULL)
 EXECUTE FUNCTION cp_publish_sync_change();
