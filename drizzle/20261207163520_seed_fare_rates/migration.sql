-- Starting suggested-fare rates (whole PKR), approved by the owner. To change: add a row with a later effective_from.
INSERT INTO "fare_config" ("vehicle_type", "base", "per_km", "per_min", "minimum", "effective_from") VALUES
  ('car', 100, 45, 5, 200, '2026-01-01'),
  ('bike', 40, 22, 2, 100, '2026-01-01');
