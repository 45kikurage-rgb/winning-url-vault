-- Screenshot intake groups: images are deleted once handed out as a ZIP,
-- so only the group record (counts) remains.
CREATE TABLE IF NOT EXISTS screenshot_groups (
  id TEXT PRIMARY KEY,
  total_count INTEGER NOT NULL,
  extracted_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS screenshot_images (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  data_base64 TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_screenshot_images_group ON screenshot_images(group_id);
