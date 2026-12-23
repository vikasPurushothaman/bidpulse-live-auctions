-- One saved card per person. Only a reference: the card number itself never reaches our server.
CREATE TABLE cards (
  user_id        UUID PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  provider       TEXT NOT NULL CHECK (provider IN ('mock', 'stripe')),
  customer_ref   TEXT,
  payment_method TEXT NOT NULL,
  brand          TEXT NOT NULL,
  last4          TEXT NOT NULL,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Stripe customers are kept even when the card is replaced.
ALTER TABLE users ADD COLUMN stripe_customer TEXT;

-- pending: to be charged. offered: the next bidder may accept. refused / expired: they did not.
ALTER TABLE payments DROP CONSTRAINT payments_status_check;
ALTER TABLE payments
  ADD CONSTRAINT payments_status_check CHECK (status IN ('offered', 'pending', 'succeeded', 'failed', 'refused', 'expired')),
  ADD COLUMN reason TEXT,
  ADD COLUMN offer_expires_at TIMESTAMPTZ,
  ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD CONSTRAINT payments_once_per_bidder UNIQUE (auction_id, bidder_id);
-- The database itself makes sure that an item is never sold to two people.
CREATE UNIQUE INDEX payments_one_buyer ON payments (auction_id) WHERE status IN ('offered', 'pending', 'succeeded');
CREATE INDEX payments_open_idx ON payments (status) WHERE status IN ('offered', 'pending');
CREATE INDEX payments_bidder_idx ON payments (bidder_id);

ALTER TABLE notifications ADD COLUMN sent_at TIMESTAMPTZ;
CREATE INDEX notifications_pending_idx ON notifications (id) WHERE status = 'pending';

-- Databases from before this change: bidders get a pretend card. One demo bidder stays without, to show that screen.
INSERT INTO cards (user_id, provider, payment_method, brand, last4)
SELECT id, 'mock', 'works', 'visa', '4242' FROM users WHERE role = 'bidder' AND email <> 'bidder3@demo.com';
