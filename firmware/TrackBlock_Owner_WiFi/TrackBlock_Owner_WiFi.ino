#include <Arduino.h>
#include <WiFi.h>
#include <HardwareSerial.h>
#include <esp_http_client.h>
#include <esp_crt_bundle.h>
#include <time.h>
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

bool modemReady = false;
uint32_t lastReport = 0;

void reportLocation() {
  if (strlen(DEVICE_TOKEN) != 64) {
    Serial.println("DEVICE: add the provisioned telemetry token to DEVICE_TOKEN.");
    return;
  }
  if (WiFi.status() != WL_CONNECTED) {
    if (strcmp(checkWifi(), "PASS") != 0) return;
    configTime(0, 0, "time.google.com", "pool.ntp.org");
  }
  if (time(nullptr) < MIN_VALID_TIME) {
    Serial.println("WIFI: waiting for network time before HTTPS.");
    return;
  }
  if (!modemReady) modemReady = checkModem() && enableGnss();

  GnssFix fix;
  const bool hasFix = modemReady && readGnss(fix);
  char payload[224];
  if (hasFix) {
    snprintf(payload, sizeof(payload),
             "{\"serial\":\"%s\",\"fix\":{\"latitude\":%.7f,\"longitude\":%.7f,\"fixed_at\":\"%s\"}}",
             boardId, fix.latitude, fix.longitude, fix.timestamp);
  } else {
    snprintf(payload, sizeof(payload), "{\"serial\":\"%s\",\"fix\":null}", boardId);
  }

  // This bench sketch publishes location. It only reports check-in and GPS status.
  esp_http_client_config_t config = {};
  config.url = BACKEND_URL;
  config.method = HTTP_METHOD_POST;
  config.timeout_ms = 8000;
  config.disable_auto_redirect = true;
  config.crt_bundle_attach = esp_crt_bundle_attach;
  esp_http_client_handle_t client = esp_http_client_init(&config);
  if (!client) return;
  char bearer[72];
  snprintf(bearer, sizeof(bearer), "Bearer %s", DEVICE_TOKEN);
  esp_http_client_set_header(client, "Authorization", bearer);
  esp_http_client_set_header(client, "Content-Type", "application/json");
  esp_http_client_set_post_field(client, payload, strlen(payload));
  const esp_err_t error = esp_http_client_perform(client);
  const int status = esp_http_client_get_status_code(client);
  esp_http_client_cleanup(client);
  if (error != ESP_OK) {
    Serial.printf("TELEMETRY: %s\n", esp_err_to_name(error));
  } else if (status == 200) {
    Serial.println(hasFix ? "TELEMETRY PASS: GPS fix stored" : "TELEMETRY PASS: check-in stored; waiting for GNSS fix");
  } else {
    Serial.printf("TELEMETRY HTTP %d\n", status);
  }
}

void setup() {
  Serial.begin(115200);
  const uint32_t start = millis();
  while (!Serial && millis() - start < 10000) delay(25);
  const uint64_t mac = ESP.getEfuseMac();
  snprintf(boardId, sizeof(boardId), "TB-BENCH-%04lX%08lX",
           static_cast<unsigned long>((mac >> 32) & 0xFFFF),
           static_cast<unsigned long>(mac & 0xFFFFFFFF));
  Serial.printf("\nTRACKBLOCK OWNER WIFI %s\n", boardId);
  modemReady = checkModem() && enableGnss();
  reportLocation();
  lastReport = millis();
  Serial.println("Send r in Serial Monitor to report again.");
}

void loop() {
  const int command = Serial.available() ? Serial.read() : -1;
  if (command == 'r' || command == 'R' || millis() - lastReport >= REPORT_MS) {
    reportLocation();
    lastReport = millis();
  }
  delay(25);
}
