import express from "express";
import { getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { digest, parseSchedule, targetMode, validSerial } from "./settings.js";

const deviceFields = "serial, name, schedule, chase, revision, applied_revision, reported_mode, last_seen";
const modes = new Set(["armed", "heartbeat", "chase"]);

async function verifyOwner(token) {
  const app = getApps()[0] ?? initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID || "oathz-cloud" });
  return (await getAuth(app).verifyIdToken(token)).uid;
}

function bearer(req) {
  return req.get("authorization")?.match(/^Bearer ([!-~]{1,8192})$/)?.[1];
}

function route(action) {
  return (req, res, next) => Promise.resolve(action(req, res, next)).catch(next);
}

export function ownerRoutes(db, authenticate = verifyOwner) {
  const router = express.Router();
  router.use((_, res, next) => { res.set("Cache-Control", "no-store"); next(); });

  router.post("/telemetry", route(async (req, res) => {
    const token = bearer(req);
    const { serial, fix = null, applied_revision = null, mode = null } = req.body || {};
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return res.status(401).json({ error: "Device credentials required." });
    if (!validSerial(serial) || (mode !== null && !modes.has(mode)) ||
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
    const result = await db.query(`
      WITH authorized AS (
        UPDATE trackblock_owner_devices
        SET last_seen = NOW(),
            applied_revision = CASE WHEN revision = $3 AND $4::text IS NOT NULL THEN $3 ELSE applied_revision END,
            reported_mode = CASE WHEN revision = $3 AND $4::text IS NOT NULL THEN $4 ELSE reported_mode END
        WHERE serial = $1 AND telemetry_hash = $2
        RETURNING serial, revision, schedule, chase
      ), write_fix AS (
        INSERT INTO trackblock_owner_fixes (serial, fixed_at, latitude, longitude, accuracy_m)
        SELECT serial, $5::timestamptz, $6::double precision, $7::double precision, $8::double precision FROM authorized
        WHERE $5::timestamptz IS NOT NULL
        ON CONFLICT (serial, fixed_at) DO NOTHING
      )
      SELECT revision, schedule, chase FROM authorized`,
    [serial, digest(token), applied_revision, mode, fix?.fixed_at ?? null, fix?.latitude ?? null, fix?.longitude ?? null, fix?.accuracy_m ?? null]);
    const device = result.rows[0];
    if (!device) return res.status(401).json({ error: "Invalid device credentials." });
    res.json({ ...device, desired_mode: targetMode(device.schedule, device.chase) });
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
        COALESCE((SELECT json_agg(f ORDER BY f.fixed_at) FROM
          (SELECT fixed_at, latitude, longitude, accuracy_m
           FROM trackblock_owner_fixes WHERE serial = d.serial ORDER BY fixed_at DESC LIMIT 150) f), '[]'::json) AS fixes
      FROM trackblock_owner_devices d WHERE owner_uid = $1 ORDER BY claimed_at DESC`, [req.ownerUid]);
    res.json({ devices: result.rows });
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

  router.put("/owner/devices/:serial/chase", route(async (req, res) => {
    const { enabled } = req.body || {};
    if (typeof enabled !== "boolean") return res.status(400).json({ error: "Choose whether chase mode should be enabled." });
    const result = await db.query(`
      UPDATE trackblock_owner_devices
      SET chase = $3::boolean, revision = revision + (chase IS DISTINCT FROM $3::boolean)::int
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
