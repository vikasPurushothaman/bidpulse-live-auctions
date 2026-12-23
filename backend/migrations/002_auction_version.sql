-- Goes up by one with every public change, so a screen can ignore live messages that arrive late.
ALTER TABLE auctions ADD COLUMN version BIGINT NOT NULL DEFAULT 0;
