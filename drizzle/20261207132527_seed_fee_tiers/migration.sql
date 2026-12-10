-- Launch tiers (whole PKR). Change them by inserting a row with a later effective_from, never by editing these.
INSERT INTO "fee_config" ("vehicle_type", "half_threshold", "half_fee", "full_threshold", "full_fee", "effective_from") VALUES
  ('car', 1300, 180, 2500, 370, '2026-01-01'),
  ('bike', 550, 90, 1200, 160, '2026-01-01');
