# Mega 2560 펌웨어: 로드셀 제외 구성

이 스케치는 기존 `hankkojip_uart`와 별도의 Arduino 프로젝트입니다. Raspberry Pi와 USB Serial(115200 baud)로 통신하고, 모터·릴레이를 하나씩 구동하며 A0·A1을 계속 읽습니다. 기존 웹·Flask 프로토콜의 `GET_STATUS`, `START`, `STOP`을 유지합니다.

**현재 로드셀은 사용하지 않으며 수위 기준도 미보정입니다.** 따라서 g 단위 `START`는 거부합니다. 앱의 실계량 기능은 준비되지 않으며, 시간에 따른 모터·펌프 시험을 별도 명령으로 사용할 수 있습니다. 시간은 무게가 아니며 시험 결과를 계량 이력이나 실측 중량으로 저장하지 않습니다. 수위는 원시값만 보고하고 부족 판정이나 펌프 자동 차단에 사용하지 않습니다.

## 배선

| 장치 | Mega 핀 |
| --- | --- |
| P1 ULN2003 IN1~4 | D22, D23, D24, D25 |
| P2 ULN2003 IN1~4 | D26, D27, D28, D29 |
| P3 ULN2003 IN1~4 | D30, D31, D32, D33 |
| P4 ULN2003 IN1~4 | D34, D35, D36, D37 |
| 정면 우측 액체통: L1 릴레이 S / 수위센서 S | D38 / A0 |
| 정면 좌측 액체통: L2 릴레이 S / 수위센서 S | D39 / A1 |
| Raspberry Pi | Mega USB 포트 |

P1~P4 방향은 `{true, false, true, true}`, 릴레이 ON 극성은 HIGH로 이전 단독 시험에 맞췄습니다. 수위센서 전원·출력 정격과 `S`, `+`, `−`는 실제 제품에 맞게 연결해야 합니다. 모터·펌프 전원은 실제 시동 전류를 감당해야 하며, 외부 구동 전원을 제어 입력과 함께 사용할 때 신호 기준 GND를 확인합니다. 릴레이 접점에 펌프를 연결하기 전에 전원을 끄고 COM/NO 및 극성을 확인합니다.

여기서 L1/L2는 서버·펌웨어 슬롯 번호입니다. 기존 CAD의 좌우 명칭은 뒤에서 보는 방향과 일치합니다. 따라서 정면에서 보면 CAD L01은 오른쪽 L1, CAD L02는 왼쪽 L2에 해당합니다.

소프트웨어가 릴레이 출력 OFF로 초기화하기 전의 리셋·부팅 구간은 펌프 OFF를 보장하지 못합니다. 실물에서는 리셋과 전원 인가 시 출력 상태를 확인하고 필요한 외부 정지 회로·풀 저항을 실제 모듈에 맞춰 구성하세요.

## 컴파일과 업로드

Arduino IDE에서 `hankkojip_mega.ino`를 열고 **Arduino Mega or Mega 2560 / ATmega2560**을 선택합니다. 라이브러리 매니저에서 **ArduinoJson 6.21.5**를 설치한 다음 컴파일·업로드합니다. CLI 예:

```sh
arduino-cli core install arduino:avr
arduino-cli lib install "ArduinoJson@6.21.5"
arduino-cli compile --fqbn arduino:avr:mega firmware/hankkojip_mega
```

스케치를 업로드하면 기존 시험 스케치를 대체합니다. 원래 시험 스케치의 `R`/`T` 단일 문자와 달리 이 스케치는 **줄바꿈으로 끝나는 JSON**을 사용합니다. USB Serial을 여는 동작은 Mega를 리셋할 수 있습니다. 업로드나 포트 연결 중 출력 상태는 실물에서 확인하세요.

## USB 단독 시험

프로젝트 루트에서 `pip install -r requirements.txt`로 Pi 의존성을 설치합니다. 이 시험 도구를 쓸 때는 **Flask 서버와 다른 시리얼 모니터를 중지**해야 합니다. 한 번에 한 프로세스만 포트를 사용합니다. `/dev/ttyACM0`은 예시이므로 실제 Pi에서 확인하세요.

```sh
python tools/mega_manual.py --port /dev/ttyACM0 status
python tools/mega_manual.py --port /dev/ttyACM0 run P1 1000
python tools/mega_manual.py --port /dev/ttyACM0 run L1 1000
```

슬롯은 P1~P4, L1~L2이며 시간은 1~10000 ms입니다. 시간 시험은 수위 부족을 자동 판단하지 않으므로 펌프는 재료와 동작 조건을 먼저 직접 확인해야 합니다. 도구는 한 슬롯만 시작하고 0.2초마다 상태를 확인합니다. Ctrl+C 시 정지를 요청하고, 상태 확인 통신이 끊기면 Mega가 2초 뒤 출력을 끕니다. 리셋 순간이나 물리 배선 이상까지 소프트웨어만으로 보장하지 않습니다.

`GET_STATUS`에는 `level_raw: [L1(A0)값, L2(A1)값]`이 들어갑니다. 현재 보정되지 않은 원시 ADC 값이며 값의 크기만으로 퍼센트나 부족 여부를 단정하지 않습니다. `MANUAL_START`는 `job_id`, `slot`, `duration_ms`를 사용하고 `STOP`은 동일한 `job_id`를 사용합니다. 두 명령은 기존 상태 조회·세션·순번·응답 확인 규칙을 공유합니다. 중량 `START`와 수동 동작은 동시에 실행되지 않습니다.

기존 Flask를 `DEVICE_MODE=uart`, Pi USB 포트의 `UART_PORT`, `UART_CONTROL_TOKEN`으로 설정하면 `/api/state`의 `device.level_raw`와 웹 재료 관리에서 원시값을 볼 수 있습니다. 앱의 g 단위 실계량은 계속 준비되지 않은 상태로 표시됩니다. 서버가 이미 진행 중인 외부 수동 시험을 발견하면 정지를 요청합니다.

## 나중에 로드셀을 연결할 때

`board_config.h`에는 후속 계량 기능의 설정 자리가 보존되어 있지만 현재 `ENABLE_SCALE=false`, `ENABLE_DISPENSING=false`입니다. HX711의 D40/D41은 **제안 핀**이며 실제 연결은 아직 확인되지 않았습니다. 향후 빈 받침대 원시값, 기준 추로 구한 `COUNTS_PER_G`, 컵 범위·최대 중량, 안정 시간, 수위 빈 통/충분 기준, 슬롯별 실제 유량·잔류 낙하·타임아웃을 실측해야 합니다. 실물 검증 없이 임의 수치로 실제 계량을 활성화하지 마세요.

## 검증 범위

기존 Flask 테스트는 `python -m unittest discover -s tests -v`, 프런트 문법 검사는 `node --check static/app.js`입니다. Mega 기계어를 독립 실행하는 시험의 예(Linux):

```sh
arduino-cli compile --fqbn arduino:avr:mega --build-path /tmp/hankkojip-mega-build firmware/hankkojip_mega
npm install --prefix /tmp/hankkojip-test avr8js@0.21.1
NODE_PATH=/tmp/hankkojip-test/node_modules node tests/mega_avr_sim.cjs /tmp/hankkojip-mega-build/hankkojip_mega.ino.hex
```

가상 UART·ADC·GPIO는 실제 하드웨어가 아닙니다. 실제 Pi–Mega USB, 모터 부하, 펌프 전원, 수위와 누수, 전체 앱 연결은 별도 확인이 필요합니다.
