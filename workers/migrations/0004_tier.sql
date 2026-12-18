-- Earned access tier. Everyone starts free; admins can grant gold.
ALTER TABLE aip_users ADD COLUMN tier TEXT NOT NULL DEFAULT 'free';
CREATE INDEX IF NOT EXISTS idx_aip_users_tier ON aip_users(tier);
