-- Balance-total pricing for e-raberu Pay cards.
-- Each assignment freezes the balance judged at assignment time in
-- assigned_amount; extraction, charging and balance rechecks never rewrite it.
-- Existing products keep unit-price pricing (balance_total_auto=0) except the
-- already-assigned Fuji Yakuhin card, which is recalculated here from the
-- stored analysis balance. Other existing wallet cards are not recalculated.
ALTER TABLE ledger_products ADD COLUMN pricing_mode TEXT NOT NULL DEFAULT 'unit_price'
  CHECK(pricing_mode IN ('unit_price','balance_total'));
ALTER TABLE ledger_products ADD COLUMN balance_total_auto INTEGER NOT NULL DEFAULT 1
  CHECK(balance_total_auto IN (0,1));
UPDATE ledger_products SET balance_total_auto=0;

ALTER TABLE item_campaign_assignments ADD COLUMN assigned_amount INTEGER
  CHECK(assigned_amount IS NULL OR (typeof(assigned_amount)='integer' AND assigned_amount BETWEEN 0 AND 9007199254740991));

CREATE TABLE product_monthly_revenue_next (
  month TEXT NOT NULL CHECK(month >= '2026-10' AND month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  campaign_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  winner_count INTEGER NOT NULL CHECK(winner_count BETWEEN 0 AND 9007199254740991),
  pricing_mode TEXT NOT NULL DEFAULT 'unit_price' CHECK(pricing_mode IN ('unit_price','balance_total')),
  unit_price INTEGER CHECK(unit_price IS NULL OR unit_price BETWEEN 0 AND 9007199254740991),
  unknown_count INTEGER NOT NULL DEFAULT 0 CHECK(unknown_count BETWEEN 0 AND winner_count),
  amount INTEGER CHECK(
    (pricing_mode='unit_price' AND unit_price IS NULL AND amount IS NULL AND unknown_count=0)
    OR (pricing_mode='unit_price' AND unit_price IS NOT NULL AND typeof(amount)='integer'
      AND amount BETWEEN 0 AND 9007199254740991 AND amount=winner_count*unit_price AND unknown_count=0)
    OR (pricing_mode='balance_total' AND unit_price IS NULL AND typeof(amount)='integer'
      AND amount BETWEEN 0 AND 9007199254740991)),
  source_revision INTEGER NOT NULL DEFAULT 0 CHECK(source_revision BETWEEN 0 AND 9007199254740991),
  sync_status TEXT NOT NULL DEFAULT 'unset' CHECK(sync_status IN ('unset','pending','sent','failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
  next_attempt_at TEXT,
  last_error TEXT,
  finalized_at TEXT,
  updated_at TEXT NOT NULL,
  last_synced_at TEXT,
  PRIMARY KEY(month,product_id),
  FOREIGN KEY(product_id) REFERENCES ledger_products(product_id)
);
INSERT INTO product_monthly_revenue_next
  (month,campaign_id,product_id,winner_count,pricing_mode,unit_price,unknown_count,amount,
   source_revision,sync_status,attempts,next_attempt_at,last_error,finalized_at,updated_at,last_synced_at)
SELECT month,campaign_id,product_id,winner_count,'unit_price',unit_price,0,amount,
  source_revision,sync_status,attempts,next_attempt_at,last_error,finalized_at,updated_at,last_synced_at
FROM product_monthly_revenue;
DROP TABLE product_monthly_revenue;
ALTER TABLE product_monthly_revenue_next RENAME TO product_monthly_revenue;
CREATE INDEX idx_product_month_revenue_due ON product_monthly_revenue(sync_status,next_attempt_at,updated_at);
CREATE INDEX idx_product_month_revenue_campaign ON product_monthly_revenue(campaign_id,month,product_id);

-- Fuji Yakuhin only: freeze the stored judged balance and switch the card to
-- balance-total pricing. Its unit price is retained but no longer used.
UPDATE item_campaign_assignments SET assigned_amount=(
  SELECT CASE
  WHEN json_valid(i.analysis_json)
    AND json_extract(i.analysis_json,'$.site')='giftee_box'
    AND json_extract(i.analysis_json,'$.kind')='box'
    AND json_type(i.analysis_json,'$.balance') IN ('integer','real')
    AND CAST(json_extract(i.analysis_json,'$.balance') AS REAL) >= 0
    AND CAST(json_extract(i.analysis_json,'$.balance') AS REAL) = CAST(json_extract(i.analysis_json,'$.balance') AS INTEGER)
    THEN CAST(json_extract(i.analysis_json,'$.balance') AS INTEGER)
  WHEN json_valid(i.analysis_json)
    AND json_extract(i.analysis_json,'$.site')='giftee_box'
    AND json_extract(i.analysis_json,'$.kind')='box'
    AND json_type(i.analysis_json,'$.balance')='text'
    AND json_extract(i.analysis_json,'$.balance') <> ''
    AND json_extract(i.analysis_json,'$.balance') NOT GLOB '*[^0-9]*'
    THEN CAST(json_extract(i.analysis_json,'$.balance') AS INTEGER)
  ELSE NULL
END FROM items i WHERE i.id=item_campaign_assignments.item_id)
WHERE product_id IN (
  SELECT p.product_id FROM ledger_products p
  JOIN ui_display_names d ON d.scope='winning' AND d.target_id=p.product_id
  WHERE d.display_name='富士薬品' AND p.output_method='wallet' AND p.is_archived=0);
UPDATE ledger_products SET pricing_mode='balance_total'
WHERE product_id IN (
  SELECT p.product_id FROM ledger_products p
  JOIN ui_display_names d ON d.scope='winning' AND d.target_id=p.product_id
  WHERE d.display_name='富士薬品' AND p.output_method='wallet' AND p.is_archived=0);
INSERT INTO product_monthly_revenue
  (month,campaign_id,product_id,winner_count,pricing_mode,unit_price,unknown_count,amount,
   source_revision,sync_status,attempts,next_attempt_at,last_error,updated_at)
SELECT strftime('%Y-%m',datetime(i.received_at,'+9 hours')),a.campaign_id,a.product_id,COUNT(*),
  'balance_total',NULL,
  COALESCE(SUM(CASE WHEN a.assigned_amount IS NULL THEN 1 ELSE 0 END),0),
  COALESCE(SUM(a.assigned_amount),0),1,'pending',0,NULL,NULL,strftime('%Y-%m-%dT%H:%M:%fZ','now')
FROM item_campaign_assignments a JOIN items i ON i.id=a.item_id
JOIN ledger_products p ON p.product_id=a.product_id
WHERE p.pricing_mode='balance_total' AND i.status='active'
  AND datetime(i.received_at)>=datetime('2026-09-30T15:00:00Z')
GROUP BY strftime('%Y-%m',datetime(i.received_at,'+9 hours')),a.campaign_id,a.product_id
ON CONFLICT(month,product_id) DO UPDATE SET
  winner_count=excluded.winner_count,pricing_mode='balance_total',unit_price=NULL,
  unknown_count=excluded.unknown_count,amount=excluded.amount,
  source_revision=product_monthly_revenue.source_revision+1,
  sync_status='pending',attempts=0,next_attempt_at=NULL,last_error=NULL,
  updated_at=excluded.updated_at
WHERE product_monthly_revenue.finalized_at IS NULL;
