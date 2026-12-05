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
