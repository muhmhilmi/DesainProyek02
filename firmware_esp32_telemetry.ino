#include <WiFi.h>
#include <HTTPClient.h>
#include <Wire.h>
#include <LittleFS.h>
#include <time.h>
#include <Preferences.h>

// ============================================================
// Actual telemetry only. No dummy/random values.
// Features: calibration boundary, NTP time, sequence ID,
// local store-and-forward queue, retry/backoff, heartbeat.
// ============================================================

const char* WIFI_SSID = "";
const char* WIFI_PASSWORD = "GANTI_DENGAN_PASSWORD";
// Demo on the same Wi-Fi: replace 192.168.1.100 with the computer's LAN IPv4.
// Internet deployment: use your PUBLIC BACKEND HTTPS URL, never the MongoDB URI.
const char* API_URL = "http://192.168.1.100:3001/api/telemetry";
const char* HEARTBEAT_URL = "http://192.168.1.100:3001/api/heartbeat";
const char* API_KEY = "REPLACE_WITH_LEWS_API_KEY"; // must match LEWS_API_KEY in backend .env
const char* DEVICE_ID = "LEWS-001";
const char* FIRMWARE_VERSION = "3.2.1-mongodb-sse-1s";

const int SDA_PIN = 21;
const int SCL_PIN = 22;
const int SOIL_PIN = 34;
const int RAIN_PIN = 35;          // raw rain sensor; conversion to mm/h requires calibration
const int BATTERY_ADC_PIN = -1;  // set actual ADC pin only after voltage-divider is verified
const float BATTERY_DIVIDER_RATIO = 1.0f;

// 1-second sample cadence for the live simulation; increase to reduce traffic/power use.
const unsigned long SAMPLE_INTERVAL_MS = 1000;
const unsigned long WIFI_RETRY_MS = 5000;
const unsigned long HEARTBEAT_INTERVAL_MS = 15000;
const unsigned long QUEUE_FLUSH_INTERVAL_MS = 3000;
const unsigned long API_TIMEOUT_MS = 5000;

const uint8_t MPU6050_ADDR = 0x68;
const float ACCEL_SCALE = 16384.0f;
const float GYRO_SCALE = 131.0f;
const float GRAVITY = 9.80665f;
const char* QUEUE_FILE = "/telemetry.queue";
const size_t MAX_QUEUE_BYTES = 180000;

// Soil calibration MUST be measured on the actual sensor/test medium.
const bool SOIL_CALIBRATION_ENABLED = false;
const int SOIL_DRY_RAW = 3000;
const int SOIL_WET_RAW = 1200;

unsigned long lastSample = 0;
unsigned long lastWifiAttempt = 0;
unsigned long lastHeartbeat = 0;
unsigned long lastQueueFlush = 0;
uint32_t sequenceNumber = 0;
Preferences prefs;

void writeReg(uint8_t reg, uint8_t value) {
  Wire.beginTransmission(MPU6050_ADDR);
  Wire.write(reg);
  Wire.write(value);
  Wire.endTransmission(true);
}

bool readMpu(int16_t& ax, int16_t& ay, int16_t& az, int16_t& gx, int16_t& gy, int16_t& gz, int16_t& temp) {
  Wire.beginTransmission(MPU6050_ADDR);
  Wire.write(0x3B);
  if (Wire.endTransmission(false) != 0) return false;
  if (Wire.requestFrom(MPU6050_ADDR, (uint8_t)14, (uint8_t)true) != 14) return false;
  ax = (Wire.read() << 8) | Wire.read();
  ay = (Wire.read() << 8) | Wire.read();
  az = (Wire.read() << 8) | Wire.read();
  temp = (Wire.read() << 8) | Wire.read();
  gx = (Wire.read() << 8) | Wire.read();
  gy = (Wire.read() << 8) | Wire.read();
  gz = (Wire.read() << 8) | Wire.read();
  return true;
}

float soilPct(int raw) {
  if (!SOIL_CALIBRATION_ENABLED || SOIL_DRY_RAW == SOIL_WET_RAW) return NAN;
  float p = ((float)SOIL_DRY_RAW - raw) / ((float)SOIL_DRY_RAW - SOIL_WET_RAW) * 100.0f;
  return constrain(p, 0, 100);
}

String isoNow() {
  struct tm t;
  if (!getLocalTime(&t, 100)) return "";
  char b[32];
  strftime(b, sizeof(b), "%Y-%m-%dT%H:%M:%SZ", &t);
  return String(b);
}

void connectWifi() {
  if (WiFi.status() == WL_CONNECTED) return;
  if (millis() - lastWifiAttempt < WIFI_RETRY_MS) return;
  lastWifiAttempt = millis();
  WiFi.disconnect();
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.println("[NET] reconnect...");
}

float batteryVoltage() {
  if (BATTERY_ADC_PIN < 0) return NAN;
  int raw = analogRead(BATTERY_ADC_PIN);
  return (raw / 4095.0f) * 3.3f * BATTERY_DIVIDER_RATIO;
}

float batteryPct(float v) {
  if (isnan(v)) return NAN;
  return constrain((v - 3.0f) / (4.2f - 3.0f) * 100.0f, 0, 100);
}

String makeEventId(uint32_t seq) {
  return String(DEVICE_ID) + "-" + String(seq);
}

size_t queueBytes() {
  if (!LittleFS.exists(QUEUE_FILE)) return 0;
  File f = LittleFS.open(QUEUE_FILE, FILE_READ);
  if (!f) return 0;
  size_t n = f.size();
  f.close();
  return n;
}

int queuedRecords() {
  if (!LittleFS.exists(QUEUE_FILE)) return 0;
  File f = LittleFS.open(QUEUE_FILE, FILE_READ);
  if (!f) return 0;
  int count = 0;
  while (f.available()) {
    if (f.readStringUntil('\n').length() > 0) count++;
  }
  f.close();
  return count;
}

bool queuePayload(const String& payload) {
  if (queueBytes() + payload.length() + 1 > MAX_QUEUE_BYTES) {
    Serial.println("[QUEUE] full; newest telemetry dropped to protect filesystem");
    return false;
  }
  File f = LittleFS.open(QUEUE_FILE, FILE_APPEND);
  if (!f) return false;
  f.println(payload);
  f.close();
  return true;
}

void clearQueue() {
  if (LittleFS.exists(QUEUE_FILE)) LittleFS.remove(QUEUE_FILE);
}

bool postJson(const char* url, const String& payload, int& code, String& response) {
  if (WiFi.status() != WL_CONNECTED) return false;
  HTTPClient http;
  http.begin(url);
  http.setTimeout(API_TIMEOUT_MS);
  http.addHeader("Content-Type", "application/json");
  if (strlen(API_KEY) > 0) http.addHeader("X-Device-Key", API_KEY);
  code = http.POST(payload);
  response = http.getString();
  http.end();
  return code >= 200 && code < 300;
}

bool flushQueue() {
  if (WiFi.status() != WL_CONNECTED || !LittleFS.exists(QUEUE_FILE)) return true;
  File in = LittleFS.open(QUEUE_FILE, FILE_READ);
  if (!in) return false;
  String remaining = "";
  bool allSent = true;
  while (in.available()) {
    String line = in.readStringUntil('\n');
    line.trim();
    if (!line.length()) continue;
    int code = 0; String response;
    if (!postJson(API_URL, line, code, response)) {
      allSent = false;
      remaining += line + "\n";
      while (in.available()) remaining += in.readStringUntil('\n') + "\n";
      break;
    }
    Serial.printf("[QUEUE] replay accepted: HTTP %d\n", code);
    delay(20);
  }
  in.close();
  if (allSent) clearQueue();
  else {
    File out = LittleFS.open(QUEUE_FILE, FILE_WRITE);
    if (out) { out.print(remaining); out.close(); }
  }
  return allSent;
}

String buildTelemetryPayload(float ax, float ay, float az, float gx, float gy, float gz,
                             int soilRaw, float soilPercent, int rainRaw, float rainRate,
                             float battV, float battP, float tempC, uint32_t seq) {
  String p = "{";
  p += "\"event_id\":\"" + makeEventId(seq) + "\",";
  p += "\"sequence\":" + String(seq) + ",";
  p += "\"device_id\":\"" + String(DEVICE_ID) + "\",";
  String ts = isoNow();
  if (ts.length()) p += "\"timestamp\":\"" + ts + "\",";
  p += "\"message_type\":\"telemetry\",";
  p += "\"firmware_version\":\"" + String(FIRMWARE_VERSION) + "\",";
  p += "\"accel_x_mps2\":" + String(ax, 5) + ",";
  p += "\"accel_y_mps2\":" + String(ay, 5) + ",";
  p += "\"accel_z_mps2\":" + String(az, 5) + ",";
  p += "\"gyro_x_dps\":" + String(gx, 4) + ",";
  p += "\"gyro_y_dps\":" + String(gy, 4) + ",";
  p += "\"gyro_z_dps\":" + String(gz, 4) + ",";
  p += "\"soil_moisture_raw\":" + String(soilRaw) + ",";
  if (!isnan(soilPercent)) p += "\"soil_moisture_pct\":" + String(soilPercent, 2) + ",";
  if (rainRaw >= 0) p += "\"rain_raw\":" + String(rainRaw) + ",";
  if (!isnan(rainRate)) p += "\"rain_rate_mm_h\":" + String(rainRate, 2) + ",";
  if (!isnan(battV)) p += "\"battery_voltage\":" + String(battV, 3) + ",";
  if (!isnan(battP)) p += "\"battery_pct\":" + String(battP, 1) + ",";
  p += "\"wifi_rssi_dbm\":" + String(WiFi.RSSI()) + ",";
  p += "\"sensor_temp_c\":" + String(tempC, 2) + ",";
  p += "\"buffered_records\":" + String(queuedRecords());
  p += "}";
  return p;
}

void sendHeartbeat() {
  if (WiFi.status() != WL_CONNECTED) return;
  String p = "{";
  p += "\"device_id\":\"" + String(DEVICE_ID) + "\",";
  p += "\"firmware_version\":\"" + String(FIRMWARE_VERSION) + "\",";
  p += "\"buffered_records\":" + String(queuedRecords());
  p += "}";
  int code = 0; String response;
  if (postJson(HEARTBEAT_URL, p, code, response)) Serial.printf("[HEARTBEAT] HTTP %d\n", code);
}

void setup() {
  Serial.begin(115200);
  delay(400);
  prefs.begin("strata", false);
  sequenceNumber = prefs.getUInt("sequence", 0);
  Wire.begin(SDA_PIN, SCL_PIN);
  writeReg(0x6B, 0); // wake MPU6050
  writeReg(0x1C, 0); // ±2g
  writeReg(0x1B, 0); // ±250 dps
  analogReadResolution(12);
  pinMode(SOIL_PIN, INPUT);
  if (RAIN_PIN >= 0) pinMode(RAIN_PIN, INPUT);
  if (BATTERY_ADC_PIN >= 0) pinMode(BATTERY_ADC_PIN, INPUT);

  if (!LittleFS.begin(true)) Serial.println("[FS] mount failed");
  else Serial.printf("[FS] queue records=%d bytes=%u\n", queuedRecords(), (unsigned)queueBytes());

  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  configTime(0, 0, "pool.ntp.org", "time.nist.gov");
  Serial.printf("[BOOT] STRATA %s / %s\n", DEVICE_ID, FIRMWARE_VERSION);
}

void loop() {
  connectWifi();

  if (WiFi.status() == WL_CONNECTED && millis() - lastQueueFlush >= QUEUE_FLUSH_INTERVAL_MS) {
    lastQueueFlush = millis();
    flushQueue();
  }

  if (WiFi.status() == WL_CONNECTED && millis() - lastHeartbeat >= HEARTBEAT_INTERVAL_MS) {
    lastHeartbeat = millis();
    sendHeartbeat();
  }

  if (millis() - lastSample < SAMPLE_INTERVAL_MS) return;
  lastSample = millis();

  int16_t rax, ray, raz, rgx, rgy, rgz, rt;
  if (!readMpu(rax, ray, raz, rgx, rgy, rgz, rt)) {
    Serial.println("[SENSOR] MPU6050 read failed");
    return;
  }

  float ax = rax / ACCEL_SCALE * GRAVITY;
  float ay = ray / ACCEL_SCALE * GRAVITY;
  float az = raz / ACCEL_SCALE * GRAVITY;
  float gx = rgx / GYRO_SCALE;
  float gy = rgy / GYRO_SCALE;
  float gz = rgz / GYRO_SCALE;
  float tempC = rt / 340.0f + 36.53f;
  int soil = analogRead(SOIL_PIN);
  float soilP = soilPct(soil);

  int rainRaw = -1;
  float rain = NAN;
  if (RAIN_PIN >= 0) {
    rainRaw = analogRead(RAIN_PIN);
    Serial.printf("[RAIN] raw=%d (mm/h calibration required)\n", rainRaw);
  }
  float bv = batteryVoltage();
  float bp = batteryPct(bv);

  sequenceNumber++;
  prefs.putUInt("sequence", sequenceNumber);
  String payload = buildTelemetryPayload(ax, ay, az, gx, gy, gz, soil, soilP, rainRaw, rain, bv, bp, tempC, sequenceNumber);

  int code = 0; String response;
  if (WiFi.status() == WL_CONNECTED && postJson(API_URL, payload, code, response)) {
    Serial.printf("[API] accepted HTTP %d seq=%lu\n", code, (unsigned long)sequenceNumber);
  } else {
    if (queuePayload(payload)) Serial.printf("[QUEUE] stored seq=%lu records=%d\n", (unsigned long)sequenceNumber, queuedRecords());
    else Serial.printf("[QUEUE] store failed seq=%lu\n", (unsigned long)sequenceNumber);
  }
}
