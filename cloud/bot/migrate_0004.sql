ALTER TABLE listings ADD COLUMN pay_txn TEXT;
ALTER TABLE listings ADD COLUMN pay_status TEXT;
CREATE INDEX IF NOT EXISTS idx_listings_pay_txn ON listings(pay_txn);
