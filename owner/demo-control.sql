ALTER TABLE trackblock_owner_devices
  ADD COLUMN IF NOT EXISTS manual_mode text CHECK (manual_mode IN ('armed', 'heartbeat')),
  ADD COLUMN IF NOT EXISTS chase_origin text CHECK (chase_origin IN ('manual', 'movement')),
  ADD COLUMN IF NOT EXISTS chase_started_at timestamptz;
