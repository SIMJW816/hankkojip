# 한꼬집 · 스마트 양념 스튜디오

지능형 IoT 설계 8조의 스마트 양념 자동 계량 시스템을 위한 반응형 웹 앱입니다.

**Mega 2560 구성:** P1~P4는 ULN2003으로, L1·L2는 릴레이로 구동합니다. Pi에는 USB로 연결하고, 공용 컵 받침대의 로드셀은 HX711을 통해 Mega에 연결합니다. HX711 배선과 실계량 보정은 [Mega 연동 안내](firmware/hankkojip_mega/README.md)를 따릅니다.



https://github.com/user-attachments/assets/0fa847b0-221f-45d4-9706-4a0356dfb978



## 현재 구현

- 대시보드: 재료 슬롯, 저장한 레시피 수, 계량 횟수와 최근 이력
- 재료 관리: 분말 P1~P4는 잔량을 육안으로 확인하고 사용 여부를 설정합니다. 액체 L1~L2는 보정된 수위 센서가 있으면 잔량을 표시합니다.
- CUSTOM 배합: 재료별 중량 직접 입력과 화살표로 1g씩 조정, 인분·이름 설정, 배합 미리보기
- AI 화면: 자유 대화, 음식 추천, 후속 배합 수정과 **실제 AI 배합** 생성·서버 검증
- 내 레시피: 저장·검색·수정·삭제·즐겨찾기
- 계량: 최종 승인, 재료별 진행 표시, 중복 실행 방지, 중단과 결과 저장
- 제조 이력: 재료별 목표와 계량값 비교, 완료된 배합의 양념장 총 무게 확인

**기본값은 모의 계량입니다.** 실제 계량은 보정한 로드셀로 배출 전후 무게 차이를 측정합니다. CUSTOM과 AI 배합은 사용자가 검토하고 승인한 뒤 계량합니다. [Mega 안내](firmware/hankkojip_mega/README.md) · [기존 Uno 안내](HARDWARE_INTEGRATION.md)

새 데이터베이스의 분말 재료는 P1 설탕, P2 후추, P3 소금, P4 고춧가루로 시작합니다. 재료 관리에서 슬롯별 재료 이름을 바꿀 수 있습니다. 분말·액체 유형은 슬롯에 고정하며, 액체도 g을 사용합니다. 데이터는 `data/demo.sqlite3`에 보관되고 서버를 재시작해도 유지됩니다. SQLite는 로컬 개발용이며 계획서의 MariaDB 연동은 후속 작업입니다.

## 실행

Python 3.10 이상을 사용합니다.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python app.py
```

서버 컴퓨터의 브라우저에서 **http://127.0.0.1:8001**을 엽니다. 별도의 Node 설치·프런트엔드 빌드가 필요하지 않습니다. 아이폰과 서버를 같은 내부망에 연결하면 아이폰 앱과 브라우저도 같은 서버를 사용합니다. 앱의 기본 주소는 **http://192.168.0.146:8001**입니다. 이 주소의 IP가 서버 컴퓨터의 실제 내부망 IP인지 확인하세요. IP가 바뀌면 앱의 서버 주소도 바꿔야 합니다.

서버는 기본적으로 `0.0.0.0:8001`에서 접속을 받습니다. 모든 네트워크 인터페이스에 열리며 사용자 인증이 없으므로 신뢰할 수 있는 시험망에서 사용하고 인터넷에 포트를 공개하지 마세요. 서버 컴퓨터에서만 사용하려면 `HOST=127.0.0.1 .venv/bin/python app.py`로 실행합니다.

포트 변경 예:

```sh
PORT=5050 .venv/bin/python app.py
```

`DATABASE_PATH` 환경변수로 다른 SQLite 파일 경로를 지정할 수 있습니다. 비밀정보를 담은 환경 파일과 로컬 DB는 Git 추적에서 제외합니다.

### Mega 실계량 연결

1. Gravity KIT0176의 SDA를 D20에, SCL을 D21에 연결합니다. 스케치를 올려 빈 받침대와 기준 추의 원시값을 읽고 `EMPTY_PLATFORM_RAW`, `COUNTS_PER_G`를 입력한 뒤 Mega에 다시 업로드합니다. [배선과 보정 순서](firmware/hankkojip_mega/README.md#로드셀-보정과-첫-계량)
2. Pi에 Mega를 USB로 연결하고 `.env`에 `DEVICE_MODE=uart`, `UART_PORT=/dev/ttyACM0`(실제 포트), `UART_BAUD=115200`을 설정합니다. 시리얼 모니터를 닫은 뒤 Flask를 시작합니다.
3. 빈 컵을 올리고 재료 잔량을 확인합니다. 화면에 **Arduino 계량 준비 완료**가 표시되면 배합의 목표 중량을 검토하고 승인합니다. 최대 중량과 정지 기준은 장치 시험에 맞춰 조정합니다.

실계량 제어 권한은 서버에 접속할 수 있는 기기에 있으므로 내부 시험망에서 사용합니다. 특정 네트워크 인터페이스에서만 접속을 받으려면 `HOST`를 해당 내부망 IP로 지정합니다.

## 사용 순서

1. 재료 관리에서 슬롯 이름과 재료 상태를 확인합니다.
2. CUSTOM에서 중량을 입력하거나 AI와 대화해 음식과 양념 배합을 제안받습니다.
3. 배합을 레시피로 저장하거나 계량을 선택합니다.
4. 실제 장치에서는 빈 컵을 놓고 재료 잔량을 확인합니다. 확인창에서 목표 중량과 모드를 검토한 뒤 승인합니다.
5. 진행 상태와 제조 이력을 확인합니다. 계량 도중 중단할 수도 있습니다.

기준 인분을 변경해도 CUSTOM 중량은 자동으로 배수 조정하지 않습니다. 슬롯의 재료가 바뀌면 이전 레시피는 검증에서 거부됩니다. CUSTOM에서 현재 재료와 중량을 확인하고 다시 저장해야 합니다.

## 구조

```text
app.py                Flask API, 서버 검증, 제조 작업과 SQLite 저장
uart_device.py        UART 상태 메시지 검증과 Arduino 통신
firmware/             Mega 직접 구동과 기존 Uno 계량 스케치
static/index.html     앱 레이아웃
static/style.css      데스크톱·태블릿·모바일 스타일
static/app.js         화면 전환, 입력, API 연동과 상태 조회
requirements.txt      서버 의존성
AGENTS.md             프로젝트 개발 지침
tests/                데모 API와 가상 Arduino 제조 테스트
```

## API 계약

요청·응답은 JSON입니다. 실패 응답은 `{"error": "설명"}` 형태입니다. 잘못된 입력은 400, 없는 자원은 404, 진행 중 작업 충돌은 409입니다.

| 메서드 | 주소 | 기능 |
| --- | --- | --- |
| GET | `/api/state` | 슬롯, 레시피, 제조 작업과 장치 상태 조회 |
| PUT | `/api/slots/{id}` | 재료 이름·유무 상태 변경 |
| POST | `/api/suggestions` | 등록 재료 기반 AI 배합 요청 |
| POST | `/api/ai/chat` | 음식 추천과 양념 배합을 위한 AI 대화 |
| POST | `/api/recipes` | 레시피 저장 |
| PUT | `/api/recipes/{id}` | 레시피 수정·즐겨찾기 변경 |
| PATCH | `/api/recipes/{id}/favorite` | `{"favorite": true/false}`로 즐겨찾기만 변경 |
| DELETE | `/api/recipes/{id}` | 레시피 삭제 |
| POST | `/api/jobs` | 승인한 모의 또는 실제 계량 요청 |
| POST | `/api/jobs/{id}/stop` | 진행 중 작업 중단 |
| DELETE | `/api/jobs/{id}` | 종료된 제조 이력 삭제 |
| POST | `/api/jobs/{id}/recipe` | 종료된 이력의 목표 배합을 새 레시피로 저장 |

레시피 요청 예:

```json
{
  "name": "나만의 양념",
  "servings": 2,
  "mode": "CUSTOM",
  "favorite": false,
  "items": [
    {"slot": "P3", "name": "소금", "kind": "powder", "revision": 1, "grams": 1.5}
  ]
}
```

`name`, `kind`, `revision`은 `/api/state`의 현재 슬롯 정보와 일치해야 합니다. 재료명을 변경하면 revision이 증가해 같은 이름으로 되돌려도 과거 레시피를 자동 재실행하지 않습니다. 레시피 모드는 `CUSTOM`, 실제 생성 결과인 `AI`, 기존 고정 예시인 `DEMO`입니다.

제조 요청은 `{"approved": true, "request_key": "고유 요청 키", "recipe": {...}}` 형식입니다. 같은 요청 키를 재전송하면 기존 작업을 반환하며 다시 실행하지 않습니다. 다른 키로 동시에 요청하면 진행 중인 작업이 끝나기 전에는 거부합니다. UI는 승인창마다 키를 생성하고 전송 재시도 시 유지합니다.

AI·CUSTOM 제조에서는 분말을 먼저 배출하고 액체를 배출합니다. 각 종류에서는 목표 중량이 작은 재료부터 처리하며, 같은 중량이면 기존 재료 순서를 유지합니다. 서버가 실제 계량과 모의 계량 모두에 이 순서를 적용합니다.

Mega 실계량은 빈 컵을 올린 상태의 안정 중량을 시작 영점으로 기록합니다. 재료별로 최근 수신값 3개의 중앙값과 시작 무게의 차이를 구하고, 지금까지 계산된 차이의 최고값만 누적 중량으로 유지합니다. 그 최고값이 목표 이상이면 출력을 끄고 3초 이상 기다린 뒤 안정 중량을 다음 재료의 기준으로 사용합니다. 결과에도 재료별 최고값을 기록하므로 정지 후 측정값이 목표보다 낮더라도 최고값을 기준으로 다음 재료가 시작될 수 있습니다. 목표를 넘긴 경우에는 오류 대신 안내 문구를 표시합니다. 중단 명령과 통신·로드셀 오류는 대기 중에도 즉시 처리합니다. 0g은 미사용이며 0g 초과 0.2g 미만 목표는 0.2g으로 조정합니다. 저장이나 승인 전에 조정된 중량을 확인할 수 있습니다. 기존 Uno 펌웨어는 [별도 연동 안내](HARDWARE_INTEGRATION.md)를 따릅니다.

실계량 요청에는 `"device_mode": "uart"`를 추가합니다. 시작·중단·슬롯 수정에 제어 키 입력이 필요하지 않습니다. 장치가 준비되지 않으면 503을 반환합니다. 시작 응답의 `starting`은 요청이 기록되었다는 뜻이며, 진행 상태는 `/api/state`에서 확인합니다. 실제 계량의 `items[].actual`은 Arduino에서 확정값을 받기 전까지 `null`입니다.

장치가 시작 컵 무게를 보고하면 제조 작업에 `tare_g`가 기록됩니다. 진행 화면의 재료 누적 무게는 컵을 제외하며, 서버가 완료된 재료별 중앙값 최고치와 현재 재료의 중앙값 최고치(`live_g`)를 합산합니다. 재료별 최고치는 센서값이 내려가도 유지되며, 중단·오류 시에도 센서값이 유효하면 부분 결과로 기록할 수 있습니다. 모의 계량에서는 재료별 모의 계량값을 합산합니다.

Mega 실계량에서 `noFlowMs` 또는 `maxOnMs`에 도달하고 목표에 미달하면 출력을 끄고 3초 고정 대기 없이 안정 중량을 확인한 뒤 같은 재료를 한 번 자동 재시도합니다. 같은 시도 안의 추가 배출에서는 `maxOnMs`가 초기화되지 않지만, 실패 후 자동 재시도에서는 제한 시간이 새로 시작됩니다. 재시도 후에도 실패하거나 액체 부족이 감지되면 나머지 재료는 시작하지 않고 전체 작업을 오류로 기록합니다. 로드셀, 통신, 출력 오류와 장치 최대 중량 초과는 자동 재시도하지 않고 전체 작업을 중단합니다. 컵 유무는 자동 판정하지 않으므로 사용자가 시작 전과 배출 중에 확인해야 합니다. `done`은 해당 재료의 처리 종료를 뜻하며, `items[].error_code`가 있으면 해당 재료에 문제가 있었다는 뜻입니다. 실제 계량 정확도와 현재 시간·안정 설정은 장치 시험으로 검증해야 합니다.

기존 시간 구동 API는 `UART_CONTROL_TOKEN`을 설정한 연동용으로 유지합니다. 해당 API에만 `X-UART-Control-Token`을 보냅니다. `POST /api/jobs/timed`는 `approved: true`, `request_key`, `slot`, `revision`, `duration_ms`를 받고, 시간 한도는 1~1,000,000ms입니다. `device.timed_ready`와 `device.timed_job`에 상태를 반환합니다. 해당 작업의 중단은 `POST /api/jobs/<id>/stop`으로 요청합니다.

육안 확인 배합은 `POST /api/jobs/timed`에 `approved: true`, `request_key`와 순서대로 `[{slot, revision}, …]`를 담은 `visual_slots`를 보냅니다. `POST /api/jobs/<id>/visual-step`의 `action: "finish"`는 현재 모터나 펌프를 멈추고, `action: "next"`는 Arduino 정지가 확인된 뒤 다음 슬롯을 시작합니다. 두 요청 모두 현재 `visual_index`를 `index`로 전달합니다. 전체 중단에는 같은 정지 API를 사용합니다.

UART 모드의 `/api/state`에서 `device.scale_raw`는 보정용 로드셀 원시값입니다. 슬롯별 `has_level_sensor`, `material_present`, `remaining_pct`는 재료 잔량 상태입니다. Mega의 분말과 `AnalogRaw` 모드 액체는 `has_level_sensor=false`, `material_present=null`로 보고하고 로드셀의 무게 증가로 실제 배출을 확인합니다. 액체의 수위 판정을 사용하는 `Analog` 또는 디지털 설정은 실제 센서에 맞게 확인해야 합니다.

배합 입력 범위는 인분 1~20, 재료별 0.2~100g, 총 300g 이하입니다. UART 모드에서는 Arduino가 보고한 중량 한계와 보정된 액체 수위를 추가로 확인합니다. 데모는 재료별 2.5초 동안 모의 배출한 뒤 3초를 기다립니다. 서버는 **단일 프로세스**에서 실행합니다.

## 검증

```sh
.venv/bin/python -m unittest discover -s tests -v
node --input-type=module --check < static/app.js
```

테스트는 임시 DB, 가상 Arduino 포트와 모의 AI 응답을 사용합니다. 기존 레시피와 데모 흐름, UART 승인, 중복 실행 차단, 실측 저장, 정지 응답 지연, 통신 단절과 재시작 복구를 확인합니다. [Mega 빌드 및 계량 시험](firmware/hankkojip_mega/README.md#검증)

## 남은 연동

- AI 배합·음식 추천 품질 평가
- MariaDB 스키마·접속 설정과 저장 계층 전환
- 실제 장치 배선과 보정, 중량 한계·오차·시간 제한 검증
- 외부 배포가 필요할 경우 사용자 인증·접근 범위와 운영 서버 구성

## Flutter 모바일 앱

`mobile/`의 iPhone·Android 공용 Flutter 앱은 웹과 같은 Flask API와 SQLite 데이터를 사용합니다. 재료 관리, CUSTOM·AI 배합, 레시피 저장, 제조 승인과 중단, 모의·실계량 이력을 제공합니다.

[iPhone 시연 및 Android 실행 방법](mobile/README.md)을 참고하세요. 앱의 기본 서버 주소가 실제 Pi 주소와 다르면 앱의 서버 연결 화면이나 빌드 설정에서 변경합니다.

웹 제조 이력과 앱 계량·이력에서 완료·중단된 이력을 삭제하거나 내 레시피로 저장할 수 있습니다. 저장 시 이름·인분·모드·목표 중량을 복사하고 현재 슬롯 정보를 재검증합니다. 슬롯이 바뀌면 저장이 거부됩니다. 진행 중 작업은 두 동작 모두 409, 없는/삭제된 이력은 404를 반환합니다. 삭제는 목록에서 숨기는 방식이며 중복 제조 방지를 위한 원본 작업·요청 키는 DB에 유지합니다. 저장된 레시피는 이력 삭제와 무관하게 유지됩니다.

즐겨찾기 전용 API는 슬롯이 바뀐 과거 레시피에도 사용할 수 있으며 저장된 배합은 변경하지 않습니다. 배합 수정·제조 시에는 현재 슬롯과의 일치를 계속 검증합니다. 웹 내 레시피의 별 버튼으로 등록·해제하고, `즐겨찾기만 보기` 버튼으로 목록을 필터링합니다.


## AI API 설정

추가 의존성은 공식 Python `openai` SDK와 `.env` 로딩용 `python-dotenv`입니다. 서버와 같은 Python 환경에서 설치하세요.

```sh
.venv/bin/python -m pip install -r requirements.txt
# 프로젝트 루트 .env를 편집해 OPENAI_API_KEY에 실제 키를 입력하세요.
# .env가 없는 새 설치에서는: cp .env.example .env
.venv/bin/python app.py
```

`OPENAI_MODEL`은 Responses API와 Structured Outputs를 지원하고 해당 계정에서 접근 가능한 모델 ID로 바꿉니다. 계획서의 후보 이름을 검증된 API ID로 사용하지 않습니다. 설정 변경 후 기존 서버를 재시작하세요. 서버는 실행 위치와 관계없이 프로젝트 루트의 `.env`에서 키·모델을 자동으로 읽습니다. 같은 이름의 터미널 환경변수가 있으면 환경변수가 우선합니다. 기존 값을 없애고 파일 설정을 사용하려면 `unset OPENAI_API_KEY OPENAI_MODEL`을 실행한 뒤 서버를 시작하세요. `.env`는 Git에서 제외되며 예제 파일에는 실제 키를 넣지 않습니다. 웹·앱에 키를 넣지 않습니다. 앱은 동일 서버 주소에 연결합니다.

- `POST /api/suggestions`: `{dish, servings, taste}`. 인분은 정수 1~20, 취향은 `balanced` / `less-salt` / `spicy`.
- `/api/suggestions` 성공: `{recipe, notice, missing}`. 생성이 어려우면 HTTP 200과 `recipe: null`, 이유/추가 질문을 반환합니다. 이 API는 앱의 직접 배합 화면에서 계속 사용합니다.
- `POST /api/ai/chat`: `{message, history, current_recipe}`. 메시지는 1~500자, 대화 내역은 최근 12개·총 6000자까지의 `{role: "user" | "assistant", content: "..."}`이며 `current_recipe`는 이전에 제안된 배합 또는 `null`입니다. 성공 응답은 `{message, foods, recipe, missing}`입니다. `foods`는 선택 가능한 음식 이름 목록이며, 질문·음식 추천 등 배합이 없는 응답은 `recipe: null`입니다.
- 대화 내역과 현재 배합은 웹·앱 각각의 메모리에서 관리하고 요청 시 전송합니다. 탭을 오가도 유지되지만 웹 새로고침·앱 종료 또는 새 대화 시 초기화되며, 기기 간 동기화되지 않습니다. 대화 내용은 답변 생성에 필요한 범위에서 OpenAI API에 전달됩니다.
- 대화 중 재료가 바뀌거나 부족해 이전 배합을 사용할 수 없으면 409를 반환합니다. 현재 재료를 확인하고 새 대화를 시작하세요. 서버는 AI의 숫자와 슬롯, 사용자 대화 및 이전 배합을 신뢰하지 않고 다시 검증합니다. 음식 추천에는 등록 양념이 없어도 되며 고기·채소 등 일반 식재료 보유 여부는 사용자가 대화에서 알려줍니다.
- 설정/패키지 누락 503, 동시 요청/호출 제한 429, 슬롯 변경 409, 잘못된 AI 응답/연결 실패 502, AI 시간 초과 504. 오류 형식은 `{error: "사용자 안내"}`이며 외부 오류 원문이나 키는 노출하지 않습니다.
- `/api/state`의 `ai.configured`는 키·모델 설정 여부이며 실제 접속 성공을 뜻하지 않습니다.
- AI는 슬롯·중량을 제안하고 서버는 당시 DB의 재료명·종류·revision을 결합합니다. 응답 후 슬롯 변경, 중복, 미등록/보충 필요 재료, 중량 범위를 검증합니다. 기존 승인·중복 제조 방지 규칙은 유지합니다.
- 한 서버 프로세스당 동시 AI 요청 1개, SDK 자동 재시도 없음, 네트워크 타임아웃 30초, 최대 출력 1800토큰, `store=False`. API 호출에는 사용 요금이 발생할 수 있습니다. 현재 동시 요청 제한은 다중 프로세스 전체에 대한 사용량 제한이 아닙니다.
- 공식 문서: [Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs), [인증](https://developers.openai.com/api/reference/overview).

검증: `python -m unittest discover -s tests -v`는 외부 API를 모의 응답으로 대체합니다. 실제 키로 응답 품질·계정 접근·요금 설정을 확인하는 통합 시험은 별도입니다.
