/*
  STRATA LEWS | ESP32  (firmware 4.1.x: live-priority telemetry + historical backfill)
  Hardware:
    HC-SR04 (kotak debris di hilir): TRIG=19, ECHO=21
    Buzzer: GPIO26 (active HIGH assumed)
    Soil moisture: ADC GPIO34
    Soil indicator LED: GPIO13 (active HIGH assumed)
    MPU6050/MPU6500: SDA=GPIO2, SCL=GPIO4, I2C address=0x68

  Behaviour:
    - MPU dibaca 20 Hz. Selama satu window telemetry (5 dtk) dihitung:
        * rata-rata akselerasi X/Y/Z  -> dipakai backend untuk kemiringan (lebih stabil dari 1 sampel)
        * RMS getaran (std magnitudo) & peak-to-peak magnitudo -> fitur ML getaran
    - Soil moisture, HC-SR04, LED, buzzer diperbarui tiap 500 ms.
    - Kotak debris: jarak <= DEBRIS_DISTANCE_CM selama DEBRIS_CONFIRM_READS pembacaan
      berturut-turut = longsor terkonfirmasi -> buzzer ON + telemetry dikirim SEGERA.
    - Tidak ada sensor hujan.
    - Newest telemetry uses the LIVE lane and is POSTed immediately.
    - Failed/uncertain live sends are persisted in LittleFS.
    - Old queue records use /api/telemetry/backfill and cannot overwrite live state.
    - Historical records are removed only after HTTP 2xx.

  IMPORTANT:
    - Set Wi-Fi credentials, backend IP, route and API key below.
    - Backend IP must be the current PC/Laptop Wi-Fi IPv4 address.
    - The route and JSON field names must match your backend implementation.
    - HC-SR04 ECHO is 5V: use a voltage divider/level shifter before ESP32 GPIO21.
*/

#include <WiFi.h>
#include <HTTPClient.h>
#include <Wire.h>
#include <LittleFS.h>
#include <Preferences.h>
#include <time.h>
#include <math.h>
#include <esp_random.h>

// ----------------------- NETWORK CONFIG -----------------------
static const char* WIFI_SSID = "NAMA_WIFI";
static const char* WIFI_PASSWORD = "PASSWORD_WIFI";

// Example only. Replace with current computer IPv4 on the same Wi-Fi.
static const char* BACKEND_HOST = "IPV4_KOMPUTER_BACKEND";
static const uint16_t BACKEND_PORT = 3001;

// These are retained from the previously supplied firmware.
// Verify they exactly match the routes in your backend.
static const char* TELEMETRY_PATH = "/api/telemetry";
static const char* PREVIEW_PATH = "/api/telemetry/preview";
static const char* BACKFILL_PATH = "/api/telemetry/backfill";
static const char* HEARTBEAT_PATH = "/api/heartbeat";

// If backend does not require a device key, leave empty.
// Otherwise enter the same value configured in backend .env.
static const char* DEVICE_API_KEY = "SAMA_DENGAN_LEWS_API_KEY_DI_ENV";

static const char* DEVICE_ID = "LEWS-001";
static const char* FIRMWARE_VERSION = "4.2.0-sensor-preview";

// -------------------------- PINOUT -----------------------------
static const uint8_t TRIG_PIN = 19;
static const uint8_t ECHO_PIN = 21;
static const uint8_t BUZZER_PIN = 26;
static const uint8_t SOIL_PIN = 34;
static const uint8_t LED_PIN = 13;
static const uint8_t SDA_PIN = 2;
static const uint8_t SCL_PIN = 4;

// ------------------------- INTERVALS ---------------------------
static const uint32_t MPU_INTERVAL_MS = 50;     // 20 Hz untuk fitur getaran
static const uint32_t LOCAL_INTERVAL_MS = 500;   // soil, HC-SR04, LED, buzzer
static const uint32_t TELEMETRY_INTERVAL_MS = 5000;
static const uint32_t PREVIEW_INTERVAL_MS = 500;
static const uint32_t PREVIEW_HTTP_TIMEOUT_MS = 350;
static const uint32_t WIFI_RETRY_MS = 7000;
static const uint32_t QUEUE_FLUSH_INTERVAL_MS = 5000;
static const uint32_t HEARTBEAT_INTERVAL_MS = 15000;
static const uint32_t HTTP_TIMEOUT_MS = 3000;
static const uint32_t BACKFILL_HTTP_TIMEOUT_MS = 1200;
static const uint32_t ECHO_TIMEOUT_US = 25000;

// -------------------------- THRESHOLDS -------------------------
static const int SOIL_THRESHOLD = 2500;        // LED indikator tanah basah (lokal)
static const float DEBRIS_DISTANCE_CM = 5.0f;  // kotak debris dianggap terisi jika jarak <= nilai ini
static const uint8_t DEBRIS_CONFIRM_READS = 3; // 3 x 500 ms berturut-turut = terkonfirmasi
static const float GRAVITY = 9.80665f;

// --------------------------- MPU -------------------------------
static const uint8_t MPU_ADDR = 0x68;
static const uint8_t REG_WHO_AM_I = 0x75;
static const uint8_t REG_PWR_MGMT_1 = 0x6B;
static const uint8_t REG_ACCEL_CONFIG = 0x1C;
static const uint8_t REG_GYRO_CONFIG = 0x1B;
static const uint8_t REG_ACCEL_XOUT_H = 0x3B;

static bool mpuReady = false;
static uint8_t mpuWhoAmI = 0;

// -------------------------- STORAGE -----------------------------
static const char* QUEUE_FILE = "/telemetry.queue";
static const char* TEMP_FILE = "/telemetry.tmp";
static const char* BACKUP_FILE = "/telemetry.bak";
static const size_t MAX_QUEUE_BYTES = 180000;

Preferences prefs;
bool fsReady = false;
uint32_t sequenceNumber = 0;

// ------------------------- RUNTIME ------------------------------
uint32_t lastLocalSample = 0;
uint32_t lastTelemetry = 0;
uint32_t lastWifiAttempt = 0;
uint32_t lastQueueFlush = 0;
uint32_t lastHeartbeat = 0;
bool wifiBeginIssued = false;
bool previousWifiConnected = false;

struct Snapshot {
  int soilRaw;
  bool soilWet;
  float distanceCm;      // -1 means no echo/out of range
  bool debrisConfirmed;  // kotak debris terisi (sudah dikonfirmasi beberapa pembacaan)
  bool mpuValid;
  float ax, ay, az;      // m/s^2 (sampel terakhir)
  float gx, gy, gz;      // degrees/s
  float temperatureC;
  uint32_t sampledAtMs;
  uint32_t localSampledAtMs;
};

// Statistik satu window telemetry (Welford, double agar presisi getaran kecil terjaga).
struct WindowStats {
  uint32_t n;
  double meanX, meanY, meanZ, m2X, m2Y, m2Z;
  double meanMag, m2Mag;
  float minMag, maxMag;
  bool debrisSeen;       // debris terkonfirmasi kapan pun dalam window
  float minDistanceCm;   // jarak terkecil dalam window (-1 = tidak ada echo)
};

struct WindowFeatures {
  bool valid;
  uint32_t samples;
  float axMean, ayMean, azMean;           // m/s^2
  float axRmsG, ayRmsG, azRmsG;           // std per sumbu, g
  float vibrationRmsG, vibrationP2pG;     // dari magnitudo, g
  bool debrisSeen;
  float minDistanceCm;
};

Snapshot latest = {};
WindowStats windowStats = {};
volatile bool debrisRisingEdge = false;
portMUX_TYPE snapshotMux = portMUX_INITIALIZER_UNLOCKED;
TaskHandle_t sensorTaskHandle = nullptr;

// ------------------------- URL HELPERS -------------------------
String endpoint(const char* path) {
  return String("http://") + BACKEND_HOST + ":" +
         String(BACKEND_PORT) + path;
}

// ------------------------- MPU LOW LEVEL ------------------------
bool writeMpuRegister(uint8_t reg, uint8_t value) {
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(reg);
  Wire.write(value);
  return Wire.endTransmission(true) == 0;
}

bool readMpuRegisters(uint8_t startReg, uint8_t* data, size_t length) {
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(startReg);
  if (Wire.endTransmission(false) != 0) return false;

  size_t received = Wire.requestFrom(MPU_ADDR, (uint8_t)length, (uint8_t)true);
  if (received != length) {
    while (Wire.available()) Wire.read();
    return false;
  }

  for (size_t i = 0; i < length; i++) data[i] = Wire.read();
  return true;
}

int16_t toInt16(const uint8_t* p) {
  return (int16_t)(((uint16_t)p[0] << 8) | p[1]);
}

bool initializeMPU() {
  Wire.begin(SDA_PIN, SCL_PIN);
  Wire.setClock(100000);
  delay(30);

  uint8_t who = 0;
  if (!readMpuRegisters(REG_WHO_AM_I, &who, 1)) {
    Serial.println("[MPU] ERROR: I2C device not responding at 0x68");
    return false;
  }

  mpuWhoAmI = who;
  // MPU6050 normally returns 0x68; MPU6500 normally returns 0x70.
  if (who != 0x68 && who != 0x70 && who != 0x71 && who != 0x73) {
    Serial.printf("[MPU] WARNING: unexpected WHO_AM_I=0x%02X; attempting compatible register mode\n", who);
  }

  bool ok = writeMpuRegister(REG_PWR_MGMT_1, 0x00);
  delay(50);
  ok &= writeMpuRegister(REG_ACCEL_CONFIG, 0x00); // +/-2g
  ok &= writeMpuRegister(REG_GYRO_CONFIG, 0x00);  // +/-250 dps

  if (!ok) {
    Serial.println("[MPU] ERROR: failed to configure registers");
    return false;
  }

  Serial.printf("[MPU] READY | address=0x68 | WHO_AM_I=0x%02X | SDA=%u SCL=%u\n",
                mpuWhoAmI, SDA_PIN, SCL_PIN);
  return true;
}

bool readMPU(Snapshot& s) {
  uint8_t data[14];
  if (!readMpuRegisters(REG_ACCEL_XOUT_H, data, sizeof(data))) return false;

  int16_t rawAx = toInt16(&data[0]);
  int16_t rawAy = toInt16(&data[2]);
  int16_t rawAz = toInt16(&data[4]);
  int16_t rawTemp = toInt16(&data[6]);
  int16_t rawGx = toInt16(&data[8]);
  int16_t rawGy = toInt16(&data[10]);
  int16_t rawGz = toInt16(&data[12]);

  // +/-2g: 16384 LSB/g; +/-250 dps: 131 LSB/(degree/s)
  s.ax = (rawAx / 16384.0f) * 9.80665f;
  s.ay = (rawAy / 16384.0f) * 9.80665f;
  s.az = (rawAz / 16384.0f) * 9.80665f;
  s.gx = rawGx / 131.0f;
  s.gy = rawGy / 131.0f;
  s.gz = rawGz / 131.0f;

  // Temperature formula differs by chip family.
  if (mpuWhoAmI == 0x70 || mpuWhoAmI == 0x71 || mpuWhoAmI == 0x73) {
    s.temperatureC = rawTemp / 333.87f + 21.0f; // MPU6500 family
  } else {
    s.temperatureC = rawTemp / 340.0f + 36.53f;  // MPU6050
  }

  return true;
}

// ------------------------- SENSOR READS -------------------------
float readDistanceCm() {
  digitalWrite(TRIG_PIN, LOW);
  delayMicroseconds(2);
  digitalWrite(TRIG_PIN, HIGH);
  delayMicroseconds(10);
  digitalWrite(TRIG_PIN, LOW);

  unsigned long duration = pulseIn(ECHO_PIN, HIGH, ECHO_TIMEOUT_US);
  if (duration == 0) return -1.0f;
  return (duration * 0.0343f) / 2.0f;
}

void resetWindow(WindowStats& w) {
  w = {};
  w.minMag = 1e9f;
  w.maxMag = -1e9f;
  w.minDistanceCm = -1.0f;
}

void addMpuSample(WindowStats& w, float ax, float ay, float az) {
  w.n++;
  const double mag = sqrt((double)ax * ax + (double)ay * ay + (double)az * az);
  double d;
  d = ax - w.meanX; w.meanX += d / w.n; w.m2X += d * (ax - w.meanX);
  d = ay - w.meanY; w.meanY += d / w.n; w.m2Y += d * (ay - w.meanY);
  d = az - w.meanZ; w.meanZ += d / w.n; w.m2Z += d * (az - w.meanZ);
  d = mag - w.meanMag; w.meanMag += d / w.n; w.m2Mag += d * (mag - w.meanMag);
  if (mag < w.minMag) w.minMag = mag;
  if (mag > w.maxMag) w.maxMag = mag;
}

// Ambil fitur window lalu mulai window baru (atomik terhadap sensor task).
WindowFeatures takeWindow() {
  WindowStats w;
  portENTER_CRITICAL(&snapshotMux);
  w = windowStats;
  resetWindow(windowStats);
  portEXIT_CRITICAL(&snapshotMux);

  WindowFeatures f = {};
  f.samples = w.n;
  f.debrisSeen = w.debrisSeen;
  f.minDistanceCm = w.minDistanceCm;
  if (w.n >= 5) {
    f.valid = true;
    f.axMean = w.meanX; f.ayMean = w.meanY; f.azMean = w.meanZ;
    f.axRmsG = sqrt(w.m2X / w.n) / GRAVITY;
    f.ayRmsG = sqrt(w.m2Y / w.n) / GRAVITY;
    f.azRmsG = sqrt(w.m2Z / w.n) / GRAVITY;
    f.vibrationRmsG = sqrt(w.m2Mag / w.n) / GRAVITY;
    f.vibrationP2pG = (w.maxMag - w.minMag) / GRAVITY;
  }
  return f;
}

uint8_t debrisCount = 0;
bool debrisLatched = false;

void updateLocalSensors(Snapshot& s) {
  s.soilRaw = analogRead(SOIL_PIN);
  s.soilWet = (s.soilRaw < SOIL_THRESHOLD);
  s.distanceCm = readDistanceCm();

  // Konfirmasi debris: beberapa pembacaan berturut-turut agar pantulan sesaat diabaikan.
  bool near = (s.distanceCm > 0.0f && s.distanceCm <= DEBRIS_DISTANCE_CM);
  debrisCount = near ? (debrisCount < 255 ? debrisCount + 1 : 255) : 0;
  bool confirmed = debrisCount >= DEBRIS_CONFIRM_READS;
  if (confirmed && !debrisLatched) debrisRisingEdge = true;
  debrisLatched = confirmed;
  s.debrisConfirmed = confirmed;

  // Aktuator lokal: tetap bekerja tanpa Wi-Fi/API.
  digitalWrite(LED_PIN, s.soilWet ? HIGH : LOW);
  digitalWrite(BUZZER_PIN, confirmed ? HIGH : LOW);
}

Snapshot getSnapshot() {
  Snapshot copy;
  portENTER_CRITICAL(&snapshotMux);
  copy = latest;
  portEXIT_CRITICAL(&snapshotMux);
  return copy;
}

// Task terpisah: MPU 20 Hz + sensor lokal 2 Hz, tidak terganggu request HTTP di loop().
void sensorTask(void* parameter) {
  TickType_t lastWake = xTaskGetTickCount();
  uint32_t tick = 0;
  Snapshot s = {};
  s.distanceCm = -1.0f;
  for (;;) {
    bool mpuOk = mpuReady && readMPU(s);
    s.mpuValid = mpuOk;

    bool localDue = (tick % (LOCAL_INTERVAL_MS / MPU_INTERVAL_MS)) == 0;
    if (localDue) {
      updateLocalSensors(s);
      s.localSampledAtMs = millis();
    }
    s.sampledAtMs = millis();

    portENTER_CRITICAL(&snapshotMux);
    if (mpuOk) addMpuSample(windowStats, s.ax, s.ay, s.az);
    if (localDue) {
      if (s.debrisConfirmed) windowStats.debrisSeen = true;
      if (s.distanceCm > 0.0f && (windowStats.minDistanceCm < 0.0f || s.distanceCm < windowStats.minDistanceCm)) {
        windowStats.minDistanceCm = s.distanceCm;
      }
    }
    latest = s;
    portEXIT_CRITICAL(&snapshotMux);

    tick++;
    vTaskDelayUntil(&lastWake, pdMS_TO_TICKS(MPU_INTERVAL_MS));
  }
}

// -------------------------- TIME --------------------------------
void initializeClock() {
  configTime(0, 0, "pool.ntp.org", "time.nist.gov");
}

String utcTimestamp() {
  struct tm t;
  if (!getLocalTime(&t, 50)) return "";
  char buf[25];
  strftime(buf, sizeof(buf), "%Y-%m-%dT%H:%M:%SZ", &t);
  return String(buf);
}

// -------------------------- QUEUE -------------------------------
size_t queueBytes() {
  if (!fsReady || !LittleFS.exists(QUEUE_FILE)) return 0;
  File f = LittleFS.open(QUEUE_FILE, FILE_READ);
  if (!f) return 0;
  size_t n = f.size();
  f.close();
  return n;
}

uint32_t queuedRecords() {
  if (!fsReady || !LittleFS.exists(QUEUE_FILE)) return 0;
  File f = LittleFS.open(QUEUE_FILE, FILE_READ);
  if (!f) return 0;
  uint32_t n = 0;
  while (f.available()) {
    String line = f.readStringUntil('\n');
    if (line.length()) n++;
  }
  f.close();
  return n;
}

bool appendQueue(const String& payload) {
  if (!fsReady) {
    Serial.println("[QUEUE] ERROR: LittleFS unavailable; sample cannot be buffered");
    return false;
  }
  if (queueBytes() + payload.length() + 1 > MAX_QUEUE_BYTES) {
    Serial.println("[QUEUE] ERROR: queue full; newest sample dropped");
    return false;
  }

  File f = LittleFS.open(QUEUE_FILE, FILE_APPEND);
  if (!f) {
    Serial.println("[QUEUE] ERROR: cannot open queue");
    return false;
  }
  size_t written = f.println(payload);
  f.flush();
  f.close();

  if (!written) {
    Serial.println("[QUEUE] ERROR: write failed");
    return false;
  }

  Serial.printf("[QUEUE] STORED | records=%lu | bytes=%u\n",
                (unsigned long)queuedRecords(), (unsigned)queueBytes());
  return true;
}

String peekFirstQueuedRecord() {
  if (!fsReady || !LittleFS.exists(QUEUE_FILE)) return "";
  File f = LittleFS.open(QUEUE_FILE, FILE_READ);
  if (!f) return "";
  String line = f.readStringUntil('\n');
  f.close();
  line.trim();
  return line;
}

// Rewrite queue without its first record only after HTTP 2xx.
// If rewrite fails, old data is retained rather than silently discarded.
bool removeFirstQueuedRecord() {
  if (!fsReady || !LittleFS.exists(QUEUE_FILE)) return false;

  File in = LittleFS.open(QUEUE_FILE, FILE_READ);
  if (!in) return false;

  bool skipped = false;
  File out = LittleFS.open(TEMP_FILE, FILE_WRITE);
  if (!out) {
    in.close();
    return false;
  }

  while (in.available()) {
    String line = in.readStringUntil('\n');
    if (!skipped) {
      skipped = true;
      continue;
    }
    if (line.length()) out.println(line);
  }

  in.close();
  out.flush();
  out.close();

  // Two-step replacement: retain a backup until the new queue is in place.
  LittleFS.remove(BACKUP_FILE);
  if (!LittleFS.rename(QUEUE_FILE, BACKUP_FILE)) {
    Serial.println("[QUEUE] ERROR: cannot protect original queue before replacement");
    return false;
  }
  if (!LittleFS.rename(TEMP_FILE, QUEUE_FILE)) {
    Serial.println("[QUEUE] ERROR: replacement failed; restoring original queue");
    LittleFS.rename(BACKUP_FILE, QUEUE_FILE);
    return false;
  }
  LittleFS.remove(BACKUP_FILE);
  return true;
}

// -------------------------- HTTP --------------------------------
bool postJson(const String& url, const String& payload,
              int& httpCode, String& response,
              uint32_t timeoutMs = HTTP_TIMEOUT_MS) {
  if (WiFi.status() != WL_CONNECTED) {
    httpCode = -1;
    response = "WiFi disconnected";
    return false;
  }

  HTTPClient http;
  http.setTimeout(timeoutMs);
  if (timeoutMs == PREVIEW_HTTP_TIMEOUT_MS) http.setConnectTimeout(timeoutMs);
  http.setReuse(false);

  if (!http.begin(url)) {
    httpCode = -2;
    response = "HTTP begin failed";
    return false;
  }

  http.addHeader("Content-Type", "application/json");
  http.addHeader("Accept", "application/json");
  if (strlen(DEVICE_API_KEY) > 0) {
    http.addHeader("X-Device-Key", DEVICE_API_KEY);
  }

  httpCode = http.POST((uint8_t*)payload.c_str(), payload.length());
  response = (httpCode > 0) ? http.getString() : http.errorToString(httpCode);
  http.end();

  return httpCode >= 200 && httpCode < 300;
}

void flushOneRecord() {
  if (!fsReady || WiFi.status() != WL_CONNECTED) return;
  if (queuedRecords() == 0) return;

  String payload = peekFirstQueuedRecord();
  if (!payload.length()) return;

  int code = 0;
  String response;
  bool accepted = postJson(endpoint(BACKFILL_PATH), payload, code, response, BACKFILL_HTTP_TIMEOUT_MS);

  Serial.printf("[API] POST backfill | HTTP=%d | body=%s\n",
                code, response.c_str());

  if (accepted) {
    if (removeFirstQueuedRecord()) {
      Serial.printf("[DELIVERY] BACKEND_ACCEPTED | pending=%lu\n",
                    (unsigned long)queuedRecords());
    } else {
      Serial.println("[DELIVERY] API accepted but queue cleanup failed; retry may duplicate event");
    }
  } else {
    Serial.println("[DELIVERY] NOT_CONFIRMED | record retained in LittleFS");
  }
}

void sendHeartbeat() {
  if (WiFi.status() != WL_CONNECTED) return;

  String body = "{\"device_id\":\"" + String(DEVICE_ID) +
                "\",\"firmware_version\":\"" + String(FIRMWARE_VERSION) +
                "\",\"buffered_records\":" + String(queuedRecords()) + "}";

  int code = 0;
  String response;
  bool ok = postJson(endpoint(HEARTBEAT_PATH), body, code, response);
  Serial.printf("[HEARTBEAT] %s | HTTP=%d | body=%s\n",
                ok ? "SUCCESS" : "FAILED", code, response.c_str());
}

// The preview is best-effort. Only the assessed telemetry uses LittleFS.
void previewTask(void* parameter) {
  uint32_t previewSequence = 0;
  const String idPrefix = String(DEVICE_ID) + "-preview-" + String(esp_random(), HEX) + "-";
  const String url = endpoint(PREVIEW_PATH);
  TickType_t lastWake = xTaskGetTickCount();
  for (;;) {
    if (WiFi.status() == WL_CONNECTED) {
      const Snapshot s = getSnapshot();
      if (s.localSampledAtMs != 0) {
        String body;
        body.reserve(320);
        body = "{\"device_id\":\"" + String(DEVICE_ID) + "\",\"event_id\":\""
          + idPrefix + String(++previewSequence) + "\",\"soil_moisture_raw\":" + String(s.soilRaw);
        if (s.distanceCm >= 0) body += ",\"distance_cm\":" + String(s.distanceCm, 2);
        body += ",\"debris_detected\":";
        body += s.debrisConfirmed ? "true" : "false";
        if (s.mpuValid) {
          body += ",\"accel_x_mps2\":" + String(s.ax, 5);
          body += ",\"accel_y_mps2\":" + String(s.ay, 5);
          body += ",\"accel_z_mps2\":" + String(s.az, 5);
        }
        body += ",\"sample_age_ms\":" + String(millis() - s.localSampledAtMs) + "}";
        int code;
        String response;
        postJson(url, body, code, response, PREVIEW_HTTP_TIMEOUT_MS);
      }
    }
    // Skip a missed slot after a slow request to avoid a burst of old previews.
    if (xTaskGetTickCount() - lastWake >= pdMS_TO_TICKS(PREVIEW_INTERVAL_MS)) lastWake = xTaskGetTickCount();
    vTaskDelayUntil(&lastWake, pdMS_TO_TICKS(PREVIEW_INTERVAL_MS));
  }
}

// ------------------------ TELEMETRY -----------------------------
String makeEventId(uint32_t seq) {
  return String(DEVICE_ID) + "-" + String(seq);
}

String buildPayload(const Snapshot& s, const WindowFeatures& w, uint32_t seq, const char* trigger) {
  String p;
  p.reserve(900);

  p = "{";
  p += "\"event_id\":\"" + makeEventId(seq) + "\",";
  p += "\"sequence\":" + String(seq) + ",";
  p += "\"device_id\":\"" + String(DEVICE_ID) + "\",";
  String ts = utcTimestamp();
  if (ts.length()) p += "\"timestamp\":\"" + ts + "\",";
  p += "\"message_type\":\"telemetry\",";
  p += "\"trigger\":\"" + String(trigger) + "\",";
  p += "\"firmware_version\":\"" + String(FIRMWARE_VERSION) + "\",";
  p += "\"soil_moisture_raw\":" + String(s.soilRaw) + ",";
  p += "\"soil_wet\":";
  p += s.soilWet ? "true" : "false";
  p += ",";
  // Kotak debris (HC-SR04)
  if (s.distanceCm >= 0) p += "\"distance_cm\":" + String(s.distanceCm, 2) + ",";
  else p += "\"distance_cm\":null,";
  if (w.minDistanceCm >= 0) p += "\"distance_min_cm\":" + String(w.minDistanceCm, 2) + ",";
  bool debris = w.debrisSeen || s.debrisConfirmed;
  p += "\"debris_detected\":";
  p += debris ? "true" : "false";
  p += ",\"buzzer_active\":";
  p += s.debrisConfirmed ? "true" : "false";
  // MPU: rata-rata window untuk kemiringan, statistik window untuk getaran
  p += ",\"mpu_valid\":";
  p += w.valid ? "true" : "false";
  if (w.valid) {
    p += ",\"accel_x_mps2\":" + String(w.axMean, 5);
    p += ",\"accel_y_mps2\":" + String(w.ayMean, 5);
    p += ",\"accel_z_mps2\":" + String(w.azMean, 5);
    p += ",\"accel_x_rms_g\":" + String(w.axRmsG, 5);
    p += ",\"accel_y_rms_g\":" + String(w.ayRmsG, 5);
    p += ",\"accel_z_rms_g\":" + String(w.azRmsG, 5);
    p += ",\"vibration_rms_g\":" + String(w.vibrationRmsG, 5);
    p += ",\"vibration_p2p_g\":" + String(w.vibrationP2pG, 5);
    p += ",\"window_samples\":" + String(w.samples);
  }
  if (s.mpuValid) {
    p += ",\"gyro_x_dps\":" + String(s.gx, 4);
    p += ",\"gyro_y_dps\":" + String(s.gy, 4);
    p += ",\"gyro_z_dps\":" + String(s.gz, 4);
    p += ",\"sensor_temp_c\":" + String(s.temperatureC, 2);
  }

  p += ",\"wifi_rssi_dbm\":";
  p += (WiFi.status() == WL_CONNECTED) ? String(WiFi.RSSI()) : String("null");
  p += ",\"buffered_records\":" + String(queuedRecords());
  p += "}";
  return p;
}

// ------------------------- SERIAL LOG ---------------------------
void printReport(const Snapshot& s, const WindowFeatures& w, uint32_t seq) {
  Serial.println();
  Serial.println("==================================================");
  Serial.println("             STRATA LEWS TELEMETRY");
  Serial.println("==================================================");
  Serial.printf("[DEVICE] %s | FW %s | SEQ %lu | UPTIME %lu s\n",
                DEVICE_ID, FIRMWARE_VERSION,
                (unsigned long)seq, (unsigned long)(millis() / 1000UL));

  Serial.println("\n[SENSOR 1] HC-SR04 KOTAK DEBRIS");
  if (s.distanceCm >= 0) {
    Serial.printf("  Distance : %.2f cm (min window %.2f cm)\n", s.distanceCm, w.minDistanceCm);
  } else {
    Serial.println("  Distance : NO ECHO / OUT OF RANGE");
  }
  Serial.printf("  Debris   : %s\n", (w.debrisSeen || s.debrisConfirmed) ? "TERDETEKSI (LONGSOR)" : "kosong");
  Serial.printf("  Buzzer   : %s (threshold <= %.1f cm x%u)\n",
                s.debrisConfirmed ? "ON" : "OFF", DEBRIS_DISTANCE_CM, DEBRIS_CONFIRM_READS);

  Serial.println("\n[SENSOR 2] SOIL MOISTURE");
  Serial.printf("  ADC      : %d / 4095\n", s.soilRaw);
  Serial.printf("  Status   : %s\n", s.soilWet ? "LEMBAP" : "KERING");
  Serial.printf("  LED      : %s (threshold %d)\n",
                s.soilWet ? "ON" : "OFF", SOIL_THRESHOLD);

  Serial.println("\n[SENSOR 3] MPU");
  Serial.printf("  Chip ID  : WHO_AM_I 0x%02X (%s)\n", mpuWhoAmI,
                (mpuWhoAmI == 0x70 || mpuWhoAmI == 0x71 || mpuWhoAmI == 0x73)
                ? "MPU6500 family" : "MPU6050-compatible");
  if (w.valid) {
    Serial.printf("  Accel avg: X=%+.3f Y=%+.3f Z=%+.3f m/s2 (%lu sampel)\n", w.axMean, w.ayMean, w.azMean, (unsigned long)w.samples);
    Serial.printf("  Getaran  : RMS=%.4f g | P2P=%.4f g\n", w.vibrationRmsG, w.vibrationP2pG);
    Serial.printf("  Gyro     : X=%+.3f Y=%+.3f Z=%+.3f deg/s\n", s.gx, s.gy, s.gz);
    Serial.printf("  Temp     : %.2f C\n", s.temperatureC);
  } else {
    Serial.println("  Status   : READ FAILED");
  }

  Serial.println("\n[NETWORK]");
  if (WiFi.status() == WL_CONNECTED) {
    Serial.printf("  Wi-Fi    : CONNECTED | IP=%s | RSSI=%d dBm\n",
                  WiFi.localIP().toString().c_str(), WiFi.RSSI());
  } else {
    Serial.println("  Wi-Fi    : DISCONNECTED");
  }
  Serial.printf("  Queue    : %lu records | %u bytes\n",
                (unsigned long)queuedRecords(), (unsigned)queueBytes());
  Serial.println("==================================================");
}

// ------------------------- WIFI ---------------------------------
void maintainWiFi() {
  if (WiFi.status() == WL_CONNECTED) return;
  uint32_t now = millis();
  if (!wifiBeginIssued || now - lastWifiAttempt >= WIFI_RETRY_MS) {
    lastWifiAttempt = now;
    wifiBeginIssued = true;
    Serial.printf("[WIFI] begin connection to SSID '%s'\n", WIFI_SSID);
    // Do not disconnect/restart association every retry interval.
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  }
}

void reportWiFiTransition() {
  bool connected = WiFi.status() == WL_CONNECTED;
  if (connected && !previousWifiConnected) {
    Serial.printf("[WIFI] CONNECTED | IP=%s | RSSI=%d dBm\n",
                  WiFi.localIP().toString().c_str(), WiFi.RSSI());
  } else if (!connected && previousWifiConnected) {
    Serial.println("[WIFI] CONNECTION LOST");
  }
  previousWifiConnected = connected;
}

// --------------------------- SETUP ------------------------------
void setup() {
  Serial.begin(115200);
  delay(400);
  Serial.println("\n[BOOT] STRATA LEWS initializing");

  pinMode(TRIG_PIN, OUTPUT);
  pinMode(ECHO_PIN, INPUT);
  pinMode(BUZZER_PIN, OUTPUT);
  pinMode(LED_PIN, OUTPUT);
  pinMode(SOIL_PIN, INPUT);
  digitalWrite(TRIG_PIN, LOW);
  digitalWrite(BUZZER_PIN, LOW);
  digitalWrite(LED_PIN, LOW);

  analogReadResolution(12);
  analogSetPinAttenuation(SOIL_PIN, ADC_11db);

  prefs.begin("strata", false);
  sequenceNumber = prefs.getUInt("sequence", 0);

  // Mount without auto-format to protect previously buffered records.
  fsReady = LittleFS.begin(false);
  if (fsReady) {
    // Recover an interrupted queue replacement without formatting LittleFS.
    if (!LittleFS.exists(QUEUE_FILE) && LittleFS.exists(BACKUP_FILE)) {
      if (LittleFS.rename(BACKUP_FILE, QUEUE_FILE)) Serial.println("[FS] recovered queue from backup");
    } else if (LittleFS.exists(QUEUE_FILE) && LittleFS.exists(BACKUP_FILE)) {
      LittleFS.remove(BACKUP_FILE);
    }
    if (LittleFS.exists(TEMP_FILE)) LittleFS.remove(TEMP_FILE);
    Serial.printf("[FS] mounted | queue=%lu records | %u bytes\n",
                  (unsigned long)queuedRecords(), (unsigned)queueBytes());
  } else {
    Serial.println("[FS] ERROR: mount failed; filesystem NOT formatted");
    Serial.println("[FS] Offline buffering unavailable until filesystem issue is resolved");
  }

  Serial.printf("[I2C] initializing SDA=%u SCL=%u address=0x68\n", SDA_PIN, SCL_PIN);
  mpuReady = initializeMPU();

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.persistent(false);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  wifiBeginIssued = true;
  lastWifiAttempt = millis();

  initializeClock();

  resetWindow(windowStats);
  // Sensor task (prioritas lebih tinggi dari loop) menjaga ritme MPU 20 Hz.
  BaseType_t created = xTaskCreatePinnedToCore(
    sensorTask, "LEWS_SensorTask", 4096, nullptr, 2, &sensorTaskHandle, 1
  );
  if (created != pdPASS) {
    Serial.println("[FATAL] unable to create sensor task");
    while (true) delay(1000);
  }

  if (xTaskCreate(previewTask, "LEWS_Preview", 5120, nullptr, 1, nullptr) != pdPASS) {
    Serial.println("[BOOT] preview task unavailable");
  }
  Serial.printf("[BOOT] DEVICE=%s | FW=%s\n", DEVICE_ID, FIRMWARE_VERSION);
  Serial.printf("[BOOT] mpu=%lu ms | local=%lu ms | telemetry=%lu ms\n",
                (unsigned long)MPU_INTERVAL_MS, (unsigned long)LOCAL_INTERVAL_MS,
                (unsigned long)TELEMETRY_INTERVAL_MS);
  Serial.printf("[BOOT] telemetry endpoint=%s\n", endpoint(TELEMETRY_PATH).c_str());
  Serial.println("[BOOT] ready");
}

// --------------------------- LOOP -------------------------------
void loop() {
  maintainWiFi();
  reportWiFiTransition();

  uint32_t now = millis();

  // Snapshot tiap 5 dtk, atau SEGERA saat kotak debris baru saja terisi.
  bool debrisNow = debrisRisingEdge;
  bool liveSampleCreated = false;
  if (debrisNow || now - lastTelemetry >= TELEMETRY_INTERVAL_MS) {
    liveSampleCreated = true;
    debrisRisingEdge = false;
    lastTelemetry = now;

    Snapshot s = getSnapshot();
    WindowFeatures w = takeWindow();
    uint32_t nextSeq = sequenceNumber + 1;

    printReport(s, w, nextSeq);
    String payload = buildPayload(s, w, nextSeq, debrisNow ? "debris" : "interval");

    Serial.println("[TELEMETRY] JSON created:");
    Serial.println(payload);

    // Reserve sequence before network I/O. This prevents sequence reuse after
    // a power loss when the server accepted a request but its response was lost.
    sequenceNumber = nextSeq;
    prefs.putUInt("sequence", sequenceNumber);

    // LIVE LANE: send the newest sample immediately, even when historical
    // records are waiting in LittleFS. Only failed/uncertain sends are queued.
    int liveCode = 0;
    String liveResponse;
    bool liveAccepted = postJson(endpoint(TELEMETRY_PATH), payload, liveCode, liveResponse);
    Serial.printf("[API] POST live telemetry | HTTP=%d | body=%s\n",
                  liveCode, liveResponse.c_str());

    if (liveAccepted) {
      Serial.printf("[TELEMETRY] LIVE_ACCEPTED | event_id=%s | historical_pending=%lu\n",
                    makeEventId(sequenceNumber).c_str(), (unsigned long)queuedRecords());
    } else if (appendQueue(payload)) {
      Serial.printf("[TELEMETRY] BUFFERED_AFTER_LIVE_FAILURE | event_id=%s\n",
                    makeEventId(sequenceNumber).c_str());
    } else {
      Serial.println("[TELEMETRY] CRITICAL | live delivery failed and LittleFS queue write failed");
    }
  }

  // Historical backfill is deliberately lower priority than the live lane.
  // The dedicated endpoint stores old samples without changing live device state.
  if (!liveSampleCreated && now - lastQueueFlush >= QUEUE_FLUSH_INTERVAL_MS) {
    lastQueueFlush = now;
    flushOneRecord();
  }

  if (now - lastHeartbeat >= HEARTBEAT_INTERVAL_MS) {
    lastHeartbeat = now;
    sendHeartbeat();
  }

  delay(5);
}
