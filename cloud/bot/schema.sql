CREATE TABLE IF NOT EXISTS listings (
  uid INTEGER PRIMARY KEY AUTOINCREMENT,
  status TEXT NOT NULL DEFAULT 'pending',      -- pending | approved | rejected | sold | deleted
  date_utc TEXT NOT NULL,
  reviewed_utc TEXT,
  seller_id INTEGER NOT NULL,
  seller_name TEXT,
  item TEXT NOT NULL,
  cat TEXT NOT NULL,
  price REAL NOT NULL,
  area TEXT NOT NULL,
  phones TEXT NOT NULL DEFAULT '[]',           -- JSON array
  handle TEXT,
  loc TEXT,                                    -- JSON [lat, lon] exact (published rounded)
  photo_ids TEXT NOT NULL DEFAULT '[]',        -- Telegram file_ids
  photo_keys TEXT NOT NULL DEFAULT '[]'        -- KV keys
);
CREATE INDEX IF NOT EXISTS ix_listings_seller ON listings(seller_id, status);
CREATE INDEX IF NOT EXISTS ix_listings_status ON listings(status, date_utc);

CREATE TABLE IF NOT EXISTS sessions (
  user_id INTEGER PRIMARY KEY,
  state TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}',
  updated INTEGER NOT NULL
);

-- photos received during the PHOTOS step (one row per photo: no read-modify-write race on albums)
CREATE TABLE IF NOT EXISTS pending_photos (
  user_id INTEGER NOT NULL,
  msg_id INTEGER NOT NULL,
  file_id TEXT NOT NULL,
  PRIMARY KEY (user_id, msg_id)
);

CREATE TABLE IF NOT EXISTS langs (
  user_id INTEGER PRIMARY KEY,
  lang TEXT NOT NULL
);

-- price alerts
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  cat TEXT,                 -- NULL = any category
  keywords TEXT,            -- space-separated, all must match (with EN/AM synonyms)
  max_price REAL,           -- NULL = any price
  created TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS ix_alerts_active ON alerts(active, user_id);
CREATE TABLE IF NOT EXISTS alert_hits (
  alert_id INTEGER NOT NULL,
  listing_id TEXT NOT NULL,
  ts TEXT NOT NULL,
  PRIMARY KEY (alert_id, listing_id)
);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);

-- buyer reports, hidden items, search log (2026-12-05)
CREATE TABLE IF NOT EXISTS reports (
  listing_id TEXT NOT NULL, user_id INTEGER NOT NULL, reason TEXT NOT NULL, ts TEXT NOT NULL,
  PRIMARY KEY (listing_id, user_id, reason)
);
CREATE TABLE IF NOT EXISTS hidden (listing_id TEXT PRIMARY KEY, reason TEXT, ts TEXT);
CREATE TABLE IF NOT EXISTS searches (id INTEGER PRIMARY KEY AUTOINCREMENT, q TEXT NOT NULL, cat TEXT, results INTEGER, ts TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_searches_ts ON searches(ts);
