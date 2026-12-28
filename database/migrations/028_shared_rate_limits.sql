-- SmartPark: request limits counted in the database, so every API server shares them.

CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  bucket_key CHAR(64) PRIMARY KEY,
  hits INT UNSIGNED NOT NULL,
  reset_at DATETIME(3) NOT NULL,
  KEY idx_rate_limit_reset (reset_at)
);
