# TrackBlock owner pilot

The owner dashboard uses Firebase from the existing OATHZ project and reads device data from `/v1/owner`. The owner routes verify Firebase ID tokens. The telemetry route uses a separate token per device.

## Provision the bench unit

On the Railway service, with its existing `DATABASE_URL`, run the provisioner once:

```sh
node owner/provision.js TB-BENCH-F9FEFF2C01FC "TrackBlock 01"
```

The command creates the owner tables if needed and prints the private claim code and telemetry token once. Enter the claim code in the dashboard. Set the telemetry token and Wi-Fi details in a local copy of `firmware/TrackBlock_Owner_WiFi/TrackBlock_Owner_WiFi.ino`. Compile for ESP32C6 Dev Module with USB CDC On Boot enabled. Power the modem through the normal battery input.

The Wi-Fi sketch sends check-ins and GPS fixes over HTTPS, reusing the proven SIM7600 wake sequence. The API returns the saved schedule, requested mode and revision. Production device firmware should report `applied_revision` and `mode` only after applying the configuration. The bench sketch exercises telemetry and leaves those values unset.

## Routes

| Route | Credential | Purpose |
| --- | --- | --- |
| `GET /v1/owner/devices` | Firebase ID token | Claimed devices and recent fixes |
| `POST /v1/owner/claim` | Firebase ID token | Claim a provisioned serial with its single-use code |
| `PUT /v1/owner/devices/:serial/schedule` | Firebase ID token | Save weekly heartbeat hours |
| `PUT /v1/owner/devices/:serial/chase` | Firebase ID token | Request or end chase mode |
| `POST /v1/telemetry` | Device token | Record check-in and optional GPS fix or applied settings |
