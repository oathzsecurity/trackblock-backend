CREATE TABLE IF NOT EXISTS trackblock_owner_devices (
  serial text PRIMARY KEY,
  claim_hash char(64),
  telemetry_hash char(64) NOT NULL,
  owner_uid text,
  name text NOT NULL,
  schedule jsonb NOT NULL,
  chase boolean NOT NULL DEFAULT false,
  revision integer NOT NULL DEFAULT 0,
  applied_revision integer,
  reported_mode text CHECK (reported_mode IN ('armed', 'heartbeat', 'chase')),
  last_seen timestamptz,
  claimed_at timestamptz
);

CREATE INDEX IF NOT EXISTS trackblock_owner_devices_owner
  ON trackblock_owner_devices (owner_uid);

CREATE TABLE IF NOT EXISTS trackblock_owner_fixes (
  serial text NOT NULL REFERENCES trackblock_owner_devices(serial) ON DELETE CASCADE,
  fixed_at timestamptz NOT NULL,
  latitude double precision NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude double precision NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  accuracy_m double precision CHECK (accuracy_m >= 0),
  PRIMARY KEY (serial, fixed_at)
);
ALTER TABLE trackblock_owner_devices
  ADD COLUMN IF NOT EXISTS manual_mode text CHECK (manual_mode IN ('armed', 'heartbeat')),
  ADD COLUMN IF NOT EXISTS chase_origin text CHECK (chase_origin IN ('manual', 'movement')),
  ADD COLUMN IF NOT EXISTS chase_started_at timestamptz;
CREATE TABLE IF NOT EXISTS trackblock_owner_alerts (
  serial text NOT NULL REFERENCES trackblock_owner_devices(serial) ON DELETE CASCADE,
  chase_revision integer NOT NULL,
  chase_started_at timestamptz NOT NULL,
  channel text NOT NULL CHECK (channel IN ('sms', 'call', 'repeat_call')),
  available_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'accepted', 'failed', 'unknown', 'cancelled')),
  attempted_at timestamptz,
  provider_sid text,
  provider_error text,
  PRIMARY KEY (serial, chase_revision, channel)
);

CREATE INDEX IF NOT EXISTS trackblock_owner_alerts_pending
  ON trackblock_owner_alerts (available_at) WHERE status = 'pending';
