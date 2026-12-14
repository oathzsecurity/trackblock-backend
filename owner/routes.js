import express from "express";
import { getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { digest, parseSchedule, targetMode, validSerial } from "./settings.js";

const deviceFields = "serial, name, schedule, chase, revision, applied_revision, reported_mode, last_seen, manual_mode, chase_origin, chase_started_at";
const chaseFields = "c.id, c.started_at, c.ended_at, c.origin";
const chaseIdPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const modes = new Set(["armed", "heartbeat", "chase"]);

async function verifyOwner(token) {
  const app = getApps()[0] ?? initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID || "oathz-cloud" });
  return (await getAuth(app).verifyIdToken(token)).uid;
}

function bearer(req) {
  return req.get("authorization")?.match(/^Bearer ([!-~]{1,8192})$/)?.[1];
}

function deviceSettings(device) {
  return {
    revision: device.revision,
    schedule: device.schedule,
    chase: device.chase,
    manual_mode: device.manual_mode ?? null,
    desired_mode: targetMode(device.schedule, device.chase, new Date(), device.manual_mode),
  };
}

const settingsFields = "revision, schedule, chase, manual_mode";

function route(action) {
  return (req, res, next) => Promise.resolve(action(req, res, next)).catch(next);
}

export function ownerRoutes(db, authenticate = verifyOwner) {
  const router = express.Router();
  router.use((_, res, next) => { res.set("Cache-Control", "no-store"); next(); });

  router.get("/telemetry/:serial/settings", route(async (req, res) => {
    const token = bearer(req);
    const { serial } = req.params;
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return res.status(401).json({ error: "Device credentials required." });
    if (!validSerial(serial)) return res.status(400).json({ error: "Invalid device serial." });
    const result = await db.query(
      `SELECT ${settingsFields} FROM trackblock_owner_devices WHERE serial = $1 AND telemetry_hash = $2`, [serial, digest(token)]);
    if (!result.rows[0]) return res.status(401).json({ error: "Invalid device credentials." });
    res.json(deviceSettings(result.rows[0]));
  }));

  router.post("/telemetry", route(async (req, res) => {
    const token = bearer(req);
    const { serial, fix = null, applied_revision = null, mode = null, movement_confirmed = false,
      schedule_events = [] } = req.body || {};
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return res.status(401).json({ error: "Device credentials required." });
    if (!validSerial(serial) || typeof movement_confirmed !== "boolean" ||
        (movement_confirmed && (mode !== "armed" || !fix)) || (mode !== null && !modes.has(mode)) ||
        (applied_revision !== null && (!Number.isInteger(applied_revision) || applied_revision < 0 || applied_revision > 2147483647)) ||
        ((mode === null) !== (applied_revision === null))) {
      return res.status(400).json({ error: "Invalid device report." });
    }
    if (fix !== null &&
        (!Number.isFinite(fix.latitude) || Math.abs(fix.latitude) > 90 || !Number.isFinite(fix.longitude) ||
          Math.abs(fix.longitude) > 180 || typeof fix.fixed_at !== "string" ||
          !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(fix.fixed_at) ||
          !Number.isFinite(Date.parse(fix.fixed_at)) || Date.parse(fix.fixed_at) > Date.now() + 300000 ||
          (fix.accuracy_m != null && (!Number.isFinite(fix.accuracy_m) || fix.accuracy_m < 0)))) {
      return res.status(400).json({ error: "Invalid GPS fix." });
    }
    const latestAllowed = Math.floor(Date.now() / 1000) + 300;
    if (!Array.isArray(schedule_events) || schedule_events.length > 12 ||
        !schedule_events.every(event => event && ["armed", "heartbeat"].includes(event.mode) &&
          Number.isSafeInteger(event.occurred_at) && event.occurred_at >= 1735689600 &&
          event.occurred_at <= latestAllowed)) {
      return res.status(400).json({ error: "Invalid schedule history." });
    }
    // The firmware only detects movement once it has acknowledged an armed revision.
    // A newer owner command always takes priority over an in-flight movement report.
    let startChase = false;
    const tokenHash = digest(token);
    if (movement_confirmed && Math.abs(Date.now() - Date.parse(fix.fixed_at)) <= 15000) {
      const candidate = await db.query(
        `SELECT ${settingsFields} FROM trackblock_owner_devices WHERE serial = $1 AND telemetry_hash = $2`, [serial, tokenHash]);
      const current = candidate.rows[0];
      startChase = current?.revision === applied_revision && deviceSettings(current).desired_mode === "armed";
    }
    const result = await db.query(`
      WITH candidate AS (
        SELECT serial, COALESCE(
          $9::boolean AND NOT chase AND revision = $3
          AND applied_revision = $3 AND reported_mode = 'armed', false
        ) AS start_chase
        FROM trackblock_owner_devices WHERE serial = $1 AND telemetry_hash = $2
        FOR UPDATE
      ), authorized AS (
        UPDATE trackblock_owner_devices
        SET last_seen = NOW(),
            applied_revision = CASE WHEN revision = $3 AND $4::text IS NOT NULL THEN $3 ELSE applied_revision END,
            reported_mode = CASE WHEN revision = $3 AND $4::text IS NOT NULL THEN $4 ELSE reported_mode END,
            chase = chase OR candidate.start_chase,
            chase_origin = CASE WHEN candidate.start_chase THEN 'movement' ELSE chase_origin END,
            chase_started_at = CASE WHEN candidate.start_chase THEN clock_timestamp() ELSE chase_started_at END,
            revision = revision + candidate.start_chase::int
        FROM candidate
        WHERE trackblock_owner_devices.serial = candidate.serial
        RETURNING trackblock_owner_devices.serial, ${settingsFields}, owner_uid, chase_started_at, candidate.start_chase
      ), position AS (
        SELECT serial, CASE WHEN chase AND (start_chase OR $5::timestamptz >= chase_started_at)
          THEN chase_started_at END AS chase_started_at
        FROM authorized
        WHERE $5::timestamptz IS NOT NULL
      ), write_fix AS (
        INSERT INTO trackblock_owner_fixes AS stored
          (serial, fixed_at, latitude, longitude, accuracy_m, chase_started_at, chase_sequence)
        SELECT serial, $5::timestamptz, $6::double precision, $7::double precision, $8::double precision, chase_started_at,
          CASE WHEN chase_started_at IS NOT NULL THEN nextval('trackblock_owner_chase_fix_sequence') END
        FROM position
        ON CONFLICT (serial, fixed_at) DO UPDATE
        SET chase_started_at = EXCLUDED.chase_started_at, chase_sequence = EXCLUDED.chase_sequence
        WHERE stored.chase_started_at IS NULL AND EXCLUDED.chase_started_at IS NOT NULL
      ), write_schedule_events AS (
        INSERT INTO trackblock_owner_schedule_events (serial, occurred_at, mode)
        SELECT authorized.serial, to_timestamp(event.occurred_at), event.mode
        FROM authorized CROSS JOIN jsonb_to_recordset($10::jsonb) AS event(occurred_at double precision, mode text)
        ON CONFLICT (serial, occurred_at, mode) DO NOTHING
      ), queue_alerts AS (
        INSERT INTO trackblock_owner_alerts (serial, chase_revision, chase_started_at, channel, available_at)
        SELECT serial, revision, chase_started_at, delivery.channel, chase_started_at + delivery.delay
        FROM authorized CROSS JOIN (VALUES
          ('sms', INTERVAL '0 seconds'),
          ('call', INTERVAL '0 seconds'),
          ('repeat_call', INTERVAL '25 seconds')
        ) AS delivery(channel, delay)
        WHERE start_chase AND owner_uid IS NOT NULL
        ON CONFLICT (serial, chase_revision, channel) DO NOTHING
      )
      SELECT ${settingsFields} FROM authorized`,
    [serial, tokenHash, applied_revision, mode, fix?.fixed_at ?? null, fix?.latitude ?? null, fix?.longitude ?? null, fix?.accuracy_m ?? null, startChase, JSON.stringify(schedule_events)]);
    const device = result.rows[0];
    if (!device) return res.status(401).json({ error: "Invalid device credentials." });
    res.json({ ...deviceSettings(device), schedule_events_saved: true });
  }));

  router.use("/owner", route(async (req, res, next) => {
    const token = bearer(req);
    if (!token) return res.status(401).json({ error: "Sign in to your TrackBlock account." });
    try { req.ownerUid = await authenticate(token); }
    catch { return res.status(401).json({ error: "Sign in again to continue." }); }
    next();
  }));

  router.get("/owner/devices", route(async (req, res) => {
    const result = await db.query(`
      SELECT ${deviceFields},
        (SELECT c.id FROM trackblock_owner_chases c WHERE c.serial = d.serial AND c.started_at = d.chase_started_at
          AND d.chase AND c.ended_at IS NULL) AS active_chase_id,
        COALESCE((SELECT json_agg(h ORDER BY h.occurred_at DESC) FROM
          (SELECT occurred_at, received_at, mode FROM trackblock_owner_schedule_events e
           WHERE e.serial = d.serial ORDER BY occurred_at DESC LIMIT 12) h), '[]') AS schedule_events,
        COALESCE((SELECT json_agg(f ORDER BY f.fixed_at) FROM
          (SELECT fixed_at, latitude, longitude, accuracy_m
           FROM trackblock_owner_fixes WHERE serial = d.serial ORDER BY fixed_at DESC LIMIT 150) f), '[]'::json) AS fixes
      FROM trackblock_owner_devices d WHERE owner_uid = $1 ORDER BY claimed_at DESC`, [req.ownerUid]);
    res.json({ devices: result.rows });
  }));

  router.get("/owner/devices/:serial/chases", route(async (req, res) => {
    const result = await db.query(`
      SELECT ${chaseFields} FROM trackblock_owner_devices d
      JOIN trackblock_owner_chases c ON c.serial = d.serial
      WHERE d.serial = $1 AND d.owner_uid = $2 AND c.ended_at IS NOT NULL
      ORDER BY c.started_at DESC`, [req.params.serial, req.ownerUid]);
    res.json({ chases: result.rows });
  }));

  router.get("/owner/devices/:serial/chases/:id", route(async (req, res) => {
    const { serial, id } = req.params;
    const after = req.query.after ?? "0";
    if (!chaseIdPattern.test(id) || typeof after !== "string" || !/^\d{1,19}$/.test(after) || BigInt(after) > 9223372036854775807n) {
      return res.status(400).json({ error: "Invalid chase route request." });
    }
    const result = await db.query(`
      SELECT ${chaseFields}, route.fixes, route.cursor FROM trackblock_owner_devices d
      JOIN trackblock_owner_chases c ON c.serial = d.serial
      CROSS JOIN LATERAL (
        SELECT COALESCE(json_agg(json_build_object('fixed_at', fixed_at, 'latitude', latitude,
          'longitude', longitude, 'accuracy_m', accuracy_m) ORDER BY fixed_at), '[]'::json) AS fixes,
          COALESCE(MAX(chase_sequence), $4::bigint)::text AS cursor
        FROM trackblock_owner_fixes
        WHERE serial = c.serial AND chase_started_at = c.started_at AND chase_sequence > $4::bigint
      ) route
      WHERE d.serial = $1 AND d.owner_uid = $2 AND c.id = $3`, [serial, req.ownerUid, id, after]);
    if (!result.rows[0]) return res.status(404).json({ error: "Chase route unavailable." });
    res.json({ chase: result.rows[0] });
  }));

  router.post("/owner/claim", route(async (req, res) => {
    const { serial, code, name } = req.body || {};
    if (!validSerial(serial) || typeof code !== "string" || !/^[A-Z0-9a-z_-]{16,128}$/.test(code) ||
        typeof name !== "string" || !name.trim() || name.trim().length > 48) {
      return res.status(400).json({ error: "Enter the serial number, private claim code and device name." });
    }
    const result = await db.query(`
      UPDATE trackblock_owner_devices SET owner_uid = $2, claim_hash = NULL, name = $3, claimed_at = NOW()
      WHERE serial = $1 AND claim_hash = $4 AND owner_uid IS NULL RETURNING ${deviceFields}`,
    [serial, req.ownerUid, name.trim(), digest(code)]);
    if (!result.rows[0]) return res.status(409).json({ error: "The claim details do not match an available TrackBlock." });
    res.json({ device: { ...result.rows[0], fixes: [] } });
  }));

  router.put("/owner/devices/:serial/schedule", route(async (req, res) => {
    const schedule = parseSchedule(req.body);
    if (!schedule) return res.status(400).json({ error: "Choose valid heartbeat hours, days and time zone." });
    const result = await db.query(`
      UPDATE trackblock_owner_devices
      SET schedule = $3::jsonb, revision = revision + (schedule IS DISTINCT FROM $3::jsonb)::int
      WHERE serial = $1 AND owner_uid = $2 RETURNING revision`, [req.params.serial, req.ownerUid, JSON.stringify(schedule)]);
    if (!result.rows[0]) return res.status(404).json({ error: "TrackBlock unavailable." });
    res.json(result.rows[0]);
  }));

  router.put("/owner/devices/:serial/protection", route(async (req, res) => {
    const { mode } = req.body || {};
    const manualMode = { armed: "armed", disarmed: "heartbeat", schedule: null }[mode];
    if (!["armed", "disarmed", "schedule"].includes(mode)) return res.status(400).json({ error: "Choose a protection mode." });
    const result = await db.query(`
      UPDATE trackblock_owner_devices
      SET manual_mode = $3, chase = false, chase_origin = NULL, chase_started_at = NULL,
          revision = revision + (manual_mode IS DISTINCT FROM $3 OR chase)::int
      WHERE serial = $1 AND owner_uid = $2 RETURNING revision`, [req.params.serial, req.ownerUid, manualMode]);
    if (!result.rows[0]) return res.status(404).json({ error: "TrackBlock unavailable." });
    res.json(result.rows[0]);
  }));

  router.put("/owner/devices/:serial/chase", route(async (req, res) => {
    const { enabled } = req.body || {};
    if (typeof enabled !== "boolean") return res.status(400).json({ error: "Choose whether chase mode should be enabled." });
    const result = await db.query(`
      UPDATE trackblock_owner_devices
      SET chase = $3::boolean,
          chase_origin = CASE WHEN NOT $3 THEN NULL WHEN NOT chase THEN 'manual' ELSE chase_origin END,
          chase_started_at = CASE WHEN NOT $3 THEN NULL WHEN NOT chase THEN clock_timestamp() ELSE chase_started_at END,
          revision = revision + (chase IS DISTINCT FROM $3::boolean)::int
      WHERE serial = $1 AND owner_uid = $2 RETURNING revision`, [req.params.serial, req.ownerUid, enabled]);
    if (!result.rows[0]) return res.status(404).json({ error: "TrackBlock unavailable." });
    res.json(result.rows[0]);
  }));

  router.use((error, _req, res, _next) => {
    console.error("TrackBlock owner route error", error.code || error.name);
    res.status(503).json({ error: "TrackBlock service is temporarily unavailable." });
  });
  return router;
}
