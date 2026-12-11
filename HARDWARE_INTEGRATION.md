# 한꼬집 하드웨어 연동 정리

> 이 문서는 기존 Uno + 74HC595 구성입니다. 현재 Mega 직접 배선과 USB 통신은 [Mega 펌웨어 안내](firmware/hankkojip_mega/README.md)를 따릅니다.

이 문서는 Flask와 Arduino Uno R3/R4 펌웨어의 GPIO UART 설치 순서를 설명합니다. 저장소의 기본 설정은 모의 계량이며, 실제 배출에 필요한 핀·중량·시간은 장치 시험값으로 설정합니다.

## 1. 전체 연결 구조

```text
웹 / Flutter 앱
       ↕ HTTP REST API · JSON
Raspberry Pi · Flask 서버
       ↕ GPIO UART (3.3 V ↔ 5 V 레벨 변환)
Arduino Uno R3 / R4
       ↕
분말통 4개 · 5 V 스텝 모터와 ULN2003 각 4개 · 74HC595 2개
액체통 2개 · 수위센서 2개 · 펌프 2개
배출구 공용 용기와 저울 · 로드셀과 HX711
```

- 웹·앱: 재료 관리, 배합 확인, 사용자 승인, 진행 상태·이력 표시
- 서버: AI 호출, 입력·배합 검증, 작업 관리, Serial 통신, 결과 저장
- Arduino: 센서 측정, 순차 배출 제어, 정지 조건 판단, 상태·결과 보고
- AI: 목표 중량과 배합 설명만 제안. 장치를 직접 제어하거나 제조를 승인하지 않음

모의 계량과 실제 계량은 제조 이력에서도 표시를 구분합니다. 실제 AI 설정과 장치 준비 상태는 별도의 항목입니다.

## 2. 설치와 첫 연결

1. 배출기 전원을 끈 상태에서 Pi 4의 GPIO14 TX(물리 8번) → Uno D0 RX, Uno D1 TX → Pi GPIO15 RX(물리 10번)를 연결합니다. 두 데이터 선에는 3.3 V/5 V UART용 레벨 변환기를 사용하고 GND를 공유합니다. R3의 D0/D1은 `Serial`과 USB 업로드에 함께 사용되므로, USB로 업로드할 때는 Pi의 TX/RX 신호선을 분리합니다. R4의 D0/D1은 `Serial1`을 사용합니다. Raspberry Pi OS의 `raspi-config`에서 시리얼 로그인 콘솔을 끄고 시리얼 하드웨어를 켠 뒤 재부팅하고 `/dev/serial0`을 확인합니다. [Raspberry Pi UART](https://www.raspberrypi.com/documentation/computers/configuration.html#configure-uarts) · [Uno R3/R4 UART](https://docs.arduino.cc/tutorials/uno-r4-minima/cheat-sheet/)
2. [hankkojip_uart.ino](firmware/hankkojip_uart/hankkojip_uart.ino)를 Arduino IDE에서 엽니다. **Uno R3**는 `Arduino AVR Boards → Arduino Uno`를 선택합니다. Library Manager에서 **ArduinoJson 6.21.5**를 설치합니다. CLI에서는 아래처럼 검증합니다.

   ```sh
   arduino-cli core update-index
   arduino-cli core install arduino:avr@1.8.8
   arduino-cli lib update-index
   arduino-cli lib install "ArduinoJson@6.21.5"
   arduino-cli compile --fqbn arduino:avr:uno firmware/hankkojip_uart
   ```

   Uno R4를 쓰는 경우 `Arduino UNO R4 Boards`와 ArduinoJson 7.4.3을 사용합니다. CLI의 보드 이름은 Minima가 `arduino:renesas_uno:minima`, WiFi가 `arduino:renesas_uno:unor4wifi`입니다.

   VS Code의 **C/C++: Select a Configuration...**에서 접속 환경에 맞게 **Arduino Uno R3 (Linux)** 또는 **Arduino Uno R3 (macOS)**를 선택합니다. [코어·라이브러리 설치 경로](firmware/hankkojip_mega/README.md#컴파일과-업로드)

3. [board_config.h](firmware/hankkojip_uart/board_config.h)의 HX711 핀 두 개를 설정합니다. 배출기 전원을 분리하고 `ENABLE_DISPENSING=false`인 스케치를 업로드합니다. 로드셀의 A 채널(gain 128)을 사용하며 센서 배선도에 맞춰 전원과 신호를 연결합니다. Pi에서 [서버 가상환경과 의존성](README.md#실행)을 설치합니다. Flask를 띄우기 전 아래 명령으로 UART를 열고 `GET_STATUS` 예시를 입력합니다. 재요청할 때마다 `seq`를 올리세요.

   ```sh
   .venv/bin/python -m serial.tools.miniterm /dev/serial0 115200 --eol LF
   ```

   ```json
   {"v":1,"command":"GET_STATUS","session":"0123456789abcdef0123456789abcdef","seq":1,"ack":0}
   ```

4. 빈 받침대에서 읽은 안정된 `raw`를 `EMPTY_PLATFORM_RAW`에, 기준 추를 올린 전후의 raw 차이를 기준 추 g으로 나눈 값을 `COUNTS_PER_G`에 기록합니다. 부호를 보존하고 여러 기준 추에서 확인합니다. 허용 최대 중량, 측정 안정 시간, 통신 단절 정지 시간은 시험값으로 채웁니다.
5. 아래 배선 예와 [시험 설정 표](#6-장치-시험으로-정할-설정)를 참고해 `board_config.h`의 핀·시간·센서 보정값을 입력합니다. `SLOTS`는 `P1`, `P2`, `P3`, `P4`, `L1`, `L2` 순서입니다. 첫 시험에서는 확인할 슬롯만 `installed=true`로 설정합니다.
6. 모터·펌프 전원을 끈 상태에서 입력값을 확인한 뒤, 구동 시험 시 `ENABLE_DISPENSING=true`로 설정한 스케치를 업로드합니다. Pi의 프로젝트 루트 `.env`에 아래 설정을 입력합니다.

   ```dotenv
   DEVICE_MODE=uart
   UART_PORT=/dev/serial0
   UART_BAUD=115200
   ```

7. 시리얼 모니터를 닫고 Pi에서 `.venv/bin/python app.py`를 실행합니다. 앱의 **서버 연결**에서 Pi의 주소를 입력합니다. 서버에 접속할 수 있는 기기는 계량을 승인할 수 있으므로 신뢰할 수 있는 내부 시험망에서 사용합니다. 시리얼 포트는 서버 프로세스 하나가 엽니다. 빈 컵을 놓고 장치가 준비되었을 때 한 슬롯으로 첫 계량을 승인합니다.

### Uno R3 핀 배정 예

| 신호 | 핀 배정 예 | 설정 |
| --- | --- | --- |
| Arduino UART RX/TX | D0 / D1 | 3.3 V ↔ 5 V 레벨 변환과 공통 GND |
| HX711 DOUT/SCK | D2 / D4 | `HX_DOUT`, `HX_SCK` |
| 74HC595 데이터 SER | D5 | `POWDER_DATA` |
| 74HC595 시프트 클록 SRCLK | D6 | `POWDER_CLOCK` |
| 74HC595 래치 RCLK | D7 | `POWDER_LATCH` |
| 74HC595 출력 제어 /OE | D8 | `POWDER_OE`, 5 V에 외부 풀업 |
| L1/L2 펌프 드라이버 입력 | D9 / D10 | `LIQUIDS[].pumpPin`, `pumpOnHigh` |
| L1/L2 수위센서 출력 | A0 / A1 | `LIQUIDS[].levelPin`, `levelInput` |

ULN2003의 입력이 4개씩 필요해 분말부에만 16개 출력이 쓰입니다. 74HC595 두 개로 그 출력을 확장합니다. 핀 표를 따라 배선할 경우 `board_config.h`에도 같은 번호를 입력합니다. D0/D1은 UART에 예약되며 D13은 부트로더의 내장 LED 신호가 있어 출력으로 배정할 수 없습니다. [Uno R3 핀맵](https://docs.arduino.cc/hardware/uno-rev3/) · [ULN2003A 데이터시트](https://www.ti.com/product/ULN2003A)

### 74HC595 두 개와 ULN2003 네 개 배선

1. Arduino의 데이터 출력을 첫 번째 74HC595의 `SER`(14번)에, 첫 번째 칩의 `QH′`(9번)을 두 번째 칩의 `SER`(14번)에 연결합니다. 두 칩의 `SRCLK`(11번), `RCLK`(12번), `/OE`(13번)는 각각 하나의 Arduino 신호를 공유합니다.
2. 두 칩 모두 `VCC`(16번)와 `/SRCLR`(10번)을 5 V에, `GND`(8번)를 공통 GND에 둡니다. `/OE`에 외부 풀업(예를 들어 10 kΩ)을 달아 Arduino 리셋 중 출력이 차단되도록 합니다. `/OE`가 HIGH이면 74HC595 출력은 고임피던스가 되므로, 드라이버 입력이 LOW로 유지되도록 `IN1~IN4`에 풀다운을 둡니다. [74HC595 데이터시트](https://www.ti.com/lit/ds/symlink/sn74hc595.pdf)
3. 각 출력 그룹을 아래 순서로 해당 ULN2003의 `IN1~IN4`에 연결합니다. 74HC595 출력은 ULN2003 로직 입력에 연결하고, 모터 플러그와 5 V 모터 전원은 ULN2003 모듈에 연결합니다. 펌프는 각 펌프의 정격에 맞는 드라이버와 전원을 연결합니다. Arduino와 모터·펌프 전원 사이 신호 기준으로 GND를 공유하고 펌프 드라이버 입력에도 정지 쪽 풀 저항을 둡니다.

| 분말 슬롯 | 74HC595 칩 | ULN2003 `IN1`, `IN2`, `IN3`, `IN4`에 연결할 출력 |
| --- | --- | --- |
| P1 | 첫 번째 | `QA`, `QB`, `QC`, `QD` |
| P2 | 첫 번째 | `QE`, `QF`, `QG`, `QH` |
| P3 | 두 번째 | `QA`, `QB`, `QC`, `QD` |
| P4 | 두 번째 | `QE`, `QF`, `QG`, `QH` |

74HC595의 `QA~QH`는 각각 15, 1, 2, 3, 4, 5, 6, 7번 핀입니다. [74HC595 데이터시트](https://www.ti.com/lit/ds/symlink/sn74hc595.pdf)

## 3. Arduino에서 서버로 가져오는 값

| 데이터 | 필드 | 용도 |
| --- | --- | --- |
| 연결과 준비 | `ready`, `safe` | 설정 및 로드셀 안정 상태, 배출 출력 정지 여부. 컵 유무는 자동 판정하지 않음 |
| 장치 한계와 재료 감지 | `max_total_g`, `slots.{id}.{min_g,max_g,present}` | `present`는 수위 충분 `true`, 부족 `false`, 분말은 `null` |
| 센서와 잔량 | `has_level_sensor`, `remaining_pct`, `sensor_raw` | 분말 센서 미사용, 액체 잔량 추정치 및 보정용 원시 센서값 |
| 현재 또는 마지막 작업 | `job.id`, `job.phase` | 영점·배출·무게 안정·중단·종료 상태 |
| 시작 컵 무게 | `job.tare_g` | 영점 조정이 끝난 뒤 작업별로 보고하는 빈 컵 무게(g) |
| 현재 계량 | `job.current_slot`, `job.live_g` | 해당 재료의 진행 중 측정값 |
| 재료별 확정값 | `job.items[].{slot,target_g,actual_g,done,error_code}` | 목표와 실측을 기록하며 미측정값은 `null`, 처리된 재료의 문제 사유는 선택적으로 보고 |
| 오류 | `error_code`, `job.error_code` | 보드 준비 실패 또는 작업 실패 사유 |
| 원시값 | `raw` | HX711 보정용 카운트 |

`safe`는 펌웨어의 정지 출력 상태입니다. Arduino가 74HC595의 `/OE`를 HIGH로 두고 펌프 출력을 끕니다. 배출이 시작된 뒤 중단하면 저울이 안정된 후 부분 중량을 보고합니다.

서버는 Serial 포트 상태와 마지막 정상 응답 시각을 바탕으로 `connected`를 판단합니다. 연결이 끊긴 장치는 스스로 끊김을 보고할 수 없으므로 Arduino의 보고만으로 연결 상태를 판단하지 않습니다. 연결됨과 제조 준비 완료도 구분합니다.

### 누적 중량과 재료별 실측량

공용 배출구 아래 저울에 빈 용기를 올린 뒤 영점을 맞춥니다. 작업 내내 같은 용기를 쓰고 재료를 하나씩 배출합니다. 용기가 배출구나 프레임에 닿으면 무게가 저울에 온전히 전달되지 않으므로 여유 간격을 확보합니다.

```text
재료별 실측량 = 해당 재료 배출 후 안정된 무게 − 배출 전 안정된 무게

소금 배출 후 누적 중량: 2.1 g
설탕 배출 후 누적 중량: 8.3 g
설탕 실측량: 8.3 − 2.1 = 6.2 g
```

위 숫자는 계산 예시입니다. Arduino가 재료별 차이를 계산하고 Flask가 결과를 저장합니다. 제조 중 영점은 작업 시작 시 한 번만 설정합니다.

### 잔량과 실제 배출 확인

- 분말통은 `잔량 육안 확인`으로 표시합니다. 사용자가 해당 슬롯을 사용 허용하면 선택할 수 있으며, 분말통의 실제 배출은 저울에서 감지한 무게 증가로 확인합니다.
- 액체는 아날로그 수위센서의 빈 통·가득 찬 통 ADC 값으로 잔량을 추정합니다. 디지털 수위센서는 설정한 보충 기준을 넘었는지만 표시합니다.
- 설정 시간 안에 무게 증가량이 최소 기준을 넘지 않거나 최대 배출 시간에 도달하면 해당 출력을 끄고 실측값을 기록한 뒤 다음 재료로 진행합니다. 액체 부족이 감지되면 해당 펌프를 끄고 다음 재료로 진행합니다. 재료별 실패가 있으면 최종 작업은 오류로 기록합니다.

## 4. 서버에서 Arduino로 보내는 값

| 명령 | 주요 필드 | 설명 |
| --- | --- | --- |
| `GET_STATUS` | `ack` | 상태를 요청하고 마지막으로 수신한 정상 응답 번호를 확인 |
| `START` | `ack`, `job_id`, `items` | 승인·검증한 작업의 영점과 순차 배출 시작 |
| `STOP` | `job_id` | 해당 제조의 배출을 정지하고 가능한 경우 부분 실측값 확정 |

기본 통신은 115200 baud, 8N1입니다. 메시지는 UTF-8 JSON 한 줄로 보내고 LF로 끝냅니다. 개행을 제외한 최대 길이는 R3로 보내는 명령이 384바이트, R4로 보내는 명령과 Pi가 받는 응답이 1536바이트입니다. Flask가 생성하는 6슬롯 `START`도 R3의 범위에 들어갑니다. `v=1`, 서버 실행마다 생성되는 32자리 소문자 16진수 `session`, 증가하는 `seq`가 필요합니다. `STATUS`는 요청의 `session`과 `seq`를 돌려줍니다. 서버가 정상 응답을 파싱한 다음 `ack`로 돌려줘야 Arduino의 통신 제한 시간이 갱신됩니다. 한 방향만 끊겨도 장치는 배출을 멈춥니다.

### 제조 메시지 예시

```json
{
  "v": 1,
  "command": "START",
  "session": "0123456789abcdef0123456789abcdef",
  "seq": 2,
  "ack": 1,
  "job_id": "aa000000000000000000000000000001",
  "items": [
    {"slot": "P1", "target_g": 2.0},
    {"slot": "P3", "target_g": 6.0},
    {"slot": "L1", "target_g": 10.0}
  ]
}
```

Arduino에는 슬롯과 목표 중량을 전달하고, 음식명·재료명·인분·맛 취향·AI 설명은 서버에서 관리합니다. 특정 슬롯에 특정 재료를 하드코딩하지 않습니다. 분말·액체 모두 g 단위를 사용합니다.

위 JSON은 가독성을 위해 여러 줄로 표시했습니다. 실제 전송에서는 한 줄로 보냅니다. `START`·`STOP`의 결과는 다음 `STATUS`에서 작업 ID를 대조해 확인합니다. Arduino는 마지막 작업 결과를 다음 시작 전까지 메모리에 유지합니다. 서버는 시작을 보내기 전에 SQLite에 기록하며 응답을 잃어도 시작을 재전송하지 않습니다. 재연결 후 남아 있는 작업은 정지와 결과 확인을 우선합니다.

## 5. 제조 흐름과 실패 처리

1. 재료 등록 상태와 슬롯 종류를 확인합니다.
2. AI 또는 사용자가 배합을 결정합니다.
3. 서버가 슬롯·재료명·revision·수치·중량 범위·슬롯 사용 설정과 액체 수위를 검증합니다.
4. 사용자가 재료별 목표 중량을 확인하고 최종 승인합니다.
5. 컵을 올린 상태에서 영점을 맞추고 영점 완료를 확인합니다.
6. Arduino가 슬롯을 하나씩 처리합니다. 분말과 액체의 동작 순서는 아래와 같습니다.
7. 서버가 완료·중단·오류를 구분하고 재료별 목표·실측량을 저장합니다.

```text
분말 P1~P4
  선택한 통의 ULN2003 입력에 반스텝 순서 출력 → 해당 모터 회전
  → 저울 기준으로 코일 출력 차단 → 무게 안정 후 실측 확정

액체 L1~L2
  해당 통 수위 확인 → 해당 펌프 구동 → 저울 기준으로 펌프 정지
  → 액적이 떨어지고 무게가 안정되면 실측 확정
```

74HC595에 기록하는 16비트 중 선택한 통의 4비트만 사용해 분말 모터를 하나씩 구동합니다. 반스텝 간격은 `intervalUs`, 투입 방향은 `reverse`로 설정합니다. 정지하면 코일 전류를 끊으므로, 회전을 멈췄을 때 배출이 자연히 계속되는지 실제 분말통에서 확인합니다.

- 명령·센서 메시지는 외부 입력으로 취급하고 서버·Arduino 양쪽에서 형식과 범위를 검증합니다.
- 배출 실패·센서 이상·통신 이상 시 배출을 멈추고 실패한 제조를 자동 재실행하지 않습니다.
- `STOP` 전송만으로 정지 완료로 표시하지 않습니다. 정지 확인이 없으면 통신 이상·정지 확인 불가로 표시합니다.
- 중단 시 Arduino가 스텝 모터 코일 출력과 펌프 출력을 끕니다. 이미 배출했다면 저울이 안정된 후 얻은 부분 중량을 기록합니다.
- 최종 측정값을 받지 못했다면 마지막 관측값과 최종 확정값을 구분합니다. 미수신 중량을 0g 또는 완료값으로 꾸미지 않습니다.

## 6. 장치 시험으로 정할 설정

| 설정 | 확인할 내용 |
| --- | --- |
| `POWDER_DATA`, `POWDER_CLOCK`, `POWDER_LATCH`, `POWDER_OE` | 74HC595의 데이터·클록·래치·출력 제어 핀 |
| `POWDERS[]` | P1~P4의 회전 방향 `reverse`와 반스텝 간격 `intervalUs` |
| `LIQUIDS[]` | 펌프 제어 핀·극성, 수위센서 입력 방식·핀·보정값 또는 디지털 감지 극성 |
| 로드셀 보정값 | 센서 원시값을 g으로 변환하는 기준 |
| `SLOTS[].cutoffG`, `toleranceG` | 기존 배열 형식과의 호환용으로 남아 있으며 목표 중량 판정에는 사용하지 않음 |
| 무게 안정 판정 | 측정 변화량과 유지 시간 |
| 무게 증가 없음 판정 | 배출 실패를 판단할 시간·변화량 |
| 최대 배출 시간 | 같은 재료의 대기와 추가 배출을 포함한 시간 제한 |
| 최대 중량 | 과다 배출 방지 |
| 통신 제한 시간 | 서버는 정상 응답을 받은 후 0.2초 간격으로 상태를 조회합니다. 실제 응답 시간을 재고 정지 기준을 설정합니다. |

아날로그 수위센서는 Arduino의 `AnalogReadSerial` 예제로 빈 통과 가득 찬 통의 ADC 값을 기록합니다. 구동 설정 후 `STATUS.slots.{id}.sensor_raw`에서도 액체 ADC 값 또는 디지털 `0/1`을 확인합니다. [Arduino AnalogReadSerial 예제](https://docs.arduino.cc/built-in-examples/basics/AnalogReadSerial/)

현재 서버의 재료별 0.2~100g·총 300g 제한은 입력 기준입니다. 실제 장치의 계량 정확도·최대 중량·허용 오차로 확정된 값이 아닙니다. 재료 종류와 소량 배출 시의 잔류 낙하·액적도 실측해야 합니다.

## 7. 소스에서 맡는 역할

| 소스 | 역할 |
| --- | --- |
| `hankkojip_uart.ino` | HX711 측정과 영점, 제조 단계 순서, 정지와 UART 결과 보고 |
| `powder_motion.cpp` | 슬롯별 ULN2003 반스텝 신호 생성과 74HC595 출력 차단 |
| `material_sensors.cpp` | 액체 수위 측정과 잔량 판정 |
| `board_config.h` | 핀 배선, 스텝 모터 속도·방향, 수위와 계량 보정값 |
| `uart_device.py` | Pi에서 포트를 단독으로 맡고 프레임 송수신·검증 |
| `app.py` | 승인·중복 방지, 장치 상태 반영, SQLite 제조 이력 관리 |
| `static/app.js`, `mobile/lib/main.dart` | 장치 준비·계량 승인·중단 확인·실측값 표시 |

재료명은 사용자가 등록합니다. 슬롯 재료 변경 시 기존 레시피를 현재 슬롯과 다시 검증합니다.

사용자가 재료 상태를 수정하는 동작은 실계량에서 슬롯 사용 허용 또는 중지를 뜻합니다. 서버는 슬롯 사용 설정과 중량 범위를 확인하고, 액체는 Arduino에서도 펌프 구동 직전에 수위를 확인합니다.

## 8. 연동 전에 팀에서 확인할 항목

- **슬롯–장치 연결표**에 P1~P4 모터, L1~L2 펌프·수위센서와 해당 핀을 기록합니다.
- **센서 보정·정지 기준:** 시험 결과를 바탕으로 장치 설정 작성
- **이력과 재연결:** 정상·중단·실패·정지 확인 불가가 화면과 DB에 해당 상태로 남는지 확인

### 권장 통합 검증 순서

1. 배출기 없이 Serial 상태 조회·센서값 수신 확인
2. 컵과 기준 추를 이용한 영점·로드셀 보정 확인
3. 모터·펌프 전원을 분리한 상태에서 한 슬롯씩 승인해 해당 ULN2003 입력에만 신호가 들어오는지, 중단·리셋 시 모터와 펌프 제어 신호가 꺼지는지 확인
4. 물과 분말을 한 슬롯씩 사용해 단독 배출·정지, 잔류 낙하·액적과 실측량 확인
5. 여러 재료 순차 계량 및 차이 중량 기록 확인
6. 중복 명령·재료 부족·무게 증가 없음·통신 단절·장치 재시작 시험
7. 웹·앱 승인부터 결과 저장까지 통합 확인

모의 환경 검증과 실제 하드웨어 시험 결과를 분리해 기록합니다.

## 9. 협업 담당

| 담당 | 주요 협의 내용 |
| --- | --- |
| 김용진 | 센서·장치 제어, 순차 계량, Pi–Arduino 통신, 통합 검증 |
| 김민성 | 배출부 구조·배선, 막힘·누수, 잔류 낙하·세척 구조 |
| 심재욱 | 웹·앱, Flask API, AI 검증, Serial 수신 데이터 저장·화면 반영 |
