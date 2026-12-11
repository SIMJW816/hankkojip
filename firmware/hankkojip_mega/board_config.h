#pragma once

#include <Arduino.h>

namespace Board {
constexpr unsigned long BAUD = 115200;
constexpr bool USE_KIT0176 = true;
constexpr uint8_t KIT0176_ADDRESS = 0x64;
// HX711의 DOUT/SCK를 직접 연결할 때만 사용하는 핀입니다.
constexpr int HX_DOUT = 20;
constexpr int HX_SCK = 21;

// 이 두 값을 실측해 입력하면 중량 제조를 사용할 수 있습니다.
constexpr long EMPTY_PLATFORM_RAW = 213600L;  // 빈 받침대 raw. 현재 값은 ADC 범위 밖(미보정)
constexpr double COUNTS_PER_G = 2041.103448;  // 기준 추를 올렸을 때의 raw 차이 / 기준 추 g (부호 포함)

// 초기 통합 시험값입니다. 컵·배출기·로드셀 실측에 맞춰 조정합니다.
constexpr double CUP_MIN_G = 25;
constexpr double CUP_MAX_G = 40;
constexpr double MAX_TOTAL_G = 60;
constexpr double MAX_GROSS_G = CUP_MAX_G + MAX_TOTAL_G;
constexpr double READY_STABLE_BAND_G = 2;  // 준비 상태에서 허용할 무게 변동(g)
constexpr double STABLE_BAND_G = 1;
constexpr unsigned long STABLE_MS = 100;
constexpr unsigned long STEP_SETTLE_MS = 3000;  // 배출을 멈춘 뒤 기준 중량을 다시 확인하는 시간
constexpr unsigned long SCALE_TIMEOUT_MS = 500;
constexpr unsigned long SETTLE_TIMEOUT_MS = 500;
constexpr unsigned long WATCHDOG_MS = 2000;
constexpr unsigned long MAX_MANUAL_MS = 1000000;  // 시간 기반 단독 시험 한도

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

enum class LevelInput : uint8_t { AnalogRaw, Analog, Digital, DigitalPullup };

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
constexpr Powder POWDERS[] = {{true, 4000}, {false, 1500}, {true, 2000}, {true, 1300}}; // 스텝 속도 조정
// AnalogRaw는 A0/A1 원시값을 읽습니다. 수위 판정은 보정 후 Analog로 설정합니다.
constexpr Liquid LIQUIDS[] = {
  {38, A0, true, true, LevelInput::Analog, 0, 700, 15},  // 정면 우측: L1
  {39, A1, true, true, LevelInput::Analog, 0, 700, 15}   // 정면 좌측: L2
};

struct Slot {
  bool installed;
  double minG, maxG;
  double cutoffG;                // 기존 설정 호환용. 목표 중량 판정에는 사용하지 않음
  double toleranceG;             // 기존 설정 호환용. 목표 중량 판정에는 사용하지 않음
  double flowIncreaseG;          // noFlowMs 동안 정상 배출에 필요한 최소 무게 증가량
  unsigned long noFlowMs;        // 배출 중 무게 증가가 없는 최대 시간
  unsigned long maxOnMs;         // 재료별 최대 경과 시간(중간 대기 포함)
};

// 배열 순서는 P1, P2, P3, P4, L1, L2입니다. 재료 이름은 서버에서 관리합니다.
constexpr Slot POWDER_SLOT = {true, 1, 30, 0, 0.5, 0.2, 2000, 10000};
constexpr Slot LIQUID_SLOT = {true, 1, 30, 0, 1.0, 0.2, 2000, 10000};
constexpr Slot SLOTS[] = {
  {true, 0.2, 30, 0, 10, 0.01, 179000, 180000},
  {true, 0.2, 30, 0, 10, 0.01, 179000, 180000},
  {true, 0.2, 30, 0, 10, 0.01, 179000, 180000},
  {true, 0.2, 30, 0, 10, 0.01, 179000, 180000},
  {true, 0.2, 30, 1, 10, 0.01, 179000, 180000},
  {true, 0.2, 30, 1, 10, 0.01, 179000, 180000}
};

inline const Slot &slot(size_t index) {
  return SLOTS[index];
}
}
