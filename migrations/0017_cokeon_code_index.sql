-- Coke ON duplicate checks stop scanning every stored Coke ON row on each
-- intake. The ticket code gets its own column, stamped at intake and
-- backfilled gradually for legacy rows; the partial index keeps lookups
-- proportional to the codes in one intake, not to the whole vault.
ALTER TABLE items ADD COLUMN cokeon_code TEXT;
CREATE INDEX IF NOT EXISTS idx_items_cokeon_code ON items(cokeon_code) WHERE cokeon_code IS NOT NULL;
