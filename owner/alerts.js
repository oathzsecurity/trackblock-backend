const defaultDashboard = "https://trackblock-owner-dashboard.vastkookaburra4.chatgpt.site/";

export async function deliverOwnerAlerts(db, twilioClient, { to, from, voiceUrl, dashboardUrl = defaultDashboard }) {
  // Expire stale work and cancel the second call if the owner ended the chase.
  await db.query(`
    UPDATE trackblock_owner_alerts a SET status = 'cancelled'
    WHERE a.status = 'pending' AND a.available_at <= NOW() AND (
      a.chase_started_at < NOW() - INTERVAL '10 minutes' OR
      (a.channel = 'repeat_call' AND NOT EXISTS (
        SELECT 1 FROM trackblock_owner_devices d
        WHERE d.serial = a.serial AND d.chase AND d.chase_started_at = a.chase_started_at
      ))
    )`);

  // A send interrupted after contacting Twilio has an unknown outcome.
  // Leave it in the audit log instead of sending another chargeable alert.
  await db.query(`
    UPDATE trackblock_owner_alerts
    SET status = 'unknown', provider_error = 'interrupted'
    WHERE status = 'sending' AND attempted_at < NOW() - INTERVAL '5 minutes'`);

  const { rows } = await db.query(`
    WITH due AS (
      SELECT a.serial, a.chase_revision, a.channel FROM trackblock_owner_alerts a
      WHERE a.status = 'pending' AND a.available_at <= NOW() AND (
        a.channel <> 'repeat_call' OR EXISTS (
          SELECT 1 FROM trackblock_owner_devices d
          WHERE d.serial = a.serial AND d.chase AND d.chase_started_at = a.chase_started_at
        )
      )
      ORDER BY a.available_at
      LIMIT 6
      FOR UPDATE SKIP LOCKED
    )
    UPDATE trackblock_owner_alerts a
    SET status = 'sending', attempted_at = NOW()
    FROM due
    WHERE a.serial = due.serial AND a.chase_revision = due.chase_revision AND a.channel = due.channel
    RETURNING a.serial, a.chase_revision, a.channel`);

  await Promise.all(rows.map(async alert => {
    let sid = null;
    let problem = null;
    let status = "accepted";
    try {
      const result = alert.channel === "sms"
        ? await twilioClient.messages.create({ to, from, body: "TrackBlock detected movement and entered Chase Mode. View its location: " + dashboardUrl })
        : await twilioClient.calls.create({ to, from, url: voiceUrl });
      sid = result.sid;
    } catch (error) {
      // A timeout or server failure may occur after the provider has accepted the request.
      status = Number.isInteger(error.status) && error.status >= 400 && error.status < 500 ? "failed" : "unknown";
      problem = String(error.code || error.status || "transport").slice(0, 60);
      console.error("TrackBlock owner alert", status, alert.channel, problem);
    }
    await db.query(`
      UPDATE trackblock_owner_alerts SET status = $4, provider_sid = $5, provider_error = $6
      WHERE serial = $1 AND chase_revision = $2 AND channel = $3 AND status = 'sending'`,
      [alert.serial, alert.chase_revision, alert.channel, status, sid, problem]);
  }));
}

export function startOwnerAlerts(db, twilioClient, config) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try { await deliverOwnerAlerts(db, twilioClient, config); }
    catch (error) { console.error("TrackBlock alert queue error", error.code || error.name); }
    finally { running = false; }
  };
  setInterval(run, 2000).unref();
}
