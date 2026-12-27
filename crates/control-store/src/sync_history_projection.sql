-- Event-watermark-only history pages do not change sidebar or notification
-- summaries (those come from snapshots and live heads). Keep the durable sync
-- journal for snapshot and receipt updates so viewers are not woken for every
-- continuation page during a large backfill.
DROP TRIGGER IF EXISTS cp_history_change ON cp_sessions;
CREATE CONSTRAINT TRIGGER cp_history_change
 AFTER INSERT OR UPDATE OF snapshot, receipt_revision ON cp_sessions
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.deleted_at IS NULL)
 EXECUTE FUNCTION cp_publish_sync_change();
