-- All money columns are whole cents (BIGINT). $420.50 is stored as 42050.

CREATE TABLE users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('seller', 'bidder', 'admin')),
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE items (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id   UUID NOT NULL REFERENCES users (id),
  title       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category    TEXT NOT NULL,
  condition   TEXT NOT NULL,
  photos      JSONB NOT NULL DEFAULT '[]',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX items_seller_idx ON items (seller_id);

CREATE TABLE auctions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id         UUID NOT NULL REFERENCES items (id),
  status          TEXT NOT NULL DEFAULT 'scheduled'
                  CHECK (status IN ('scheduled', 'live', 'sold', 'unsold', 'cancelled')),
  start_at        TIMESTAMPTZ NOT NULL,
  ends_at         TIMESTAMPTZ NOT NULL,
  max_end_at      TIMESTAMPTZ NOT NULL,          -- hard cap for anti-sniping extensions
  extension_count INTEGER NOT NULL DEFAULT 0 CHECK (extension_count >= 0),
  starting_price  BIGINT NOT NULL CHECK (starting_price > 0),
  reserve_price   BIGINT CHECK (reserve_price > 0), -- NULL means no reserve
  current_price   BIGINT CHECK (current_price > 0), -- NULL until the first bid
  leader_id       UUID REFERENCES users (id),
  winner_id       UUID REFERENCES users (id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_at > start_at),
  CHECK (max_end_at >= ends_at),
  CHECK ((winner_id IS NOT NULL) = (status = 'sold'))
);
CREATE INDEX auctions_status_ends_idx ON auctions (status, ends_at);

CREATE TABLE bids (
  -- The id grows in the order the server accepted bids. Timestamps can tie, ids cannot.
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bid_id     UUID NOT NULL UNIQUE,               -- made by the client, so a retry is not a second bid
  auction_id UUID NOT NULL REFERENCES auctions (id),
  bidder_id  UUID NOT NULL REFERENCES users (id),
  amount     BIGINT NOT NULL CHECK (amount > 0),
  is_proxy   BOOLEAN NOT NULL DEFAULT false,
  status     TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX bids_auction_idx ON bids (auction_id, id);
CREATE INDEX bids_bidder_idx ON bids (bidder_id);

CREATE TABLE max_bids (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  auction_id UUID NOT NULL REFERENCES auctions (id),
  bidder_id  UUID NOT NULL REFERENCES users (id),
  amount     BIGINT NOT NULL CHECK (amount > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (auction_id, bidder_id)
);

CREATE TABLE sold_items (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title       TEXT NOT NULL,
  category    TEXT NOT NULL,
  condition   TEXT NOT NULL,
  brand       TEXT,
  final_price BIGINT NOT NULL CHECK (final_price > 0),
  sold_at     DATE NOT NULL
);
CREATE INDEX sold_items_lookup_idx ON sold_items (category, condition);

CREATE TABLE fraud_alerts (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  auction_id  UUID NOT NULL REFERENCES auctions (id),
  bidder_id   UUID NOT NULL REFERENCES users (id),
  score       INTEGER NOT NULL,
  signals     JSONB NOT NULL DEFAULT '[]',
  explanation TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'confirmed', 'dismissed')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (auction_id, bidder_id)
);

CREATE TABLE payments (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  auction_id   UUID NOT NULL REFERENCES auctions (id),
  bidder_id    UUID NOT NULL REFERENCES users (id),
  amount       BIGINT NOT NULL CHECK (amount > 0),
  status       TEXT NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending', 'succeeded', 'failed')),
  provider_ref TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX payments_auction_idx ON payments (auction_id);

CREATE TABLE notifications (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    UUID NOT NULL REFERENCES users (id),
  auction_id UUID REFERENCES auctions (id),
  type       TEXT NOT NULL,
  payload    JSONB NOT NULL DEFAULT '{}',
  status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX notifications_user_idx ON notifications (user_id);
