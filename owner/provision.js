import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { digest, initialSchedule, validSerial } from "./settings.js";

const [serial, ...args] = process.argv.slice(2);
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl || (serial !== "--migrate" && !validSerial(serial))) {
  console.error("Set DATABASE_URL and pass a TrackBlock serial or --migrate.");
  process.exitCode = 1;
} else {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    ...(process.env.PGSSLMODE === "disable" ? { ssl: false } : {}),
  });
  try {
    await pool.query(await readFile(new URL("./schema.sql", import.meta.url), "utf8"));
    if (serial === "--migrate") console.log("TrackBlock owner schema ready.");
    else {
      const code = randomBytes(16).toString("base64url");
      const token = randomBytes(32).toString("hex");
      await pool.query(`
        INSERT INTO trackblock_owner_devices (serial, claim_hash, telemetry_hash, name, schedule)
        VALUES ($1, $2, $3, $4, $5)`, [serial, digest(code), digest(token), args.join(" ") || "TrackBlock", initialSchedule]);
      console.log(JSON.stringify({ serial, claim_code: code, telemetry_token: token }));
    }
  } catch (error) {
    console.error("TrackBlock provisioning failed.", error.code || error.name);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
