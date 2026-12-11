PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS chiritumo_history_hidden (
  item_id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  hidden_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS product_master (
  id TEXT PRIMARY KEY,
  source_type TEXT NOT NULL DEFAULT 'url',
  raw_name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  redeem_place TEXT NOT NULL,
  specification TEXT NOT NULL DEFAULT '',
  required_conditions TEXT NOT NULL DEFAULT '{}',
  match_key TEXT NOT NULL UNIQUE,
  image_data_uri TEXT,
  confirmed INTEGER NOT NULL DEFAULT 1 CHECK (confirmed IN (0,1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_product_exact ON product_master(normalized_name, specification, redeem_place, required_conditions, confirmed);

CREATE TABLE IF NOT EXISTS cards (
  intake_source TEXT NOT NULL DEFAULT 'arunomatic',
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL,
  expires_on TEXT NOT NULL DEFAULT '',
  locked INTEGER NOT NULL DEFAULT 1 CHECK (locked IN (0,1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(product_id) REFERENCES product_master(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_card_exact ON cards(product_id, expires_on, intake_source);

CREATE TABLE IF NOT EXISTS pending_confirmations (
  intake_source TEXT NOT NULL DEFAULT 'arunomatic',
  id TEXT PRIMARY KEY,
  match_key TEXT NOT NULL,
  expires_on TEXT NOT NULL,
  source_type TEXT NOT NULL DEFAULT 'url',
  raw_name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  redeem_place TEXT NOT NULL,
  specification TEXT NOT NULL DEFAULT '',
  required_conditions TEXT NOT NULL DEFAULT '{}',
  image_data_uri TEXT,
  analysis_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_exact ON pending_confirmations(match_key, expires_on, intake_source);

CREATE TABLE IF NOT EXISTS items (
  intake_source TEXT NOT NULL DEFAULT 'arunomatic',
  id TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  canonical_value TEXT NOT NULL UNIQUE,
  value_type TEXT NOT NULL,
  cokeon_code TEXT,
  card_id TEXT,
  pending_id TEXT,
  status TEXT NOT NULL DEFAULT 'received',
  analysis_json TEXT,
  received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  analyzed_at TEXT,
  classified_at TEXT,
  FOREIGN KEY(card_id) REFERENCES cards(id),
  FOREIGN KEY(pending_id) REFERENCES pending_confirmations(id)
);
CREATE INDEX IF NOT EXISTS idx_items_card ON items(card_id, status, received_at, id);
CREATE INDEX IF NOT EXISTS idx_items_pending ON items(pending_id, status);
CREATE INDEX IF NOT EXISTS idx_items_received_status ON items(datetime(received_at),status,id);
CREATE INDEX IF NOT EXISTS idx_items_cokeon_code ON items(cokeon_code) WHERE cokeon_code IS NOT NULL;

CREATE TABLE IF NOT EXISTS analysis_jobs (
  id TEXT PRIMARY KEY,
  client_request_id TEXT NOT NULL UNIQUE,
  input_total INTEGER NOT NULL DEFAULT 0,
  input_duplicates INTEGER NOT NULL DEFAULT 0,
  existing_count INTEGER NOT NULL DEFAULT 0,
  accepted_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'receiving',
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  started_at TEXT,
  completed_at TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finalize_owner TEXT,
  finalize_until TEXT
);
CREATE INDEX IF NOT EXISTS idx_analysis_jobs_created ON analysis_jobs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_analysis_jobs_recovery ON analysis_jobs(status,updated_at);
CREATE TABLE IF NOT EXISTS analysis_finalize_guard (
  job_id TEXT PRIMARY KEY,
  current_owner INTEGER NOT NULL CHECK(current_owner=1)
);

CREATE TABLE IF NOT EXISTS analysis_job_items (
  job_id TEXT NOT NULL,
  item_id TEXT NOT NULL UNIQUE,
  ordinal INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued',
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(job_id,item_id),
  FOREIGN KEY(job_id) REFERENCES analysis_jobs(id) ON DELETE CASCADE,
  FOREIGN KEY(item_id) REFERENCES items(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_job_items_state ON analysis_job_items(job_id,state,ordinal);

CREATE TABLE IF NOT EXISTS analysis_staging (
  item_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  batch_no INTEGER NOT NULL,
  result_json TEXT,
  error_reason TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(job_id) REFERENCES analysis_jobs(id) ON DELETE CASCADE,
  FOREIGN KEY(item_id) REFERENCES items(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_analysis_staging_job ON analysis_staging(job_id,batch_no,item_id);

CREATE TABLE IF NOT EXISTS unresolved_items (
  item_id TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  pattern_key TEXT NOT NULL DEFAULT '',
  retry_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(item_id) REFERENCES items(id)
);
CREATE INDEX IF NOT EXISTS idx_unresolved_pattern ON unresolved_items(pattern_key, updated_at);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  item_id TEXT,
  action TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_audit_item ON audit_log(item_id, created_at);

CREATE TABLE IF NOT EXISTS auth_rate_limits (
  identifier_hash TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0,
  window_started TEXT NOT NULL,
  blocked_until TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Central ledger integration. product_master.id remains the Vault-internal
-- recognition master. ledger_products.product_id is issued only on campaign
-- assignment and is immutable within that campaign.
CREATE TABLE IF NOT EXISTS vault_campaigns (
  campaign_id TEXT PRIMARY KEY,
  campaign_name TEXT NOT NULL,
  lottery_start_date TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('active','closing','closed','correcting')),
  is_archived INTEGER NOT NULL DEFAULT 0 CHECK(is_archived IN (0,1)),
  current_winner_count INTEGER,
  final_winner_count INTEGER,
  final_account_count INTEGER,
  last_refreshed_at TEXT NOT NULL,
  closed_at TEXT,
  data_deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_vault_campaigns_status ON vault_campaigns(is_archived,status,lottery_start_date,campaign_id);
CREATE INDEX IF NOT EXISTS idx_vault_campaigns_closed_at ON vault_campaigns(status,closed_at,campaign_id);

-- Hash tombstones of items deleted by the closed-campaign cleanup, kept
-- indefinitely so duplicate detection outlives the item rows.
CREATE TABLE IF NOT EXISTS item_tombstones (
  canonical_hash TEXT PRIMARY KEY,
  cokeon_code TEXT,
  deleted_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_item_tombstones_cokeon_code
  ON item_tombstones(cokeon_code) WHERE cokeon_code IS NOT NULL;

CREATE TABLE IF NOT EXISTS ledger_products (
  product_id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL,
  card_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  redemption_place TEXT,
  product_spec TEXT,
  valid_until TEXT,
  identity_key TEXT NOT NULL,
  assigned_at TEXT NOT NULL,
  output_method TEXT NOT NULL DEFAULT 'unset' CHECK(output_method IN ('unset','normal','cokeon','wallet','paypay','text_single')),
  show_in_permanent INTEGER NOT NULL DEFAULT 0 CHECK(show_in_permanent IN (0,1)),
  unit_price INTEGER CHECK(unit_price IS NULL OR (typeof(unit_price)='integer' AND unit_price BETWEEN 0 AND 9007199254740991)),
  pricing_mode TEXT NOT NULL DEFAULT 'unit_price' CHECK(pricing_mode IN ('unit_price','balance_total')),
  balance_total_auto INTEGER NOT NULL DEFAULT 1 CHECK(balance_total_auto IN (0,1)),
  is_archived INTEGER NOT NULL DEFAULT 0 CHECK(is_archived IN (0,1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(card_id) REFERENCES cards(id),
  UNIQUE(campaign_id,identity_key)
);
CREATE INDEX IF NOT EXISTS idx_ledger_products_campaign ON ledger_products(campaign_id,product_id);
CREATE INDEX IF NOT EXISTS idx_ledger_products_card ON ledger_products(card_id,campaign_id);

CREATE TABLE IF NOT EXISTS item_campaign_assignments (
  item_id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  assigned_at TEXT NOT NULL,
  assigned_amount INTEGER CHECK(assigned_amount IS NULL OR (typeof(assigned_amount)='integer' AND assigned_amount BETWEEN 0 AND 9007199254740991)),
  exported_at TEXT,
  export_method TEXT,
  export_batch_id TEXT,
  FOREIGN KEY(item_id) REFERENCES items(id) ON DELETE CASCADE,
  FOREIGN KEY(product_id) REFERENCES ledger_products(product_id)
);
CREATE INDEX IF NOT EXISTS idx_item_assignments_product ON item_campaign_assignments(product_id,item_id);
CREATE INDEX IF NOT EXISTS idx_item_assignments_campaign ON item_campaign_assignments(campaign_id,item_id);
CREATE INDEX IF NOT EXISTS idx_item_assignments_export ON item_campaign_assignments(product_id,exported_at,item_id);

CREATE TABLE IF NOT EXISTS export_batches (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL,
  item_ids_json TEXT NOT NULL CHECK(json_valid(item_ids_json)),
  copy_order TEXT NOT NULL DEFAULT 'received' CHECK(copy_order IN ('received','asc')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','completed','cancelled')),
  item_count INTEGER NOT NULL DEFAULT 0 CHECK(item_count >= 0),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  completed_at TEXT,
  cancelled_at TEXT,
  FOREIGN KEY(product_id) REFERENCES ledger_products(product_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_export_one_pending ON export_batches(status) WHERE status='pending';
CREATE INDEX IF NOT EXISTS idx_export_batches_product ON export_batches(product_id,created_at DESC);

CREATE TABLE IF NOT EXISTS ledger_sync_series (
  source_record_id TEXT PRIMARY KEY,
  current_revision INTEGER NOT NULL DEFAULT 0 CHECK(current_revision >= 0),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS ledger_outbox (
  id TEXT PRIMARY KEY,
  source_record_id TEXT NOT NULL,
  source_revision INTEGER NOT NULL,
  method TEXT NOT NULL DEFAULT 'POST' CHECK(method IN ('POST')),
  path TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sent','failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
  next_attempt_at TEXT,
  last_error TEXT,
  ledger_result TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  sent_at TEXT,
  UNIQUE(source_record_id,source_revision)
);
CREATE INDEX IF NOT EXISTS idx_ledger_outbox_due ON ledger_outbox(status,next_attempt_at,created_at);

CREATE TABLE IF NOT EXISTS product_monthly_revenue (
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
CREATE INDEX IF NOT EXISTS idx_product_month_revenue_due ON product_monthly_revenue(sync_status,next_attempt_at,updated_at);
CREATE INDEX IF NOT EXISTS idx_product_month_revenue_campaign ON product_monthly_revenue(campaign_id,month,product_id);


CREATE TABLE IF NOT EXISTS sending_tokens (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sending_tokens_device ON sending_tokens(device_id,revoked_at);
CREATE TABLE IF NOT EXISTS intake_receipts (
  job_id TEXT PRIMARY KEY REFERENCES analysis_jobs(id) ON DELETE CASCADE,
  owner_key TEXT NOT NULL,
  client_request_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  raw_json TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  cursor INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'receiving',
  dispatched INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE(owner_key,client_request_id)
);
CREATE INDEX IF NOT EXISTS idx_intake_recovery ON intake_receipts(dispatched,created_at);
CREATE TABLE IF NOT EXISTS sending_rate_limits (
  device_id TEXT PRIMARY KEY,
  window INTEGER NOT NULL,
  attempts INTEGER NOT NULL
);


-- Isolated provisional inbox: existing records and current normal receive remain unchanged.
CREATE TABLE IF NOT EXISTS provisional_mode (
  id INTEGER PRIMARY KEY CHECK(id=1),
  mode TEXT NOT NULL DEFAULT 'normal' CHECK(mode IN ('normal','A','B','C','D','E')),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT OR IGNORE INTO provisional_mode(id,mode) VALUES (1,'normal');

CREATE TABLE IF NOT EXISTS provisional_buckets (
  id TEXT PRIMARY KEY,
  slot TEXT NOT NULL CHECK(slot IN ('A','B','C','D','E')),
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','published')),
  published_card_id TEXT,
  draft_unit_price INTEGER,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  published_at TEXT,
  FOREIGN KEY(published_card_id) REFERENCES cards(id)
);
CREATE INDEX IF NOT EXISTS idx_provisional_buckets_slot ON provisional_buckets(slot,status);

CREATE TABLE IF NOT EXISTS provisional_slots (
  slot TEXT PRIMARY KEY CHECK(slot IN ('A','B','C','D','E')),
  active_bucket_id TEXT NOT NULL REFERENCES provisional_buckets(id)
);
INSERT OR IGNORE INTO provisional_buckets(id,slot) VALUES
 ('initial-A','A'),('initial-B','B'),('initial-C','C'),('initial-D','D'),('initial-E','E');
INSERT OR IGNORE INTO provisional_slots(slot,active_bucket_id) VALUES
 ('A','initial-A'),('B','initial-B'),('C','initial-C'),('D','initial-D'),('E','initial-E');

CREATE TABLE IF NOT EXISTS provisional_receipts (
  id TEXT PRIMARY KEY,
  owner_key TEXT NOT NULL,
  client_request_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  bucket_id TEXT NOT NULL REFERENCES provisional_buckets(id),
  raw_json TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  cursor INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'receiving' CHECK(status IN ('receiving','stored')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(owner_key,client_request_id)
);
CREATE INDEX IF NOT EXISTS idx_provisional_receipts_bucket ON provisional_receipts(bucket_id,status);

CREATE TABLE IF NOT EXISTS provisional_entries (
  item_id TEXT PRIMARY KEY REFERENCES items(id),
  receipt_id TEXT NOT NULL REFERENCES provisional_receipts(id),
  bucket_id TEXT NOT NULL REFERENCES provisional_buckets(id),
  source_label TEXT NOT NULL DEFAULT '',
  parsed_expiry TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_provisional_entries_bucket ON provisional_entries(bucket_id,item_id);

-- Non-destructive, single-browser login identity and signed challenge replay gate.
-- All existing items, cards, revenue and ARUNOMATIC send-only tokens are untouched.
CREATE TABLE IF NOT EXISTS vault_login_device (
  id INTEGER PRIMARY KEY CHECK(id=1),
  credential_id TEXT NOT NULL,
  public_jwk TEXT NOT NULL,
  pairing_fingerprint TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS vault_login_nonces (
  nonce TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vault_login_nonces_expiry ON vault_login_nonces(expires_at);
-- UI aliases only. No existing rows, identities, prices, or revenue are changed.
CREATE TABLE IF NOT EXISTS ui_display_names (
  scope TEXT NOT NULL CHECK(scope IN ('sorting','winning')),
  target_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(scope,target_id)
);
-- Reversible list organization only. No business lifecycle or existing rows change.
CREATE TABLE IF NOT EXISTS ui_product_settings (
  product_id TEXT PRIMARY KEY,
  manual_finished INTEGER NOT NULL DEFAULT 0 CHECK(manual_finished IN (0,1)),
  updated_at TEXT NOT NULL,
  FOREIGN KEY(product_id) REFERENCES ledger_products(product_id)
);

CREATE TABLE IF NOT EXISTS tiktok_video_links (
  item_id TEXT PRIMARY KEY REFERENCES items(id),
  exported_at TEXT,
  export_batch_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_tiktok_video_unexported ON tiktok_video_links(exported_at,item_id);
CREATE TABLE IF NOT EXISTS tiktok_video_batches (
  id TEXT PRIMARY KEY,
  item_ids_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','completed','cancelled')),
  created_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tiktok_video_pending ON tiktok_video_batches(status) WHERE status='pending';

CREATE INDEX IF NOT EXISTS idx_items_intake_status ON items(intake_source,status,received_at,id);
CREATE INDEX IF NOT EXISTS idx_cards_intake ON cards(intake_source,id);
CREATE INDEX IF NOT EXISTS idx_pending_intake ON pending_confirmations(intake_source,id);

CREATE TABLE IF NOT EXISTS vault_single_wins (
  request_id TEXT PRIMARY KEY NOT NULL,
  snapshot_key TEXT NOT NULL,
  preview_token TEXT NOT NULL,
  card_id TEXT NOT NULL,
  intake_source TEXT NOT NULL CHECK(intake_source IN ('arunomatic','chiritumo')),
  item_ids_json TEXT NOT NULL CHECK(json_valid(item_ids_json)),
  product_json TEXT NOT NULL CHECK(json_valid(product_json)),
  registration_date TEXT NOT NULL,
  campaign_id TEXT,
  product_id TEXT NOT NULL UNIQUE,
  assigned_count INTEGER NOT NULL DEFAULT 0,
  checked INTEGER NOT NULL DEFAULT 1 CHECK(checked=1),
  created_at TEXT NOT NULL,
  completed_at TEXT,
  invalidated_at TEXT,
  FOREIGN KEY(card_id) REFERENCES cards(id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_single_wins_card ON vault_single_wins(card_id,intake_source,created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_single_wins_snapshot ON vault_single_wins(snapshot_key) WHERE invalidated_at IS NULL;

