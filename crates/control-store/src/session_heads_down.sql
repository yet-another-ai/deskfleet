DROP VIEW cp_session_listing;
DROP TABLE cp_session_heads;
ALTER TABLE cp_sessions DROP COLUMN receipt_revision, DROP COLUMN receipt_capture;
