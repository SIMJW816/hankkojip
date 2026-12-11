# Mega 2560 펌웨어

이 스케치는 기존 `hankkojip_uart`와 별도의 Arduino 프로젝트입니다. Raspberry Pi와 USB Serial(115200 baud)로 통신하고, 모터·릴레이를 하나씩 구동하며 A0·A1을 계속 읽습니다. 기존 웹·Flask 프로토콜의 `GET_STATUS`, `START`, `STOP`을 유지합니다.

P1~P4의 잔량은 육안으로 확인합니다. 배출량은 공용 컵 받침대의 로드셀로 잽니다. 분말과 액체를 한 슬롯씩 배출하고, 재료 시작 중량을 기준으로 계산한 중앙값의 최고치를 g으로 저장합니다. 보정값과 안정된 로드셀 값이 확인되면 실계량을 승인할 수 있습니다. 컵은 사용자가 직접 확인합니다.

## 배선

| 장치 | Mega 핀 |
| --- | --- |
| P1 ULN2003 IN1~4 | D22, D23, D24, D25 |
| P2 ULN2003 IN1~4 | D26, D27, D28, D29 |
| P3 ULN2003 IN1~4 | D30, D31, D32, D33 |
| P4 ULN2003 IN1~4 | D34, D35, D36, D37 |
| 정면 우측 액체통: L1 릴레이 S / 수위센서 S | D38 / A0 |
| 정면 좌측 액체통: L2 릴레이 S / 수위센서 S | D39 / A1 |
| Gravity KIT0176 SDA / SCL | D20 / D21 |
| Gravity KIT0176 VCC / GND | 5V / GND |
| Raspberry Pi | Mega USB 포트 |

P1~P4 방향은 `{true, false, true, true}`, 릴레이 ON 극성은 HIGH로 이전 단독 시험에 맞췄습니다. 수위센서 전원·출력 정격과 `S`, `+`, `−`는 실제 제품에 맞게 연결해야 합니다. 모터·펌프 전원은 실제 시동 전류를 감당해야 하며, 외부 구동 전원을 제어 입력과 함께 사용할 때 신호 기준 GND를 확인합니다. 릴레이 접점에 펌프를 연결하기 전에 전원을 끄고 COM/NO 및 극성을 확인합니다.

기본 설정은 DFRobot Gravity KIT0176입니다. 로드셀은 모듈의 `E+`, `E−`, `S+`, `S−`에 핀 표대로 연결합니다. 주소 스위치 A0·A1이 모두 0이면 `KIT0176_ADDRESS`는 `0x64`입니다. 스위치를 바꾼 경우 모듈 전원을 다시 연결하고 [board_config.h](board_config.h)의 주소를 맞춥니다. [DFRobot KIT0176 핀과 주소](https://wiki.dfrobot.com/kit0176/)

직접 연결형 HX711 모듈을 쓰는 경우 `USE_KIT0176`을 `false`로 설정하고 `HX_DOUT`과 `HX_SCK`를 배선에 맞춥니다. 모듈의 `E+`/`E−`, `A+`/`A−`에 로드셀을 연결합니다. 컵과 받침대에 가해지는 힘이 로드셀에 온전히 전달되도록 배출구와 간격을 둡니다.

여기서 L1/L2는 서버·펌웨어 슬롯 번호입니다. 기존 CAD의 좌우 명칭은 뒤에서 보는 방향과 일치합니다. 따라서 정면에서 보면 CAD L01은 오른쪽 L1, CAD L02는 왼쪽 L2에 해당합니다.

소프트웨어가 릴레이 출력 OFF로 초기화하기 전의 리셋·부팅 구간은 펌프 OFF를 보장하지 못합니다. 실물에서는 리셋과 전원 인가 시 출력 상태를 확인하고 필요한 외부 정지 회로·풀 저항을 실제 모듈에 맞춰 구성하세요.

## 컴파일과 업로드

Arduino IDE에서 `hankkojip_mega.ino`를 열고 **Arduino Mega or Mega 2560 / ATmega2560**을 선택합니다. 보드 매니저에서 **Arduino AVR Boards 1.8.8**, 라이브러리 매니저에서 **ArduinoJson 6.21.5**를 설치한 다음 컴파일·업로드합니다. `Wire.h`는 Arduino AVR Boards에 포함됩니다.

64비트 Raspberry Pi OS에서 `arduino-cli`가 없다면 Pi 터미널에서 사용자 계정에 설치합니다. [Arduino CLI 설치 안내](https://docs.arduino.cc/arduino-cli/installation)

```sh
mkdir -p "$HOME/.local/bin"
curl -fsSL https://downloads.arduino.cc/arduino-cli/arduino-cli_latest_Linux_ARM64.tar.gz \
  | tar -xzf - -C "$HOME/.local/bin" arduino-cli
export PATH="$HOME/.local/bin:$PATH"
```

프로젝트 루트에서 Arduino CLI로 코어와 라이브러리를 설치한 뒤 스케치를 컴파일합니다.

```sh
arduino-cli core update-index
arduino-cli core install arduino:avr@1.8.8
arduino-cli lib update-index
arduino-cli lib install "ArduinoJson@6.21.5"
arduino-cli compile --fqbn arduino:avr:mega firmware/hankkojip_mega
```

VS Code에서 프로젝트 루트를 열고 **C/C++: Select a Configuration...**에서 Pi는 **Linux**, macOS는 **Mac**을 선택합니다. SSH로 Pi에 접속한 VS Code에서는 Pi에 코어와 라이브러리를 설치합니다. 기본 설치 경로는 Pi의 `~/.arduino15`와 `~/Arduino/libraries`, macOS의 `~/Library/Arduino15`와 `~/Documents/Arduino/libraries`입니다. Arduino CLI에서 설치 경로를 바꿨다면 `arduino-cli config dump`의 `directories.data`와 `directories.user`에 맞춰 `.vscode/c_cpp_properties.json`의 환경 설정 경로를 조정합니다.

설치 전에 VS Code를 열었으면 **Developer: Reload Window**로 C/C++ 확장이 새 헤더 경로를 다시 읽도록 합니다.

스케치를 업로드하면 기존 시험 스케치를 대체합니다. 원래 시험 스케치의 `R`/`T` 단일 문자와 달리 이 스케치는 **줄바꿈으로 끝나는 JSON**을 사용합니다. USB Serial을 여는 동작은 Mega를 리셋할 수 있습니다. Pi에서 업로드할 때는 배출기 전원을 끄고 Flask와 시리얼 모니터를 닫은 뒤 다음을 실행합니다.

```sh
arduino-cli compile --upload --port /dev/ttyACM0 --fqbn arduino:avr:mega firmware/hankkojip_mega
```

## 로드셀 보정과 첫 계량

1. HX711을 연결하고 모터·펌프 전원을 분리한 상태에서 기본 스케치를 업로드합니다. Flask와 시리얼 모니터를 닫고 프로젝트 루트에서 아래 명령을 실행합니다. `raw`는 보정 전에도 읽을 수 있습니다.

   ```sh
   .venv/bin/python tools/mega_manual.py --port /dev/ttyACM0 status
   ```

2. 컵을 치운 빈 받침대의 안정된 `raw`와, 중량을 아는 기준 추를 올렸을 때의 안정된 `raw`를 각각 기록합니다. 같은 상태에서 여러 번 읽어 값이 안정적인지 확인합니다. 보정 전에는 `CONFIG` 상태에서도 정상적인 `raw`가 표시됩니다. `raw`가 `null`이면 KIT0176의 전원·GND·SDA·SCL과 I²C 주소를 확인합니다. 직접 연결형 HX711은 전원·GND·DOUT·SCK를 확인합니다.
3. [board_config.h](board_config.h)에 `EMPTY_PLATFORM_RAW`는 빈 받침대의 `raw`, `COUNTS_PER_G`는 `(기준 추 raw - 빈 받침대 raw) / 기준 추 중량(g)`으로 입력합니다. 계산값의 부호를 유지하고 스케치를 다시 업로드합니다.
4. Pi에서 [서버를 UART 모드로 실행](../../README.md#mega-실계량-연결)합니다. 받침대에 빈 컵을 올리고 화면의 **Arduino 계량 준비 완료**를 확인합니다. 실제 재료를 넣은 뒤 CUSTOM에서 한 슬롯으로 계량·중단·실측 저장을 먼저 확인합니다.

최대 하중, 정지 후 잔류 낙하·액적, 무게 안정 시간과 배출 시간은 `board_config.h`에서 실측에 맞춰 조정합니다. 재료별 `noFlowMs` 동안 무게가 늘지 않거나 `maxOnMs`에 도달하면 출력을 끄고 3초 고정 대기 없이 안정 중량을 확인합니다. 목표에 미달하면 같은 재료를 최대 한 번 자동 재시도하며 기준 무게는 유지합니다. 재시도에도 실패하거나 액체 부족이 감지되면 나머지 재료를 시작하지 않고 오류와 부분 실측을 기록합니다. 로드셀·통신·출력 오류는 재시도하지 않고 전체 작업을 중단합니다.

`maxOnMs`에는 한 번의 배출 시도 중 발생한 대기가 포함됩니다. 자동 재시도를 시작할 때는 해당 재료의 시간 제한이 새로 시작됩니다. 현재 슬롯 설정의 `noFlowMs=179000`, `maxOnMs=180000`은 실제 장치에서 검증되지 않은 값이며, 한 번 재시도하면 정지 대기까지 포함해 한 재료에서 6분 이상 걸릴 수 있습니다. 모터와 배출부의 발열·막힘, 정상 배출 속도를 실제로 확인하고 제한을 정해야 합니다. 시작 전과 배출 중 컵 유무를 자동 판정하지 않으므로 컵이 빠져도 배출이 계속될 수 있습니다.

준비 상태는 `READY_STABLE_BAND_G`의 무게 변동 범위로 판단합니다. 이 값은 준비 상태 표시와 시작 가능 여부에 적용되며, 영점과 정지 후의 무게 안정 판정은 `STABLE_BAND_G`를 사용합니다. 두 범위는 실제 장치에서 확인한 뒤 조정합니다.

컵을 올린 상태로 안정된 원시 수신값 3개의 중앙값을 시작 영점으로 기록합니다. 재료별로 최근 수신값 3개의 중앙값과 시작 원시값의 차이를 g으로 환산하고, 이전에 기록한 값보다 높은 경우에만 해당 재료의 누적 중량을 갱신합니다. 이 최고값이 목표 이상이면 출력을 끄고 `STEP_SETTLE_MS`(3000ms) 이상 기다린 뒤 안정된 원시값을 다음 재료의 기준으로 삼습니다. 정지 후 중량이 내려가더라도 결과에는 최고 중앙값을 기록하고 다음 재료로 진행합니다. 다음 재료의 최고값은 0부터 시작하며 진행 화면은 완료된 재료의 최고값과 현재 재료의 최고값을 합산합니다. 목표 초과는 오류가 아니라 화면의 안내로 표시합니다. 기존 `cutoffG`와 `toleranceG`는 목표 판정에 사용하지 않습니다.

중앙값도 연속된 튐의 영향을 받습니다. 한 번 높게 나온 값은 내려가지 않으므로 실제 배출량보다 높게 표시·기록되거나 목표에 미달했는데 다음 재료가 시작될 수 있습니다. 실제 0.2g 계량은 보장되지 않습니다. 보드 설정의 `STABLE_BAND_G`, `STABLE_MS`를 포함한 보정·안정 판정 값과 실제 센서 해상도, 모터 진동 및 잔류 낙하량을 실물에서 확인해야 합니다.

현재 `LIQUIDS[]`는 A0·A1을 `Analog` 모드로 설정하며 `emptyRaw=0`, `fullRaw=700`, `minPercent=15`를 사용합니다. 이 값이 실제 센서의 빈 통·가득 찬 통과 일치하는지 확인해야 합니다. `AnalogRaw`로 설정하면 원시값만 보고하고 자동 수위 판정은 하지 않으므로 사용자가 액체와 펌프 흡입구를 직접 확인합니다. 활성화한 수위 판정은 로드셀 계량과 함께 재료 부족을 확인합니다.

## USB 단독 시험

프로젝트 루트에서 `pip install -r requirements.txt`로 Pi 의존성을 설치합니다. 이 시험 도구를 쓸 때는 **Flask 서버와 다른 시리얼 모니터를 중지**해야 합니다. 한 번에 한 프로세스만 포트를 사용합니다. `/dev/ttyACM0`은 예시이므로 실제 Pi에서 확인하세요.

`Could not exclusively lock port`가 나오면 `fuser -v /dev/ttyACM0`으로 점유 프로세스를 확인합니다. Flask를 실행한 채 연결 상태를 보려면 단독 시험 대신 `/api/state`의 `device.connected`를 확인합니다.

```sh
python tools/mega_manual.py --port /dev/ttyACM0 status
python tools/mega_manual.py --port /dev/ttyACM0 run P1 1000
python tools/mega_manual.py --port /dev/ttyACM0 run L1 1000
```

슬롯은 P1~P4, L1~L2이며 시간은 1~1,000,000ms입니다. 시간 시험은 수위 부족을 자동 판단하지 않으므로 펌프는 재료와 동작 조건을 먼저 직접 확인해야 합니다. 도구는 한 슬롯만 시작하고 0.2초마다 상태를 확인합니다. Ctrl+C 시 정지를 요청하고, 상태 확인 통신이 끊기면 Mega가 2초 뒤 출력을 끕니다. 리셋 순간이나 물리 배선 이상까지 소프트웨어만으로 보장하지 않습니다.

`GET_STATUS`는 로드셀 `raw`와 수위 `level_raw: [L1(A0)값, L2(A1)값]`을 보고합니다. 계량 영점이 확정되면 `job.tare_g`에 시작 컵 무게(g)가 들어갑니다. `MANUAL_START`는 `job_id`, `slot`, `duration_ms`를 사용하고 `STOP`은 동일한 `job_id`를 사용합니다. 두 명령은 기존 상태 조회·세션·순번·응답 확인 규칙을 공유합니다. 중량 `START`와 수동 동작은 동시에 실행되지 않습니다.

Flask는 USB 포트를 열고 Mega 부팅을 기다린 뒤 상태를 조회합니다. `/api/state`의 `device.connected`는 연결 여부, `device.ready`는 계량 준비 여부를 뜻합니다. 같은 응답에서 `device.scale_raw`와 `device.level_raw`를 조회할 수 있습니다. 서버가 진행 중인 외부 단독 시험을 발견하면 정지를 요청합니다.

부팅 이후에도 `UART 상태 응답 시간 초과`가 계속되면 Flask와 시리얼 모니터를 닫고 Pi 터미널에서 상태만 조회합니다.

```sh
.venv/bin/python tools/mega_manual.py --port /dev/ttyACM0 status
```

포트는 열리지만 단독 시험에서도 응답이 없으면 Mega에 `hankkojip_mega.ino`가 올라가 있는지 확인합니다. 기존 `R`/`T` 시험 스케치는 `GET_STATUS`에 응답하지 않습니다.

## 검증

Mega 기계어 시뮬레이션은 기본적으로 `python3`와 KIT0176 I²C 응답을 사용합니다. 다른 Python 실행 파일은 `PYTHON`으로 지정합니다. 직접 연결형 HX711은 별도 빌드에서 `USE_KIT0176=false`와 D20·D21을 설정하고 실행 인자에 `direct`를 추가해 시험합니다. Flask와 웹 검증 명령은 프로젝트 루트에서 실행합니다. [검증 절차](../../README.md#검증)

시뮬레이션은 실제 보정값을 바꾸지 않도록 별도 스케치 복사본으로 빌드합니다. 단독 시험과 미보정 시험은 복사본의 `COUNTS_PER_G=0`으로 실행합니다. 실계량 시험은 `EMPTY_PLATFORM_RAW=0`, `COUNTS_PER_G=1000`, `CUP_MAX_G=150`(총 중량 상한 계산용), `STABLE_BAND_G=0.15`, `STABLE_MS=400`, `SETTLE_TIMEOUT_MS=2500`과 각 슬롯의 `{true, 0.2, 30, 0, 0.7, 0.2, 1200, 5000}` 설정을 사용합니다. 액체 센서는 `AnalogRaw`로 설정합니다.

```sh
arduino-cli compile --fqbn arduino:avr:mega --build-path /tmp/hankkojip-mega-build /tmp/hankkojip_mega
npm install --prefix /tmp/hankkojip-test avr8js@0.21.1
NODE_PATH=/tmp/hankkojip-test/node_modules node tests/mega_avr_sim.cjs /tmp/hankkojip-mega-build/hankkojip_mega.ino.hex uncalibrated
```

위 실계량 시험 설정으로 빌드한 뒤에는 마지막 명령의 `uncalibrated`를 `enabled`, `small`, `retry`로 바꿔 각각 전체 제조·소량 및 목표 초과·목표 재확인 및 재시도를 검증합니다.

가상 UART·ADC·GPIO는 실제 하드웨어가 아닙니다. 실제 Pi–Mega USB, 모터 부하, 펌프 전원, 수위와 누수, 전체 앱 연결은 별도 확인이 필요합니다.
