-- Schema installation is shared by startup and the provisioner.
SELECT pg_advisory_xact_lock(72518461);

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

DO $chase_history$
BEGIN
  IF to_regclass('trackblock_owner_chases') IS NOT NULL THEN
    RETURN;
  END IF;

  CREATE TABLE trackblock_owner_chases (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    serial text NOT NULL REFERENCES trackblock_owner_devices(serial) ON DELETE CASCADE,
    started_at timestamptz NOT NULL,
    ended_at timestamptz,
    origin text CHECK (origin IN ('manual', 'movement')),
    UNIQUE (serial, started_at)
  );
  CREATE SEQUENCE trackblock_owner_chase_fix_sequence;
  ALTER TABLE trackblock_owner_fixes
    ADD COLUMN chase_started_at timestamptz,
    ADD COLUMN chase_sequence bigint;
  CREATE INDEX trackblock_owner_fixes_chase
    ON trackblock_owner_fixes (serial, chase_started_at, chase_sequence)
    WHERE chase_started_at IS NOT NULL;

  UPDATE trackblock_owner_devices SET chase_started_at = clock_timestamp()
  WHERE chase AND chase_started_at IS NULL;

  CREATE FUNCTION record_trackblock_chase() RETURNS trigger LANGUAGE plpgsql AS $function$
  BEGIN
    IF OLD.chase AND (NOT NEW.chase OR OLD.chase_started_at IS DISTINCT FROM NEW.chase_started_at) THEN
      UPDATE trackblock_owner_chases SET ended_at = clock_timestamp()
      WHERE serial = OLD.serial AND started_at = OLD.chase_started_at;
    END IF;
    IF NEW.chase AND NEW.chase_started_at IS NOT NULL AND
        (NOT OLD.chase OR OLD.chase_started_at IS DISTINCT FROM NEW.chase_started_at) THEN
      INSERT INTO trackblock_owner_chases (serial, started_at, origin)
      VALUES (NEW.serial, NEW.chase_started_at, NEW.chase_origin);
    END IF;
    RETURN NEW;
  END;
  $function$;

  CREATE TRIGGER trackblock_chase_transition
    AFTER UPDATE OF chase, chase_started_at ON trackblock_owner_devices
    FOR EACH ROW EXECUTE FUNCTION record_trackblock_chase();

  -- A chase already active at rollout can be recovered from its known start time.
  INSERT INTO trackblock_owner_chases (serial, started_at, origin)
  SELECT serial, chase_started_at, chase_origin FROM trackblock_owner_devices
  WHERE chase AND chase_started_at IS NOT NULL;

  UPDATE trackblock_owner_fixes f
  SET chase_started_at = c.started_at, chase_sequence = nextval('trackblock_owner_chase_fix_sequence')
  FROM trackblock_owner_chases c
  WHERE f.serial = c.serial AND f.fixed_at >= c.started_at;
END;
$chase_history$;

CREATE TABLE IF NOT EXISTS trackblock_owner_schedule_events (
  serial text NOT NULL REFERENCES trackblock_owner_devices(serial) ON DELETE CASCADE,
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  mode text NOT NULL CHECK (mode IN ('armed', 'heartbeat')),
  PRIMARY KEY (serial, occurred_at, mode)
);
