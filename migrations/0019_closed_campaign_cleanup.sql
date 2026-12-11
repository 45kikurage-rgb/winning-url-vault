-- Closed-campaign auto-cleanup (approved 2026-12-11):
-- * closed_at records when a campaign entered the closed state. Campaigns
--   already closed at introduction start their 40/60-day clocks on the
--   introduction day, so existing closed rows are stamped with the
--   migration time.
-- * data_deleted_at marks campaigns whose item data has been physically
--   deleted by the scheduled cleanup (60 days after close, revenue
--   finalized). The campaign row itself stays as the deletion record.
-- * item_tombstones keeps only a hash of each deleted item's canonical
--   value (plus the Coke ON ticket code) so duplicate detection keeps
--   working after the item row is gone. Tombstones are kept indefinitely:
--   they are tiny and must outlive the 45-day Coke ON duplicate window.
PRAGMA foreign_keys = ON;

ALTER TABLE vault_campaigns ADD COLUMN closed_at TEXT;
ALTER TABLE vault_campaigns ADD COLUMN data_deleted_at TEXT;

UPDATE vault_campaigns SET closed_at = CURRENT_TIMESTAMP
WHERE status = 'closed' AND closed_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_vault_campaigns_closed_at
  ON vault_campaigns(status, closed_at, campaign_id);

CREATE TABLE IF NOT EXISTS item_tombstones (
  canonical_hash TEXT PRIMARY KEY,
  cokeon_code TEXT,
  deleted_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_item_tombstones_cokeon_code
  ON item_tombstones(cokeon_code) WHERE cokeon_code IS NOT NULL;
