-- Which browsers and networks an account has used. Only a keyed hash is saved, never the address itself.
CREATE TABLE user_devices (
  user_id    UUID NOT NULL REFERENCES users (id),
  kind       TEXT NOT NULL CHECK (kind IN ('device', 'network')),
  hash       TEXT NOT NULL,
  first_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, kind, hash)
);
CREATE INDEX user_devices_hash_idx ON user_devices (kind, hash);

-- Who decided about an alert, and when.
ALTER TABLE fraud_alerts
  ADD COLUMN reviewed_by UUID REFERENCES users (id),
  ADD COLUMN reviewed_at TIMESTAMPTZ;
CREATE INDEX fraud_alerts_bidder_idx ON fraud_alerts (bidder_id);
