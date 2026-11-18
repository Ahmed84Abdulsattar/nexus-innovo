-- live_poll_settings (S3-03).
--   * core.setting poll.asset_list_interval_seconds: how often the worker reads the DATOMS Asset List
--     to write asset status and location (on change only). The bulk rows carry neither (docs/07 section 3.2).
--     The asset list allows 60 requests per 60 s per IP, and one page holds up to 1,000 assets, so 300 s
--     costs one to twenty requests per five minutes at any fleet size. Q54 asks Ahmed to confirm it.
-- Data only: no table changes. ON CONFLICT keeps an admin's value if the key already exists.

-- Up Migration
INSERT INTO core.setting (key, value, description) VALUES
  ('poll.asset_list_interval_seconds', '300', 'How often the Asset List is read to write asset status and location (on change only). Minimum 60. The Asset List allows 60 requests per 60 s per IP (docs/07 section 5, Q54).')
ON CONFLICT (key) DO NOTHING;

-- Down Migration
DELETE FROM core.setting WHERE key = 'poll.asset_list_interval_seconds';
