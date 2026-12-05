#include <Arduino.h>
#include <WiFi.h>
#include <HardwareSerial.h>
#include <esp_http_client.h>
#include <esp_crt_bundle.h>
#include <time.h>
#include <cJSON.h>
#include <math.h>

#if !defined(CONFIG_IDF_TARGET_ESP32C6)
#error "Select ESP32C6 Dev Module before compiling this TrackBlock sketch."
#endif
#if !defined(ARDUINO_USB_CDC_ON_BOOT) || !ARDUINO_USB_CDC_ON_BOOT
#error "Enable USB CDC On Boot. The SIM7600 uses UART0, so the Serial Monitor needs USB CDC."
#endif

// Fill in the Wi-Fi details and device token locally before uploading.
static const char WIFI_NAME[] = "";
static const char WIFI_PASSWORD[] = "";

static const char BACKEND_URL[] = "https://api.oathzsecurity.com/v1/telemetry";
static constexpr int MODEM_PWR_CTRL = 6;
static constexpr int MODEM_PWRKEY = 4;
static constexpr int MODEM_FLIGHT = 2;
static constexpr int MODEM_RX = 17;
static constexpr int MODEM_TX = 16;
static constexpr uint32_t MODEM_WAKE_PULSE_MS = 500;
static constexpr uint32_t MODEM_UART_STARTUP_MS = 25000;
static constexpr uint32_t WIFI_WAIT_MS = 20000;
static constexpr uint32_t REPORT_MS = 30000;
static constexpr uint32_t CHASE_REPORT_MS = 3000;
static constexpr uint32_t SETTINGS_POLL_MS = 2500;
static constexpr uint32_t GPS_SAMPLE_MS = 1500;
static constexpr double MOVEMENT_THRESHOLD_M = 12.0;
static const char DEVICE_TOKEN[] = "";
static constexpr time_t MIN_VALID_TIME = 1735689600; // 1 January 2025 UTC.

static char boardId[24];
HardwareSerial &modem = Serial0;

struct ModemReply {
  bool ok = false;
  String value;
};

ModemReply sendModemCommand(const char *command, const char *prefix,
                            uint32_t timeoutMs) {
  // Discard at most one receive buffer of unsolicited messages before a command.
  for (int i = 0; i < 512 && modem.available(); ++i) modem.read();
  modem.print(command);
  modem.print('\r');

  ModemReply reply;
  String line;
  line.reserve(160);
  const uint32_t start = millis();
  while (millis() - start < timeoutMs) {
    if (!modem.available()) {
      delay(5);
      continue;
    }
    const char ch = static_cast<char>(modem.read());
    if (ch != '\n') {
      if (line.length() < 220) line += ch;
      continue;
    }
    line.trim();
    if (line == "OK") {
      reply.ok = true;
      return reply;
    }
    if (line == "ERROR" || line.startsWith("+CME ERROR:")) return reply;
    if (prefix && line.startsWith(prefix)) reply.value = line;
    line = "";
  }
  return reply;
}

bool waitForModem(uint32_t timeoutMs) {
  const uint32_t start = millis();
  while (millis() - start < timeoutMs) {
    if (sendModemCommand("AT", nullptr, 450).ok) return true;
    delay(150);
  }
  return false;
}

bool checkModem() {
  Serial.println("MODEM: checking SIM7600 over UART0");
  pinMode(MODEM_FLIGHT, OUTPUT);
  digitalWrite(MODEM_FLIGHT, LOW);
  // Q1 inverts GPIO4 before the SIM7600's active-low PWRKEY pin.
  pinMode(MODEM_PWRKEY, OUTPUT);
  digitalWrite(MODEM_PWRKEY, LOW);
  pinMode(MODEM_PWR_CTRL, OUTPUT);
  digitalWrite(MODEM_PWR_CTRL, HIGH);
  modem.begin(115200, SERIAL_8N1, MODEM_RX, MODEM_TX);
  delay(250);

  // A reset of the ESP can leave the modem running. Probe before pulsing PWRKEY.
  if (!waitForModem(2500)) {
    Serial.println("MODEM: applying a 500 ms wake pulse; waiting up to 25 seconds for UART");
    digitalWrite(MODEM_PWRKEY, HIGH);
    delay(MODEM_WAKE_PULSE_MS);
    digitalWrite(MODEM_PWRKEY, LOW);
    if (!waitForModem(MODEM_UART_STARTUP_MS)) {
      Serial.println("MODEM NO_REPLY: confirm the normal 18 V battery input is connected. USB alone powers the ESP32.");
      return false;
    }
  }
  Serial.println("MODEM PASS: AT reply received");
  return true;
}

bool validDegreesMinutes(double raw, double maxDegrees) {
  if (!isfinite(raw) || raw < 0.0) return false;
  const double degrees = floor(raw / 100.0);
  const double minutes = raw - degrees * 100.0;
  return minutes < 60.0 && degrees + minutes / 60.0 <= maxDegrees;
}

const char *checkWifi() {
  if (WIFI_NAME[0] == '\0') {
    Serial.println("WIFI SKIP: fill in WIFI_NAME and WIFI_PASSWORD at the top of the sketch.");
    return "SKIP";
  }
  Serial.println("WIFI: connecting to the configured 2.4 GHz network");
  WiFi.persistent(false);
  WiFi.mode(WIFI_STA);
  if (WiFi.status() != WL_CONNECTED) {
    WiFi.begin(WIFI_NAME, WIFI_PASSWORD);
    const uint32_t start = millis();
    while (WiFi.status() != WL_CONNECTED && millis() - start < WIFI_WAIT_MS) delay(200);
  }
  if (WiFi.status() != WL_CONNECTED || WiFi.localIP() == IPAddress(0, 0, 0, 0)) {
    Serial.printf("WIFI NO_IP: Wi-Fi status %d\n", static_cast<int>(WiFi.status()));
    return "NO_IP";
  }
  Serial.printf("WIFI PASS: address assigned, signal %ld dBm\n", static_cast<long>(WiFi.RSSI()));
  return "PASS";
}

struct GnssFix {
  double latitude = 0;
  double longitude = 0;
  char timestamp[25] = {};
};

bool readGnss(GnssFix &fix);

bool readGnss(GnssFix &fix) {
  const ModemReply reply = sendModemCommand("AT+CGPSINFO", "+CGPSINFO:", 1100);
  if (!reply.ok) return false;
  double rawLat = 0, rawLon = 0;
  char ns = 0, ew = 0, date[7] = {}, utc[7] = {};
  if (sscanf(reply.value.c_str(), "+CGPSINFO: %lf, %c, %lf, %c, %6[0-9], %6[0-9]",
             &rawLat, &ns, &rawLon, &ew, date, utc) != 6 ||
      strlen(date) != 6 || strlen(utc) != 6 ||
      (ns != 'N' && ns != 'S') || (ew != 'E' && ew != 'W') ||
      !validDegreesMinutes(rawLat, 90) || !validDegreesMinutes(rawLon, 180)) return false;
  double latDegrees = floor(rawLat / 100);
  double lonDegrees = floor(rawLon / 100);
  fix.latitude = (ns == 'S' ? -1 : 1) * (latDegrees + (rawLat - 100 * latDegrees) / 60);
  fix.longitude = (ew == 'W' ? -1 : 1) * (lonDegrees + (rawLon - 100 * lonDegrees) / 60);
  snprintf(fix.timestamp, sizeof(fix.timestamp), "20%.2s-%.2s-%.2sT%.2s:%.2s:%.2sZ",
           date + 4, date + 2, date, utc, utc + 2, utc + 4);
  return true;
}

bool enableGnss() {
  const ModemReply state = sendModemCommand("AT+CGPS?", "+CGPS:", 1000);
  const int colon = state.value.indexOf(':');
  if (state.ok && colon >= 0 && state.value.substring(colon + 1).toInt() == 1) return true;
  return sendModemCommand("AT+CGPS=1,1", nullptr, 3000).ok;
}

enum class Protection { Unknown, Disarmed, Armed, Chase };

struct Response {
  char body[768] = {};
  size_t size = 0;
};

// Keep prototypes below the types they use when Arduino preprocesses this sketch.
const char *protectionName(Protection mode);
double distanceMetres(const GnssFix &start, const GnssFix &end);
bool isFresh(const GnssFix &fix);
void applyMode(Protection mode, int nextRevision);
bool acceptSettings(const Response &response);
bool request(const char *url, const char *payload, Response &response);

Protection protection = Protection::Unknown;
int revision = -1;
bool modemReady = false;
bool wifiConfigured = false;
bool pendingConfirmation = false;
bool haveAnchor = false;
bool haveFix = false;
unsigned outsideFixes = 0;
GnssFix newestFix, anchorFix;
uint32_t lastPoll = 0, lastSample = 0, lastReport = 0, lastAttempt = 0, lastModemRetry = 0;

const char *protectionName(Protection mode) {
  switch (mode) {
    case Protection::Disarmed: return "heartbeat";
    case Protection::Armed: return "armed";
    case Protection::Chase: return "chase";
    default: return "";
  }
}

double distanceMetres(const GnssFix &start, const GnssFix &end) {
  constexpr double radians = 0.017453292519943295;
  const double dLat = (end.latitude - start.latitude) * radians;
  const double dLon = (end.longitude - start.longitude) * radians;
  const double latSin = sin(dLat / 2);
  const double lonSin = sin(dLon / 2);
  const double a = latSin * latSin + cos(start.latitude * radians) * cos(end.latitude * radians) * lonSin * lonSin;
  return 12742000.0 * asin(sqrt(fmin(1.0, a)));
}

bool isFresh(const GnssFix &fix) {
  struct tm utc = {};
  if (!strptime(fix.timestamp, "%Y-%m-%dT%H:%M:%SZ", &utc)) return false;
  const time_t capturedAt = mktime(&utc); // configTime uses UTC.
  return capturedAt > 0 && fabs(difftime(time(nullptr), capturedAt)) <= 10;
}

void applyMode(Protection mode, int nextRevision) {
  if (mode == protection && nextRevision == revision) return;
  protection = mode;
  revision = nextRevision;
  haveAnchor = false;
  outsideFixes = 0;
  pendingConfirmation = true;
  Serial.printf("PROTECTION requested: %s (revision %d)\n", protectionName(mode), revision);
  if (mode == Protection::Armed) Serial.println("PROTECTION: waiting for a fresh GPS position to arm");
}

bool acceptSettings(const Response &response) {
  cJSON *root = cJSON_Parse(response.body);
  if (!root) return false;
  const cJSON *mode = cJSON_GetObjectItemCaseSensitive(root, "desired_mode");
  const cJSON *rev = cJSON_GetObjectItemCaseSensitive(root, "revision");
  Protection next = Protection::Unknown;
  if (cJSON_IsString(mode)) {
    if (!strcmp(mode->valuestring, "heartbeat")) next = Protection::Disarmed;
    else if (!strcmp(mode->valuestring, "armed")) next = Protection::Armed;
    else if (!strcmp(mode->valuestring, "chase")) next = Protection::Chase;
  }
  const bool valid = next != Protection::Unknown && cJSON_IsNumber(rev) &&
                     rev->valuedouble >= 0 && rev->valuedouble == rev->valueint;
  if (valid) applyMode(next, rev->valueint);
  cJSON_Delete(root);
  return valid;
}

esp_err_t readResponse(esp_http_client_event_t *event) {
  if (event->event_id != HTTP_EVENT_ON_DATA || !event->data || event->data_len <= 0) return ESP_OK;
  auto &reply = *static_cast<Response *>(event->user_data);
  const size_t count = static_cast<size_t>(event->data_len);
  if (count > sizeof(reply.body) - 1 - reply.size) return ESP_ERR_NO_MEM;
  memcpy(reply.body + reply.size, event->data, count);
  reply.size += count;
  reply.body[reply.size] = '\0';
  return ESP_OK;
}

bool request(const char *url, const char *payload, Response &response) {
  esp_http_client_config_t config = {};
  config.url = url;
  config.method = payload ? HTTP_METHOD_POST : HTTP_METHOD_GET;
  config.timeout_ms = 4500;
  config.disable_auto_redirect = true;
  config.crt_bundle_attach = esp_crt_bundle_attach;
  config.event_handler = readResponse;
  config.user_data = &response;
  esp_http_client_handle_t client = esp_http_client_init(&config);
  if (!client) return false;
  char bearer[72];
  snprintf(bearer, sizeof(bearer), "Bearer %s", DEVICE_TOKEN);
  esp_http_client_set_header(client, "Authorization", bearer);
  if (payload) {
    esp_http_client_set_header(client, "Content-Type", "application/json");
    esp_http_client_set_post_field(client, payload, strlen(payload));
  }
  const esp_err_t error = esp_http_client_perform(client);
  const int status = esp_http_client_get_status_code(client);
  esp_http_client_cleanup(client);
  if (error == ESP_OK && status == 200) return true;
  if (error != ESP_OK) Serial.printf("RAILWAY: %s\n", esp_err_to_name(error));
  else Serial.printf("RAILWAY HTTP %d\n", status);
  return false;
}

void updateFix() {
  GnssFix fix;
  if (!modemReady || !readGnss(fix) || !isFresh(fix)) return;
  const bool newTimestamp = !haveFix || strcmp(newestFix.timestamp, fix.timestamp) < 0;
  if (!newTimestamp) return;
  newestFix = fix;
  haveFix = true;
  if (protection != Protection::Armed) return;

  if (!haveAnchor) {
    anchorFix = fix;
    haveAnchor = true;
    pendingConfirmation = true;
    Serial.println("PROTECTION ARMED: fresh GPS anchor acquired");
    return;
  }
  const double distance = distanceMetres(anchorFix, fix);
  if (distance < MOVEMENT_THRESHOLD_M) outsideFixes = 0;
  else if (outsideFixes < 2) {
    ++outsideFixes;
    if (outsideFixes == 2) Serial.printf("MOVEMENT CONFIRMED: %.1f m from the armed location\n", distance);
  }
}

void reportLocation() {
  const bool hasFreshFix = haveFix && isFresh(newestFix);
  const bool ready = protection != Protection::Unknown && (protection != Protection::Armed || haveAnchor);
  // Acknowledging Armed first enables the server to reject any stale movement request.
  const bool movement = ready && !pendingConfirmation && protection == Protection::Armed &&
                        outsideFixes >= 2 && hasFreshFix;
  char fixJson[155] = "null";
  if (hasFreshFix) {
    snprintf(fixJson, sizeof(fixJson), "{\"latitude\":%.7f,\"longitude\":%.7f,\"fixed_at\":\"%s\"}",
             newestFix.latitude, newestFix.longitude, newestFix.timestamp);
  }
  char modeJson[95] = {};
  if (ready) {
    snprintf(modeJson, sizeof(modeJson), ",\"applied_revision\":%d,\"mode\":\"%s\",\"movement_confirmed\":%s",
             revision, protectionName(protection), movement ? "true" : "false");
  }
  char payload[300];
  snprintf(payload, sizeof(payload), "{\"serial\":\"%s\",\"fix\":%s%s}", boardId, fixJson, modeJson);
  Response response;
  if (!request(BACKEND_URL, payload, response)) return;
  if (ready) pendingConfirmation = false;
  if (!acceptSettings(response)) {
    Serial.println("RAILWAY: check-in accepted. Settings response unavailable.");
    return;
  }
  lastReport = millis();
  Serial.println(hasFreshFix ? "TELEMETRY PASS: GPS fix stored" : "TELEMETRY PASS: check-in stored; waiting for GPS");
}

void setup() {
  Serial.begin(115200);
  const uint32_t start = millis();
  while (!Serial && millis() - start < 10000) delay(25);
  const uint64_t mac = ESP.getEfuseMac();
  snprintf(boardId, sizeof(boardId), "TB-BENCH-%04lX%08lX",
           static_cast<unsigned long>((mac >> 32) & 0xFFFF),
           static_cast<unsigned long>(mac & 0xFFFFFFFF));
  Serial.printf("\nTRACKBLOCK WIFI DEMO %s\n", boardId);
  if (strlen(DEVICE_TOKEN) != 64) {
    Serial.println("DEVICE: enter your provisioned device token.");
    return;
  }
  if (WIFI_NAME[0] == '\0') {
    Serial.println("WIFI: enter your 2.4 GHz network details.");
    return;
  }
  wifiConfigured = true;
  modemReady = checkModem() && enableGnss();
  lastModemRetry = millis();
  checkWifi();
  WiFi.setAutoReconnect(true);
  configTime(0, 0, "time.google.com", "pool.ntp.org");
  Serial.println("Send r in Serial Monitor to report again.");
}

void loop() {
  if (!wifiConfigured || WiFi.status() != WL_CONNECTED || time(nullptr) < MIN_VALID_TIME) {
    delay(250);
    return;
  }

  const int command = Serial.available() ? Serial.read() : -1;
  const bool reportNow = command == 'r' || command == 'R';
  const uint32_t now = millis();
  if (!modemReady && now - lastModemRetry >= 30000) {
    lastModemRetry = now;
    modemReady = checkModem() && enableGnss();
  }

  if (lastPoll == 0 || now - lastPoll >= SETTINGS_POLL_MS) {
    lastPoll = now;
    char url[150];
    snprintf(url, sizeof(url), "%s/%s/settings", BACKEND_URL, boardId);
    Response response;
    if (request(url, nullptr, response)) acceptSettings(response);
  }

  if (millis() - lastSample >= GPS_SAMPLE_MS) {
    lastSample = millis();
    updateFix();
  }

  const bool canConfirm = pendingConfirmation && (protection != Protection::Armed || haveAnchor);
  const bool movement = outsideFixes >= 2 && haveFix && isFresh(newestFix);
  const uint32_t reportInterval = protection == Protection::Chase ? CHASE_REPORT_MS : REPORT_MS;
  if (millis() - lastAttempt >= 1200 &&
      (reportNow || canConfirm || movement || lastReport == 0 || millis() - lastReport >= reportInterval)) {
    lastAttempt = millis();
    reportLocation();
  }
  delay(50);
}
