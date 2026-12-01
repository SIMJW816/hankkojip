#include "powder_motion.h"
#include "board_config.h"

namespace {
// 각 비트는 ULN2003 IN1, IN2, IN3, IN4 순서입니다.
constexpr uint8_t HALF_STEPS[] = {0x1, 0x3, 0x2, 0x6, 0x4, 0xC, 0x8, 0x9};
uint8_t nextPhase[sizeof(Board::POWDERS) / sizeof(Board::POWDERS[0])] = {};
unsigned long lastStep = 0;
bool initialized = false;
}

namespace PowderMotion {
bool begin() {
  for (const auto &pins : Board::POWDER_PINS) {
    for (int pin : pins) {
      if (!Board::configureOutput(pin, false)) return false;
    }
  }
  initialized = true;
  return true;
}

bool stop() {
  if (!initialized) return false;
  for (const auto &pins : Board::POWDER_PINS) {
    for (int pin : pins) {
      if (!Board::writeOutput(pin, false)) return false;
    }
  }
  return true;
}

void startDispensing() {
  lastStep = micros();
}

bool dispenseStep(uint8_t slot) {
  if (!initialized || slot >= sizeof(Board::POWDERS) / sizeof(Board::POWDERS[0])) return false;
  const auto &cfg = Board::POWDERS[slot];
  const unsigned long now = micros();
  if (!Board::elapsed(now, lastStep, cfg.intervalUs)) return true;
  lastStep = now;
  auto &phase = nextPhase[slot];
  const uint8_t mask = HALF_STEPS[phase];
  for (uint8_t i = 0; i < 4; ++i) {
    if (!Board::writeOutput(Board::POWDER_PINS[slot][i], (mask & (1U << i)) != 0)) return false;
  }
  phase = (phase + (cfg.reverse ? 7 : 1)) & 7;
  return true;
}
}
