DROP TRIGGER cp_catalog_members_updated ON cp_catalogs;
DROP FUNCTION cp_refresh_catalog_members();
DROP TABLE cp_catalog_members;
ALTER TABLE cp_catalogs DROP COLUMN inventory_complete;
