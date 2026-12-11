#include <ArduinoJson.h>
#include <Wire.h>
#if !defined(ARDUINO_AVR_MEGA2560)
#error "Select Arduino Mega or Mega 2560."
#endif
#if ARDUINOJSON_VERSION_MAJOR != 6
#error "Install ArduinoJson 6.21.5."
#endif
#include "board_config.h"
#include "material_sensors.h"
#include "powder_motion.h"

constexpr size_t SLOT_COUNT = 6;
constexpr size_t POWDER_COUNT = 4;
constexpr double MIN_TARGET_G = 0.2;
constexpr uint8_t MAX_SLOT_RETRIES = 1;  // 무배출·시간 초과 후 재료별 추가 시도 횟수
using Board::elapsed;
auto &deviceSerial = Serial;
// USB Serial, Flask v1 command frame.
constexpr size_t FRAME_LIMIT = 384;
constexpr unsigned long FRAME_GAP_MS = 150;
static_assert(sizeof(Board::SLOTS) / sizeof(Board::SLOTS[0]) == SLOT_COUNT, "slot count");
static_assert(sizeof(Board::POWDERS) / sizeof(Board::POWDERS[0]) == POWDER_COUNT, "powder count");
static_assert(sizeof(Board::LIQUIDS) / sizeof(Board::LIQUIDS[0]) == SLOT_COUNT - POWDER_COUNT,
              "liquid count");

enum class Phase : uint8_t {
  Idle, Taring, Dispensing, Settling, Stopping, Completed, Stopped, Error
};

struct Item {
  uint8_t slot;
  double targetG;
  double actualG;
  bool measured;
  bool done;
  const __FlashStringHelper *error;
};

struct Job {
  char id[33] = "";
  Phase phase = Phase::Idle;
  const __FlashStringHelper *error = nullptr;
  Item items[SLOT_COUNT] = {};
  uint8_t count = 0;
  uint8_t index = 0;
  double tare = 0;
  long tareRaw = 0;
  long baselineRaw = 0;
  double liveWeight = 0;
  double flowReference = 0;
  uint8_t retries = 0;
  bool retryableError = false;
  unsigned long phaseAt = 0;
  unsigned long slotAt = 0;
  unsigned long flowAt = 0;
};

Job job;
enum class ManualPhase : uint8_t { None, Running, Completed, Stopped, Error };
struct ManualTest {
  char id[33] = "";
  ManualPhase phase = ManualPhase::None;
  uint8_t slot = 0;
  unsigned long durationMs = 0;
  unsigned long startedAt = 0;
  const __FlashStringHelper *error = nullptr;
};
ManualTest manual;
bool hardwareReady = false;
bool configured = false;
bool outputsInitialized = false;
bool outputFault = false;
bool haveRaw = false, haveStableRange = false, haveReadyStableRange = false;
long rawReading = 0;
double grossG = 0, stableReference = 0, readyStableReference = 0;
long stableSamples[3] = {}, dispensingSamples[3] = {};
uint8_t stableSampleCount = 0, dispensingSampleCount = 0;
unsigned long sampledAt = 0, stableAt = 0, readyStableAt = 0, heartbeatAt = 0;
char session[33] = "";
uint32_t lastSequence = 0, lastStatusSequence = 0, pendingStatus = 0;
unsigned long lastStatusAt = 0;
char input[FRAME_LIMIT];
size_t inputSize = 0;
bool inputOverflow = false;
unsigned long inputAt = 0;

bool active() {
  return job.phase >= Phase::Taring && job.phase <= Phase::Stopping;
}

bool manualActive() { return manual.phase == ManualPhase::Running; }

const __FlashStringHelper *manualPhaseName(ManualPhase phase) {
  switch (phase) {
    case ManualPhase::Running: return F("running");
    case ManualPhase::Completed: return F("completed");
    case ManualPhase::Stopped: return F("stopped");
    case ManualPhase::Error: return F("error");
    default: return F("none");
  }
}

const __FlashStringHelper *phaseName() {
  switch (job.phase) {
    case Phase::Taring: return F("taring");
    case Phase::Dispensing: return F("dispensing");
    case Phase::Settling: return F("settling");
    case Phase::Stopping: return F("stopping");
    case Phase::Completed: return F("completed");
    case Phase::Stopped: return F("stopped");
    case Phase::Error: return F("error");
    default: return F("idle");
  }
}

bool headerPin(int pin) {
  // Mega D0/D1 are reserved for USB Serial; analog pins are digital 54~69.
  return pin >= 2 && pin < NUM_DIGITAL_PINS;
}

bool claimPin(int pin, bool *used) {
  if (!headerPin(pin) || used[pin]) return false;
  used[pin] = true;
  return true;
}

bool claimOutput(int pin, bool *used) {
  // D13은 부트로더가 내장 LED 신호를 내보낼 수 있습니다.
  return pin != LED_BUILTIN && claimPin(pin, used);
}

bool positive(double value) {
  return isfinite(value) && value > 0;
}

bool hardwarePinsValid() {
  bool used[NUM_DIGITAL_PINS] = {};
  const int scaleDataPin = Board::USE_KIT0176 ? SDA : Board::HX_DOUT;
  const int scaleClockPin = Board::USE_KIT0176 ? SCL : Board::HX_SCK;
  if (!claimPin(scaleDataPin, used) || !claimOutput(scaleClockPin, used)) return false;
  for (const auto &pins : Board::POWDER_PINS) {
    for (int pin : pins) if (!claimOutput(pin, used)) return false;
  }
  for (const auto &liquid : Board::LIQUIDS) {
    if (!claimOutput(liquid.pumpPin, used) || !claimPin(liquid.levelPin, used)) return false;
  }
  return true;
}

bool liquidValid(size_t idx) {
  const auto &cfg = Board::LIQUIDS[idx - POWDER_COUNT];
  const bool analogPin = cfg.levelPin >= A0 && cfg.levelPin <= A15;
  if (cfg.levelInput == Board::LevelInput::AnalogRaw) return analogPin;
  if (cfg.levelInput == Board::LevelInput::Analog) {
    return analogPin && cfg.emptyRaw <= 1023 && cfg.fullRaw <= 1023
        && cfg.emptyRaw != cfg.fullRaw && cfg.minPercent > 0 && cfg.minPercent <= 100;
  }
  return true;
}

bool configurationValid() {
  if (!outputsInitialized || !positive(fabs(Board::COUNTS_PER_G))
      || Board::EMPTY_PLATFORM_RAW <= -0x800000L || Board::EMPTY_PLATFORM_RAW >= 0x7fffffL
      || !positive(Board::MAX_TOTAL_G) || !positive(Board::MAX_GROSS_G)
      || Board::MAX_GROSS_G < Board::MAX_TOTAL_G
      || !positive(Board::READY_STABLE_BAND_G) || !positive(Board::STABLE_BAND_G)
      || !Board::STABLE_MS || !Board::SCALE_TIMEOUT_MS
      || Board::SETTLE_TIMEOUT_MS <= Board::STABLE_MS || !Board::WATCHDOG_MS) return false;
  size_t count = 0;
  for (size_t idx = 0; idx < SLOT_COUNT; ++idx) {
    const auto &slot = Board::slot(idx);
    if (!slot.installed) continue;
    if (!positive(slot.minG) || slot.minG < MIN_TARGET_G || !positive(slot.maxG) || slot.minG > slot.maxG
        || slot.maxG > Board::MAX_TOTAL_G
        || !positive(slot.flowIncreaseG) || !slot.noFlowMs || slot.noFlowMs > slot.maxOnMs) return false;
    if (idx < POWDER_COUNT) {
      if (!Board::POWDERS[idx].intervalUs) return false;
    } else if (!liquidValid(idx)) {
      return false;
    }
    ++count;
  }
  return count > 0;
}

bool liquidAllowsDispensing(size_t slot, unsigned long now) {
  const auto index = slot - POWDER_COUNT;
  return Board::LIQUIDS[index].levelInput == Board::LevelInput::AnalogRaw
      || MaterialSensors::liquid(index, now).present;
}

bool setPump(size_t slot, bool on) {
  const auto &cfg = Board::LIQUIDS[slot - POWDER_COUNT];
  return Board::writeOutput(cfg.pumpPin, on == cfg.pumpOnHigh);
}

bool allOff() {
  if (!outputsInitialized) return false;
  bool safe = PowderMotion::stop();
  for (size_t i = POWDER_COUNT; i < SLOT_COUNT; ++i) {
    if (!setPump(i, false)) safe = false;
  }
  return safe;
}

double grossWeight(long raw) {
  return static_cast<double>(raw - Board::EMPTY_PLATFORM_RAW) / Board::COUNTS_PER_G;
}

double weightDifference(long raw, long baseline) {
  // Mega의 double은 단정밀도이므로 컵 무게를 빼기 전에 원시값 차이를 구합니다.
  return static_cast<double>(raw - baseline) / Board::COUNTS_PER_G;
}

void recordScaleSample(uint32_t bits, unsigned long now) {
  if (bits == 0x800000 || bits == 0x7fffff) {
    haveRaw = haveStableRange = haveReadyStableRange = false;
    return;
  }
  rawReading = static_cast<long>(bits) - ((bits & 0x800000) ? 0x1000000L : 0);
  if (!haveRaw || elapsed(now, sampledAt, Board::SCALE_TIMEOUT_MS)) {
    haveStableRange = haveReadyStableRange = false;
    dispensingSampleCount = 0;
  }
  haveRaw = true;
  sampledAt = now;
  if (!configured) return;
  grossG = grossWeight(rawReading);
  if (!isfinite(grossG)) {
    haveRaw = haveStableRange = haveReadyStableRange = false;
  } else {
    // 안정 구간 판정과 별개로 배출 중 연속 수신값을 보관합니다.
    if (dispensingSampleCount < 3) dispensingSamples[dispensingSampleCount++] = rawReading;
    else {
      dispensingSamples[0] = dispensingSamples[1];
      dispensingSamples[1] = dispensingSamples[2];
      dispensingSamples[2] = rawReading;
    }
    if (!haveStableRange || fabs(grossG - stableReference) > Board::STABLE_BAND_G) {
      stableReference = grossG;
      stableAt = now;
      haveStableRange = true;
      stableSampleCount = 0;
    }
    if (stableSampleCount < 3) stableSamples[stableSampleCount++] = rawReading;
    else {
      stableSamples[0] = stableSamples[1];
      stableSamples[1] = stableSamples[2];
      stableSamples[2] = rawReading;
    }
    if (!haveReadyStableRange || fabs(grossG - readyStableReference) > Board::READY_STABLE_BAND_G) {
      readyStableReference = grossG;
      readyStableAt = now;
      haveReadyStableRange = true;
    }
  }
}

void sampleKit0176(unsigned long now) {
  static bool initialized = false;
  static bool awaitingReply = false;
  static unsigned long lastTransferAt = 0;
  // 레지스터 요청과 읽기 사이에 DFRobot 라이브러리와 같은 간격을 둡니다.
  if (!elapsed(now, lastTransferAt, 22)) return;
  Wire.clearWireTimeoutFlag();

  if (awaitingReply) {
    awaitingReply = false;
    constexpr uint8_t responseSize = 4;
    const uint8_t received = Wire.requestFrom(Board::KIT0176_ADDRESS, responseSize);
    lastTransferAt = millis();
    if (received != responseSize || Wire.getWireTimeoutFlag()) {
      initialized = false;
      haveRaw = haveStableRange = haveReadyStableRange = false;
      return;
    }
    const int marker = Wire.read();
    uint32_t bits = 0;
    for (uint8_t byte = 1; byte < responseSize; ++byte) {
      bits = (bits << 8) | static_cast<uint8_t>(Wire.read());
    }
    if (marker == 0x12) recordScaleSample(bits, now);
    return;
  }

  Wire.beginTransmission(Board::KIT0176_ADDRESS);
  if (initialized) {
    Wire.write(0x66);  // 24비트 원시값 요청
  } else {
    Wire.write(0x70);  // 모듈 초기화
    Wire.write(0x65);  // 레지스터 상태 초기화
  }
  const uint8_t result = Wire.endTransmission();
  lastTransferAt = millis();
  if (result != 0 || Wire.getWireTimeoutFlag()) {
    initialized = false;
    haveRaw = haveStableRange = haveReadyStableRange = false;
    return;
  }
  awaitingReply = initialized;
  initialized = true;
}

void sampleScale(unsigned long now) {
  if (!hardwareReady) return;
  if (Board::USE_KIT0176) {
    sampleKit0176(now);
    return;
  }
  if (digitalRead(Board::HX_DOUT) != LOW) return;
  uint32_t bits = 0;
  // HX711: 24비트와 A채널 gain=128 선택 펄스. DOUT을 기다리는 반복문은 두지 않습니다.
  // SCK가 낮을 때 UART 인터럽트를 허용합니다.
  for (int bit = 0; bit < 24; ++bit) {
    noInterrupts();
    digitalWrite(Board::HX_SCK, HIGH);
    delayMicroseconds(1);
    bits = (bits << 1) | (digitalRead(Board::HX_DOUT) == HIGH ? 1 : 0);
    digitalWrite(Board::HX_SCK, LOW);
    interrupts();
    delayMicroseconds(1);
  }
  noInterrupts();
  digitalWrite(Board::HX_SCK, HIGH);
  delayMicroseconds(1);
  digitalWrite(Board::HX_SCK, LOW);
  interrupts();
  delayMicroseconds(1);
  if (digitalRead(Board::HX_DOUT) == HIGH) recordScaleSample(bits, now);
  else haveRaw = haveStableRange = haveReadyStableRange = false;
}

bool scaleFresh(unsigned long now) {
  return haveRaw && !elapsed(now, sampledAt, Board::SCALE_TIMEOUT_MS);
}

bool stable() {
  return haveStableRange && stableSampleCount == 3 && elapsed(sampledAt, stableAt, Board::STABLE_MS);
}

long medianRaw(const long samples[3]) {
  const long lower = min(samples[0], samples[1]);
  const long upper = max(samples[0], samples[1]);
  return max(lower, min(upper, samples[2]));
}

long stableRaw() {
  // 영점과 정지 후 실측에는 최근 안정 구간의 세 수신값 중 중앙값을 사용합니다.
  return medianRaw(stableSamples);
}

bool ready(unsigned long now) {
  return configured && !outputFault && !active() && !manualActive() && scaleFresh(now)
      && haveReadyStableRange && elapsed(sampledAt, readyStableAt, Board::STABLE_MS)
      && grossG <= Board::MAX_GROSS_G;
}

void setPhase(Phase phase, unsigned long now) {
  job.phase = phase;
  job.phaseAt = now;
}

void finish(Phase phase, const __FlashStringHelper *error = nullptr) {
  const Phase previousPhase = job.phase;
  if (!allOff()) {
    outputFault = true;
    phase = Phase::Error;
    error = F("OUTPUT");
  }
  if (job.index < job.count && !job.items[job.index].measured
      && (previousPhase == Phase::Dispensing || previousPhase == Phase::Stopping)
      && scaleFresh(millis()) && weightDifference(rawReading, job.baselineRaw) >= -Board::STABLE_BAND_G) {
    job.items[job.index].actualG = job.liveWeight;
    job.items[job.index].measured = true;
  }
  job.phase = phase;
  job.error = error;
}

void settleItem(unsigned long now, const __FlashStringHelper *error = nullptr, bool retryable = false) {
  if (!allOff()) {
    outputFault = true;
    finish(Phase::Error, F("OUTPUT"));
    return;
  }
  job.items[job.index].error = error;
  job.retryableError = retryable;
  setPhase(Phase::Settling, now);
  haveStableRange = false;
}

void startSlotOutput(unsigned long now, bool resuming) {
  const auto slot = job.items[job.index].slot;
  if (slot < POWDER_COUNT) {
    PowderMotion::startDispensing();
  } else if (!liquidAllowsDispensing(slot, now)) {
    settleItem(now, F("MATERIAL"));
    return;
  } else if (!setPump(slot, true)) {
    if (resuming) {
      job.items[job.index].actualG = job.liveWeight;
      job.items[job.index].measured = true;
    }
    finish(Phase::Error, F("OUTPUT"));
    return;
  }
  setPhase(Phase::Dispensing, now);
}

bool retrySlot(unsigned long now, long settledRaw) {
  if (job.retries >= MAX_SLOT_RETRIES) return false;
  ++job.retries;
  job.items[job.index].error = nullptr;
  job.retryableError = false;
  job.flowReference = grossWeight(settledRaw);
  // 재료의 기준 중량은 유지하고 새 시도의 시간 제한만 시작합니다.
  job.slotAt = job.flowAt = now;
  startSlotOutput(now, true);
  return true;
}

void beginSlot(unsigned long now, long baselineRaw) {
  job.baselineRaw = baselineRaw;
  job.liveWeight = 0;
  job.flowReference = grossWeight(baselineRaw);
  job.retries = 0;
  job.retryableError = false;
  job.slotAt = job.flowAt = now;
  startSlotOutput(now, false);
}

void updateDispensing(const Item &item, unsigned long now) {
  const auto &cfg = Board::slot(item.slot);
  const bool powder = item.slot < POWDER_COUNT;
  if (job.liveWeight >= item.targetG) {
    settleItem(now);
    return;
  }
  if (!powder && !liquidAllowsDispensing(item.slot, now)) {
    settleItem(now, F("MATERIAL"));
    return;
  }
  if (elapsed(now, job.slotAt, cfg.maxOnMs)) {
    settleItem(now, F("DISPENSE_TIMEOUT"), true);
    return;
  }
  if (grossG - job.flowReference >= cfg.flowIncreaseG) {
    job.flowReference = grossG;
    job.flowAt = now;
  } else if (elapsed(now, job.flowAt, cfg.noFlowMs)) {
    settleItem(now, F("NO_FLOW"), true);
    return;
  }
  if (powder && !PowderMotion::dispenseStep(item.slot)) finish(Phase::Error, F("OUTPUT"));
}

void updateJob(unsigned long now) {
  if (!active()) return;
  if (elapsed(now, heartbeatAt, Board::WATCHDOG_MS)) {
    finish(Phase::Error, F("WATCHDOG"));
    return;
  }
  if (!scaleFresh(now)) {
    finish(Phase::Error, F("SCALE"));
    return;
  }
  const bool taring = job.phase == Phase::Taring;
  if (grossG > Board::MAX_GROSS_G || (!taring && weightDifference(rawReading, job.tareRaw) > Board::MAX_TOTAL_G)) {
    finish(Phase::Error, F("OVERWEIGHT"));
    return;
  }

  Item &item = job.items[job.index];
  if (!taring && dispensingSampleCount == 3) {
    const double current = weightDifference(medianRaw(dispensingSamples), job.baselineRaw);
    job.liveWeight = max(job.liveWeight, current);
  }
  if (job.phase == Phase::Dispensing) {
    updateDispensing(item, now);
    return;
  }
  // 목표 도달 후에만 3초 대기합니다. 오류 시에는 안정 중량을 확인해 재시도합니다.
  const unsigned long settleDelay = job.phase == Phase::Settling && !item.error ? Board::STEP_SETTLE_MS : 0;
  if (!elapsed(now, job.phaseAt, settleDelay)) return;
  if (!stable()) {
    if (elapsed(now, job.phaseAt, settleDelay + Board::SETTLE_TIMEOUT_MS)) finish(Phase::Error, F("UNSTABLE"));
    return;
  }
  if (taring) {
    job.tareRaw = stableRaw();
    job.tare = grossWeight(job.tareRaw);
    beginSlot(now, job.tareRaw);
    return;
  }

  const long settledRaw = stableRaw();
  const double settledWeight = grossWeight(settledRaw);
  item.actualG = job.liveWeight;
  if (job.phase == Phase::Stopping) {
    item.measured = true;
    finish(Phase::Stopped);
  } else {
    if (!item.error && item.actualG < item.targetG) {
      const auto &cfg = Board::slot(item.slot);
      if (elapsed(now, job.slotAt, cfg.maxOnMs)) {
        item.error = F("DISPENSE_TIMEOUT");
        job.retryableError = true;
      } else {
        if (settledWeight - job.flowReference >= cfg.flowIncreaseG) {
          job.flowReference = settledWeight;
          job.flowAt = now;
        } else {
          job.flowAt += now - job.phaseAt;
        }
        if (elapsed(now, job.flowAt, cfg.noFlowMs)) {
          item.error = F("NO_FLOW");
          job.retryableError = true;
        } else {
          startSlotOutput(now, true);
          return;
        }
      }
    }
    if (item.error && job.retryableError && item.actualG < item.targetG && retrySlot(now, settledRaw)) return;
    item.measured = true;
    item.done = true;
    if (item.error) finish(Phase::Error, F("ITEMS_FAILED"));
    else if (++job.index == job.count) finish(Phase::Completed);
    else beginSlot(now, settledRaw);
  }
}

bool isId(const char *value) {
  if (!value || strlen(value) != 32) return false;
  for (size_t i = 0; i < 32; ++i) {
    const char c = value[i];
    if (!(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f')) return false;
  }
  return true;
}

int slotIndex(const char *name) {
  if (!name || !name[0] || !name[1] || name[2]) return -1;
  if (name[1] < '1' || name[1] > '9') return -1;
  const size_t number = name[1] - '1';
  if (name[0] == 'P' && number < POWDER_COUNT) return number;
  if (name[0] == 'L' && number < SLOT_COUNT - POWDER_COUNT) return POWDER_COUNT + number;
  return -1;
}

void finishManual(ManualPhase phase, const __FlashStringHelper *error = nullptr) {
  if (!allOff()) {
    outputFault = true;
    phase = ManualPhase::Error;
    error = F("OUTPUT");
  }
  manual.phase = phase;
  manual.error = error;
}

void startManual(const char *id, int slot, unsigned long duration, bool recentStatus, unsigned long now) {
  if (active() || manualActive() || !strcmp(id, manual.id) || !strcmp(id, job.id)) return;
  strcpy(manual.id, id);
  manual.slot = slot >= 0 ? static_cast<uint8_t>(slot) : 0;
  manual.durationMs = duration <= Board::MAX_MANUAL_MS ? duration : 0;
  manual.error = nullptr;
  if (slot < 0 || duration == 0 || duration > Board::MAX_MANUAL_MS) {
    finishManual(ManualPhase::Error, F("BAD_PLAN"));
    return;
  }
  if (!recentStatus || !outputsInitialized || outputFault) {
    finishManual(ManualPhase::Error, F("NOT_READY"));
    return;
  }
  if (!allOff()) {
    finishManual(ManualPhase::Error, F("OUTPUT"));
    return;
  }
  manual.startedAt = now;
  manual.phase = ManualPhase::Running;
  heartbeatAt = now;
  if (slot < static_cast<int>(POWDER_COUNT)) PowderMotion::startDispensing();
  else if (!setPump(slot, true)) finishManual(ManualPhase::Error, F("OUTPUT"));
}

void updateManual(unsigned long now) {
  if (!manualActive()) return;
  if (elapsed(now, heartbeatAt, Board::WATCHDOG_MS)) {
    finishManual(ManualPhase::Error, F("WATCHDOG"));
  } else if (elapsed(now, manual.startedAt, manual.durationMs)) {
    finishManual(ManualPhase::Completed);
  } else if (manual.slot < POWDER_COUNT && !PowderMotion::dispenseStep(manual.slot)) {
    finishManual(ManualPhase::Error, F("OUTPUT"));
  }
}

void startJob(const char *id, JsonArrayConst entries, bool recentStatus, unsigned long now) {
  if (active() || manualActive() || !strcmp(id, job.id) || !strcmp(id, manual.id)) return;
  strcpy(job.id, id);
  job.count = job.index = 0;
  job.tare = 0;
  job.tareRaw = 0;
  job.phase = Phase::Idle;
  job.error = nullptr;
  if (!recentStatus || !ready(now)) {
    finish(Phase::Error, F("NOT_READY"));
    return;
  }
  if (entries.size() == 0 || entries.size() > SLOT_COUNT) {
    finish(Phase::Error, F("BAD_PLAN"));
    return;
  }
  uint8_t seen = 0;
  double total = 0;
  size_t count = 0;
  for (JsonVariantConst entry : entries) {
    const int index = slotIndex(entry[F("slot")].as<const char *>());
    const auto targetValue = entry[F("target_g")];
    double target = targetValue.as<double>();
    if (index < 0 || (seen & (1U << index)) || !targetValue.is<double>()
        || !isfinite(target) || target < 0) {
      finish(Phase::Error, F("BAD_PLAN"));
      return;
    }
    seen |= 1U << index;
    if (target == 0) continue;
    target = max(MIN_TARGET_G, target);
    const auto &limits = Board::slot(index);
    if (!limits.installed || target < limits.minG || target > limits.maxG) {
      finish(Phase::Error, F("BAD_PLAN"));
      return;
    }
    if (index >= static_cast<int>(POWDER_COUNT) && !liquidAllowsDispensing(index, now)) {
      finish(Phase::Error, F("MATERIAL"));
      return;
    }
    job.items[count++] = {static_cast<uint8_t>(index), target, 0, false, false, nullptr};
    total += target;
  }
  if (!count || total > Board::MAX_TOTAL_G) {
    finish(Phase::Error, F("BAD_PLAN"));
    return;
  }
  job.count = count;
  setPhase(Phase::Taring, now);
  heartbeatAt = now;
  haveStableRange = false;
}

void stopJob(unsigned long now) {
  if (!active() || job.phase == Phase::Stopping) return;
  if (!allOff()) {
    outputFault = true;
    finish(Phase::Error, F("OUTPUT"));
    return;
  }
  if (job.phase == Phase::Taring) {
    finish(Phase::Stopped);
  } else {
    setPhase(Phase::Stopping, now);
    haveStableRange = false;
  }
}

void serviceDevice() {
  const unsigned long now = millis();
  sampleScale(now);
  // Sample both independent of dispensing configuration and job state.
  if (hardwareReady) {
    MaterialSensors::liquid(0, now);
    MaterialSensors::liquid(1, now);
  }
  updateManual(now);
  updateJob(now);
}

class StatusWriter : public Print {
 public:
  size_t write(uint8_t byte) override {
    // 프레임 전송 중에도 중량·재료·통신 제한 시간을 확인합니다.
    serviceDevice();
#if defined(ARDUINO_AVR_MEGA2560)
    while (!deviceSerial.availableForWrite()) serviceDevice();
#endif
    return deviceSerial.write(byte);
  }

  template <typename Text>
  void quoted(Text value) {
    write('"');
    print(value);  // 검증된 ID나 고정 문자열만 전달합니다.
    write('"');
  }
};

void printBool(Print &out, bool value) {
  out.print(value ? F("true") : F("false"));
}

void printSlot(Print &out, size_t slot) {
  out.write('"');
  out.write(slot < POWDER_COUNT ? 'P' : 'L');
  out.write('1' + (slot < POWDER_COUNT ? slot : slot - POWDER_COUNT));
  out.write('"');
}

void printWeight(Print &out, double weight) {
#if ARDUINOJSON_VERSION_MAJOR == 6
  StaticJsonDocument<0> number;
#else
  JsonDocument number;
#endif
  number.set(weight);
  serializeJson(number, out);
}

#if defined(ARDUINO_AVR_MEGA2560)
// 상태 복사본의 스택이 명령 파서와 겹치지 않도록 별도 프레임을 유지합니다.
__attribute__((noinline))
#endif
void statusReply(uint32_t sequence, unsigned long now) {
  // 전송 중 장치 상태가 바뀌어도 한 프레임 안에는 같은 시점의 값을 담습니다.
  const Job snapshot = job;
  const ManualTest manualSnapshot = manual;
  const auto phase = phaseName();
  const bool busy = active(), isReady = ready(now), fresh = scaleFresh(now);
  const bool safe = !busy && manualSnapshot.phase != ManualPhase::Running && !outputFault;
  const long raw = rawReading;
  const bool reportSlot = busy && snapshot.phase != Phase::Taring;
  const double currentWeight = reportSlot && fresh ? snapshot.liveWeight : 0;
  const auto error = outputFault ? F("OUTPUT") : !configured ? F("CONFIG") :
      !fresh ? F("SCALE") : !busy && grossG > Board::MAX_GROSS_G ? F("OVERWEIGHT") : nullptr;
  MaterialSensors::Reading levels[SLOT_COUNT - POWDER_COUNT];
  if (configured) {
    for (size_t i = POWDER_COUNT; i < SLOT_COUNT; ++i) {
      const auto liquid = i - POWDER_COUNT;
      if (Board::slot(i).installed) levels[liquid] = MaterialSensors::liquid(liquid, now);
    }
  }

  StatusWriter out;
  out.print(F("{\"v\":1,\"event\":\"STATUS\",\"session\":"));
  out.quoted(session);
  out.print(F(",\"seq\":"));
  out.print(sequence);
  out.print(F(",\"ready\":"));
  printBool(out, isReady);
  out.print(F(",\"safe\":"));
  printBool(out, safe);
  out.print(F(",\"raw\":"));
  if (fresh) out.print(raw);
  else out.print(F("null"));
  // Raw level values are available for calibration even when CONFIG blocks jobs.
  out.print(F(",\"level_raw\":["));
  for (size_t i = 0; i < 2; ++i) {
    if (i) out.write(',');
    if (hardwareReady) out.print(MaterialSensors::liquid(i, now).raw);
    else out.print(F("null"));
  }
  out.write(']');
  out.print(F(",\"max_total_g\":"));
  if (configured) printWeight(out, Board::MAX_TOTAL_G);
  else out.print(F("null"));
  out.print(F(",\"slots\":{"));
  if (configured) {
    bool first = true;
    for (size_t i = 0; i < SLOT_COUNT; ++i) {
      const auto &cfg = Board::slot(i);
      if (!cfg.installed) continue;
      if (!first) out.write(',');
      first = false;
      printSlot(out, i);
      out.print(F(":{\"min_g\":"));
      printWeight(out, cfg.minG);
      out.print(F(",\"max_g\":"));
      printWeight(out, cfg.maxG);
      if (i < POWDER_COUNT || Board::LIQUIDS[i - POWDER_COUNT].levelInput == Board::LevelInput::AnalogRaw) {
        out.print(F(",\"present\":null,\"has_level_sensor\":false"));
      } else {
        const auto &level = levels[i - POWDER_COUNT];
        out.print(F(",\"present\":"));
        printBool(out, level.present);
        if (level.percent >= 0) {
          out.print(F(",\"remaining_pct\":"));
          out.print(static_cast<int>(level.percent));
        }
        out.print(F(",\"sensor_raw\":"));
        out.print(level.raw);
      }
      out.write('}');
    }
  }
  out.write('}');
  if (error) {
    out.print(F(",\"error_code\":"));
    out.quoted(error);
  }
  out.print(F(",\"manual\":"));
  if (!manualSnapshot.id[0]) {
    out.print(F("null"));
  } else {
    out.print(F("{\"id\":"));
    out.quoted(manualSnapshot.id);
    out.print(F(",\"phase\":"));
    out.quoted(manualPhaseName(manualSnapshot.phase));
    out.print(F(",\"slot\":"));
    printSlot(out, manualSnapshot.slot);
    out.print(F(",\"duration_ms\":"));
    out.print(manualSnapshot.durationMs);
    if (manualSnapshot.error) {
      out.print(F(",\"error_code\":"));
      out.quoted(manualSnapshot.error);
    }
    out.write('}');
  }
  out.print(F(",\"job\":"));
  if (!snapshot.id[0]) {
    out.print(F("null}\n"));
  } else {
    out.print(F("{\"id\":"));
    out.quoted(snapshot.id);
    out.print(F(",\"phase\":"));
    out.quoted(phase);
    if (snapshot.tare > 0) {
      out.print(F(",\"tare_g\":"));
      printWeight(out, snapshot.tare);
    }
    if (snapshot.error) {
      out.print(F(",\"error_code\":"));
      out.quoted(snapshot.error);
    }
    if (reportSlot) {
      out.print(F(",\"current_slot\":"));
      printSlot(out, snapshot.items[snapshot.index].slot);
      if (fresh) {
        out.print(F(",\"live_g\":"));
        printWeight(out, currentWeight);
      }
    }
    out.print(F(",\"items\":["));
    for (size_t i = 0; i < snapshot.count; ++i) {
      const auto &item = snapshot.items[i];
      if (i) out.write(',');
      out.print(F("{\"slot\":"));
      printSlot(out, item.slot);
      out.print(F(",\"target_g\":"));
      printWeight(out, item.targetG);
      out.print(F(",\"actual_g\":"));
      if (item.measured) printWeight(out, item.actualG);
      else out.print(F("null"));
      out.print(F(",\"done\":"));
      printBool(out, item.done);
      if (item.error) {
        out.print(F(",\"error_code\":"));
        out.quoted(item.error);
      }
      out.write('}');
    }
    out.print(F("]}}\n"));
  }
  lastStatusSequence = sequence;
  lastStatusAt = now;
}

bool frameSpace(char c) {
  return c == ' ' || c == '\t' || c == '\r';
}

bool singleObject(const char *line, size_t size) {
  // ArduinoJson은 첫 객체에서 파싱을 끝냅니다. 뒤에 붙은 명령이나 쓰레기 바이트를 먼저 거릅니다.
  while (size && frameSpace(*line)) { ++line; --size; }
  while (size && frameSpace(line[size - 1])) --size;
  if (!size || line[0] != '{' || line[size - 1] != '}') return false;
  size_t braces = 0;
  bool quoted = false, escaped = false;
  for (size_t i = 0; i < size; ++i) {
    const char c = line[i];
    if (c == '\0') return false;
    if (quoted) {
      if (escaped) escaped = false;
      else if (c == '\\') escaped = true;
      else if (c == '"') quoted = false;
    } else if (c == '"') quoted = true;
    else if (c == '{') ++braces;
    else if (c == '}' && --braces == 0) return i == size - 1;
  }
  return false;
}

#if defined(ARDUINO_AVR_MEGA2560)
// 명령 파서의 작업 메모리를 loop와 상태 전송이 실행될 때까지 유지하지 않습니다.
__attribute__((noinline))
#endif
void handleFrame(char *line, size_t size, unsigned long now) {
  if (!singleObject(line, size)) return;
#if ARDUINOJSON_VERSION_MAJOR == 6
  // 문자열은 수신 버퍼에서 직접 참조하여 AVR 스택에 사본을 보관하지 않습니다.
  StaticJsonDocument<JSON_OBJECT_SIZE(7) + JSON_ARRAY_SIZE(SLOT_COUNT)
      + SLOT_COUNT * JSON_OBJECT_SIZE(2)> packet;
#else
  JsonDocument packet;
#endif
  if (deserializeJson(packet, line, size, DeserializationOption::NestingLimit(5))
      || !packet[F("v")].is<int>() || packet[F("v")].as<int>() != 1
      || !packet[F("seq")].is<uint32_t>()) return;
  const char *sender = packet[F("session")].as<const char *>();
  const JsonVariantConst command = packet[F("command")];
  if (!isId(sender) || !command.is<const char *>()) return;
  const uint32_t sequence = packet[F("seq")].as<uint32_t>();
  const bool status = command == F("GET_STATUS");
  if (strcmp(sender, session)) {
    if (!status) return;
    if (active()) finish(Phase::Error, F("SESSION_CHANGED"));
    if (manualActive()) finishManual(ManualPhase::Error, F("SESSION_CHANGED"));
    strcpy(session, sender);
    lastSequence = lastStatusSequence = 0;
  }
  if (sequence <= lastSequence) return;
  lastSequence = sequence;
  const auto ack = packet[F("ack")];
  const bool recentStatus = lastStatusSequence != 0 && ack.is<uint32_t>()
      && ack.as<uint32_t>() == lastStatusSequence
      && !elapsed(now, lastStatusAt, Board::WATCHDOG_MS);
  if (status) {
    // Pi가 직전 STATUS를 실제로 받았을 때만 heartbeat를 갱신합니다.
    if (recentStatus) heartbeatAt = now;
    pendingStatus = sequence;
    return;
  }
  const char *id = packet[F("job_id")].as<const char *>();
  if (!isId(id)) return;
  if (command == F("START")) {
    startJob(id, packet[F("items")].as<JsonArrayConst>(), recentStatus, now);
  } else if (command == F("MANUAL_START")) {
    const auto duration = packet[F("duration_ms")];
    startManual(id, slotIndex(packet[F("slot")].as<const char *>()),
                duration.is<uint32_t>() ? duration.as<uint32_t>() : 0, recentStatus, now);
  } else if (command == F("STOP") && !strcmp(id, job.id)) {
    stopJob(now);
  } else if (command == F("STOP") && !strcmp(id, manual.id) && manualActive()) {
    finishManual(ManualPhase::Stopped);
  }
}

void readUart(unsigned long now) {
  if ((inputSize || inputOverflow) && now - inputAt >= FRAME_GAP_MS) {
    inputSize = 0;
    inputOverflow = false;
  }
  for (size_t read = 0; read < 32 && deviceSerial.available(); ++read) {
    const int value = deviceSerial.read();
    inputAt = now;
    if (value == '\n') {
      if (inputSize && !inputOverflow) handleFrame(input, inputSize, now);
      inputSize = 0;
      inputOverflow = false;
    } else if (value >= 0 && inputSize < FRAME_LIMIT) {
      input[inputSize++] = static_cast<char>(value);
    } else {
      inputOverflow = true;
    }
  }
}

#if defined(ARDUINO_AVR_MEGA2560)
// 핀과 배출기를 초기화할 때 쓰는 스택은 제어 루프가 시작되기 전에 반환합니다.
__attribute__((noinline))
#endif
void setup() {
  hardwareReady = hardwarePinsValid();
  if (hardwareReady) {
    // Configure all actuator outputs OFF even with calibration incomplete.
    outputsInitialized = PowderMotion::begin();
    for (const auto &cfg : Board::LIQUIDS) {
      pinMode(cfg.levelPin, cfg.levelInput == Board::LevelInput::DigitalPullup ? INPUT_PULLUP : INPUT);
      if (!Board::configureOutput(cfg.pumpPin, !cfg.pumpOnHigh)) outputsInitialized = false;
    }
    if (Board::USE_KIT0176) {
      Wire.begin();
      Wire.setWireTimeout(25000, true);
    } else {
      Board::configureOutput(Board::HX_SCK, false);
      pinMode(Board::HX_DOUT, INPUT_PULLUP);
    }
  }
  if (!outputsInitialized) outputFault = true;
  configured = configurationValid();
  deviceSerial.begin(Board::BAUD, SERIAL_8N1);
}

void loop() {
  serviceDevice();
  readUart(millis());
  if (pendingStatus) {
    const uint32_t sequence = pendingStatus;
    pendingStatus = 0;
    statusReply(sequence, millis());
  }
}
