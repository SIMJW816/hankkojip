#pragma once

#include <Arduino.h>

// 로드셀은 현재 사용하지 않습니다. 실제 중량 계량은 보정 전까지 꺼 둡니다.
namespace Board {
constexpr bool ENABLE_SCALE = false;
constexpr bool ENABLE_DISPENSING = false;
constexpr unsigned long BAUD = 115200;
constexpr int HX_DOUT = 40;
constexpr int HX_SCK = 41;
constexpr long EMPTY_PLATFORM_RAW = 0;
constexpr double COUNTS_PER_G = 0;  // 기준 추를 올렸을 때의 raw 차이 / 기준 추 g (부호 포함)
constexpr double CUP_MIN_G = 0;
constexpr double CUP_MAX_G = 0;
constexpr double MAX_TOTAL_G = 0;
constexpr double MAX_GROSS_G = 0;   // 빈 컵과 투입물의 합계 기준
constexpr double STABLE_BAND_G = 0;
constexpr unsigned long STABLE_MS = 0;
constexpr unsigned long SCALE_TIMEOUT_MS = 0;
constexpr unsigned long SETTLE_TIMEOUT_MS = 0;
constexpr unsigned long WATCHDOG_MS = 2000;
constexpr unsigned long MAX_MANUAL_MS = 10000;  // 시간 기반 단독 시험 한도

inline bool elapsed(unsigned long now, unsigned long since, unsigned long duration) {
  return now - since >= duration;
}

inline bool configureOutput(int pin, bool high) {
  digitalWrite(pin, high ? HIGH : LOW);
  pinMode(pin, OUTPUT);
  return true;
}

inline bool writeOutput(int pin, bool high) {
  digitalWrite(pin, high ? HIGH : LOW);
  return true;
}

// Mega에서 ULN2003 IN1~IN4를 직접 제어합니다.
constexpr int POWDER_PINS[4][4] = {
  {22, 23, 24, 25}, {26, 27, 28, 29},
  {30, 31, 32, 33}, {34, 35, 36, 37}
};

enum class LevelInput : uint8_t { Analog, Digital, DigitalPullup };

struct Powder {
  bool reverse;
  unsigned long intervalUs;   // ULN2003 반스텝 사이 시간(µs)
};

struct Liquid {
  int pumpPin, levelPin;
  bool pumpOnHigh, levelPresentHigh;
  LevelInput levelInput;
  uint16_t emptyRaw, fullRaw;  // Analog 모드의 실제 ADC 값. fullRaw < emptyRaw도 지원
  uint8_t minPercent;
};

// 독립 시험에서 확인한 방향 및 반스텝 주기입니다.
constexpr Powder POWDERS[] = {{true, 2000}, {false, 2000}, {true, 2000}, {true, 2000}};
constexpr Liquid LIQUIDS[] = {
  {38, A0, true, true, LevelInput::Analog, 0, 0, 0},  // 정면 우측: L1
  {39, A1, true, true, LevelInput::Analog, 0, 0, 0}   // 정면 좌측: L2
};

struct Slot {
  bool installed;
  double minG, maxG;
  double cutoffG;                // 잔류 낙하·액적을 반영하여 목표보다 먼저 멈추는 양
  double toleranceG;
  double flowIncreaseG;          // noFlowMs 동안 정상 배출에 필요한 최소 무게 증가량
  unsigned long noFlowMs, maxOnMs;
};

// 배열 순서는 P1, P2, P3, P4, L1, L2입니다. 재료 이름은 서버에서 관리합니다.
constexpr Slot UNWIRED = {false, 0, 0, 0, 0, 0, 0, 0};
#if defined(ARDUINO_AVR_UNO)
constexpr Slot SLOTS[] PROGMEM = {UNWIRED, UNWIRED, UNWIRED, UNWIRED, UNWIRED, UNWIRED};

inline Slot slot(size_t index) {
  Slot value;
  memcpy_P(&value, &SLOTS[index], sizeof(value));
  return value;
}
#else
constexpr Slot SLOTS[] = {UNWIRED, UNWIRED, UNWIRED, UNWIRED, UNWIRED, UNWIRED};

inline const Slot &slot(size_t index) {
  return SLOTS[index];
}
#endif
}
