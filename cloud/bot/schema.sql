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
