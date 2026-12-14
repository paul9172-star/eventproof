<p align="center">
  <img src="docs/images/overview-ko.png" alt="EventProof — 기획자의 이벤트 택소노미와 실제 클릭 패킷을 대조해 계측 결함을 PR에서 차단합니다" width="100%">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/eventproof"><img alt="npm eventproof@0.1.0" src="https://img.shields.io/npm/v/eventproof?label=npm%20eventproof&color=CB3837&logo=npm&logoColor=white"></a>
  <img alt="Node.js 20+" src="https://img.shields.io/badge/Node.js-20%2B-339933?logo=nodedotjs&logoColor=white">
  <img alt="TypeScript strict" src="https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white">
  <img alt="tests 90 passed" src="https://img.shields.io/badge/tests-90%20passed-047857">
  <img alt="Playwright" src="https://img.shields.io/badge/Playwright-1.49-2EAD33?logo=playwright&logoColor=white">
</p>

> [!NOTE]
> **누구나 설치 없이 바로 실행하고 자기 저장소에 붙여 쓰는 오픈소스 계측 QA 도구입니다.** `npx eventproof record <URL>` 한 줄이면 실제 클릭을 따라가며 `.eventproof.yaml` 초안을 자동으로 뽑아 주고, `npx eventproof run`으로 패킷을 검증해 **단일 HTML 리포트**까지 만들어 줍니다 — 회원가입·유료 API 키·LLM 과금은 필요 없습니다. GitHub Actions(`uses: paul9172-star/eventproof@v0`)에 몇 줄만 추가하면 PR마다 계측 결함을 자동으로 잡아 줍니다. *(모든 캡처는 테스트 중 가로채며 실제 애널리틱스 서버로 전송하지 않습니다.)*

**코드를 읽지 않고 패킷을 읽습니다.** 기획자가 쓴 이벤트 택소노미(YAML)와, 헤드리스 브라우저가 실제로 버튼을 눌렀을 때 날아간 HTTP 패킷을 대조해서 "안 날아갔음 / 값이 틀림 / 두 번 날아갔음"을 근거와 함께 돌려주는 계측 QA CLI입니다. `track('purchase')`가 코드에 예쁘게 있는지가 아니라, `g/collect?...&en=purchase&ep.value=24%2C000%EC%9B%90`이 실제로 나갔는지를 봅니다.

AI 코드 리뷰·정적 분석이 원리적으로 못 보는 층(런타임 DOM, 비동기 값, 중복 발사, SDK 직렬화 결과)을 결정론 규칙으로 판정합니다. LLM은 판정에 쓰이지 않습니다. **검사 범위**는 택소노미에 정의되고 시나리오가 실제로 지나간 경로라서, 커버리지와 미도달 이벤트 목록을 리포트에 항상 찍어 어디까지 검사했는지를 명시합니다.

배포 전(PR 단계) 데이터 계측을 맡는 3부작의 마지막 조각입니다 — **Screenpin**(개발 후 화면 QA) · **EventProof**(배포 전 데이터 계측) · **Marginproof**(출시 후 원가). "화면이 안 깨졌는지 → 데이터가 제대로 쌓이는지 → 그게 돈을 남기는지."

<p align="center"><sub>

<a href="#빠른-시작">빠른 시작</a> · <a href="#ci에-붙이기">CI 연동</a> · <a href="#판정-코드">판정 코드</a> · <a href="#검증-완료">검증 완료</a> · <a href="#지원-범위와-동작-방식">지원 범위</a> · <a href="#문서">문서</a>

</sub></p>

<p align="center">
  <img src="docs/images/pr-comment.png" alt="PR sticky 코멘트 — 통과했을 때와 신규 결함이 있을 때" width="100%">
  <br><sub>PR sticky 코멘트 — 코멘트 하나를 계속 갱신합니다. 통과하면 ✅로 바뀌고, 신규 결함이 있으면 ❌와 결함 표(원본 패킷은 접어서)를 남기고 머지를 막습니다.</sub>
</p>

<p align="center">
  <img src="docs/images/html-report.png" alt="HTML 리포트 — E010 클릭 차단 판정과 커버리지" width="100%">
  <br><sub>HTML 리포트 — 결함마다 사실·기대·다음 조치와 커버리지·미도달 이벤트를 담습니다. 클릭이 막힌 경우 그 시점 스크린샷도 붙습니다(외부 요청 0, 화면의 모든 글자는 기본적으로 흐리게 촬영).</sub>
</p>

## 빠른 시작

이미 npm에 올라가 있어 설정 파일 하나만 있으면 바로 돌려 볼 수 있습니다.

```bash
npx eventproof run --config .eventproof.yaml     # npm eventproof@0.1.0
```

`.eventproof.yaml` 형식은 [examples/demo-shop.eventproof.yaml](examples/demo-shop.eventproof.yaml)을 참고하세요. 택소노미(`events`)와 시나리오(어떤 페이지에서 무엇을 클릭할지)만 적으면 됩니다.

저장소를 클론해 demo-shop으로 자체 검증하려면:

```bash
git clone https://github.com/paul9172-star/eventproof.git
cd eventproof
npm install
npx playwright install chromium        # 또는 EVENTPROOF_CHROMIUM=/path/to/chrome
npm run demo:serve                     # 터미널 1: demo-shop (127.0.0.1:4173)
npm run demo                           # 터미널 2: 버그 5종 검출 + HTML/JSON 리포트
npm test                               # 단위 + 실 SDK 픽스처 + E2E, 90개
```

데모는 설치·API 키·가입 없이 로컬에서 끝납니다. 캡처한 요청은 가로채 204로 응답하므로 **실제 애널리틱스 벤더로 데이터가 나가지 않습니다.**

**코딩 AI로 바로 붙이기** — Cursor·Claude Code에 아래를 그대로 붙여넣으면 설정과 CI까지 끝납니다.

1. **택소노미 초안** — "이 저장소에서 GA4(또는 Amplitude/Mixpanel/Meta Pixel) 이벤트를 발사하는 코드를 찾아 `.eventproof.yaml`로 정리하고, 핵심 구매·가입 흐름 시나리오를 [examples/demo-shop.eventproof.yaml](examples/demo-shop.eventproof.yaml) 형식으로 작성해줘."
2. **Action 연결** — "PR마다 위 YAML로 계측을 검증하도록 `.github/workflows/eventproof.yml`에 `paul9172-star/eventproof@v0` 스텝을 넣고 `base-url`만 프리뷰 URL로 맞춰줘."
3. **로컬 1회 확인** — `npx eventproof run --config .eventproof.yaml`로 먼저 돌려 결함 0건을 확인한 뒤 PR을 열어 sticky 코멘트를 확인합니다.

## 스크린샷 개인정보 처리

클릭 차단(`E010`) 스크린샷은 기본적으로 화면의 모든 글자를 흐리게 찍습니다(`blur-text`). 입력 필드 값뿐 아니라 이름·주소 같은 일반 글자와 이미지 속 글자까지 읽을 수 없게 하고, 클릭을 가린 요소의 위치·모양은 그대로 남습니다. 마스킹 주입에 실패하면 개인정보가 남을 수 있어 촬영 자체를 생략합니다(fail-closed).

```yaml
report:
  screenshot: blur-text            # 기본값. inputs면 입력 칸만 가리고, off면 촬영하지 않음
  screenshot_mask: [".user-card"]  # 추가로 덮을 요소 선택자 (선택)
```

원래 화면이 필요하면 `report.screenshot: inputs`로 되돌리세요. 스크린샷 자체를 남기지 않으려면 `off`로 두면 `covering` 선택자 설명만 리포트에 남습니다. 변경 배경과 호환성은 [`docs/SPEC-CHANGES.md`](docs/SPEC-CHANGES.md)에 기록해 두었습니다.

## 검출 결과 예시 (실측)

demo-shop에 의도적으로 심은 버그 5종을 각각 다른 코드로 잡습니다.

```
◆ EventProof  ga4 · http://127.0.0.1:4173 · 6.0s

시나리오
  ❌ checkout-blocked  (3.8s)  결함 1 (E010)
  ❌ checkout-success  (1.1s)  결함 3 (E201, E200, W400)
  ❌ cart-open         (0.8s)  결함 1 (E300)

결함 5건 (info 0건)
  ❌ E010    ·  checkout-blocked  [실행/UI 차단 — 데이터 결함 아님]
     사실: 다른 요소에 가려 클릭 불가: '[data-testid=pay-button]'의 약 100%를
           div.cookie-banner이(가) 덮고 있어 클릭이 닿지 않았습니다
     스크린샷: eventproof-artifacts/checkout-blocked-step0-blocked.png
     다음: 트래킹 코드 누락이 아닙니다. 가리는 요소의 position/z-index/높이를 먼저 확인하세요.
  ❌ E201  purchase  ·  checkout-success
     사실: 'value' 타입 불일치: 기대 number ≠ 실제 string("24,000원") — ep.value(문자열 파라미터)로 나갔습니다
     다음: 숫자를 문자열로 넘겼습니다. SDK 호출부에서 Number() 변환 또는 금액 포맷터 제거를 확인하세요.
  ❌ E200  purchase  ·  checkout-success
     사실: 필수 파라미터 'currency'이(가) 패킷에 없습니다
  ⚠️ E300  cart_view  ·  cart-open
     사실: 'cart_view'이(가) 2회 발사됐습니다 (허용 1회)
  ⚠️ W400  purchase_done  ·  checkout-success
     사실: 택소노미에 없는 이벤트 'purchase_done'이(가) 1회 발사됐습니다

커버리지  2/4 (50.0%)   미도달: product_list_view, refund_requested
exit 1
```

버그를 끄면(`?bugs=` 없이) 결함 0건, exit 0이 되는 회귀 테스트가 함께 있습니다.

## CI에 붙이기

PR이 열릴 때마다 택소노미와 실제 패킷을 대조하고, **신규 결함이 있으면 머지를 막고** PR에 sticky 코멘트(하나를 계속 갱신)를 남깁니다.

```yaml
# .github/workflows/eventproof.yml
name: EventProof
on: pull_request
permissions:
  contents: read
  pull-requests: write
jobs:
  eventproof:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      # 대상 앱을 띄우는 단계는 프로젝트마다 다릅니다 (예: npm run build && npm start &)
      - uses: paul9172-star/eventproof@v0
        with:
          config: .eventproof.yaml
          base-url: http://127.0.0.1:3000   # YAML의 base_url 덮어쓰기 (프리뷰 URL 등)
          # baseline: auto                  # 기본값. eventproof-baseline.json이 있으면 기존 결함 숨김
          # fail-on: error                  # 비우면 YAML policy 사용
          # comment: 'true'                 # PR sticky 코멘트 (기본 켜짐)
```

동작 방식:

- **기준선(baseline)**: 기존 결함까지 매 PR에서 나열하면 아무도 안 봅니다. 한 번 기록해 두면 신규 결함만 표시·판정합니다.
  ```bash
  eventproof run --config .eventproof.yaml --baseline eventproof-baseline.json --update-baseline
  git add eventproof-baseline.json   # 저장소에 커밋해 두면 Action이 자동으로 읽습니다
  ```
- **PR 코멘트**: `<!-- eventproof-report -->` 마커 코멘트 하나를 갱신합니다. 표는 5행까지, 나머지는 접고, 원본 패킷은 `<details>`에 넣습니다. 통과하면 같은 코멘트가 ✅로 바뀝니다.
- **포크 PR**: 토큰이 없거나 쓰기 권한이 거부되면 코멘트만 스킵하고 실행 자체는 실패로 만들지 않습니다.
- **아티팩트**: HTML 리포트·JSON·스크린샷이 `eventproof-report` 아티팩트로 올라갑니다 (`artifact-name` 입력으로 변경/끄기).
- **exit code**가 그대로 체크 결과가 됩니다: 1 데이터 결함(차단) · 2 설정 오류 · 3 인프라/UI 차단. 앱이 죽은 날 데이터 결함으로 오보하지 않도록 분리돼 있습니다.
- 출력: `exit-code`, `report-path`.

로컬에서도 같은 옵션을 쓸 수 있습니다: `eventproof run --baseline auto --pr-comment` (토큰·PR 번호는 `GITHUB_TOKEN`·`GITHUB_REPOSITORY`·이벤트 파일에서 읽음).

이 저장소 자체의 셀프 테스트 워크플로([.github/workflows/eventproof.yml](.github/workflows/eventproof.yml))는 demo-shop 버그 5종 설정이 exit 1로 막히는지, 버그를 끈 설정이 exit 0으로 통과하는지를 검증합니다.

## 판정 코드

| 코드 | 이름 | 의미 |
|---|---|---|
| `E010` | CLICK_BLOCKED | **다른 요소에 가려 클릭 불가** (실행/UI 차단). 가린 요소·가려진 비율·스크린샷 첨부 |
| `E100` | MISSING | 기대 이벤트 미발사 |
| `E200`–`E205` | SCHEMA | 필수 키 누락 / 타입 / 빈 값 / enum / regex / 범위 |
| `E300` / `E301` | DOUBLE / UNDER | 발사 횟수 초과·미달 |
| `E500` | PROVIDER_MISMATCH | 측정 ID 불일치 (스테이징 ID 유출) |
| `W400`–`W403` | 경고 | 미등록 / deprecated / 금지 이벤트 / 커버리지 하한 |
| `I900` / `I910` | 정보 | 디코딩 실패(판정 신뢰 불가 표시) / 숫자 문자열 전송 |

exit code: `0` 통과 · `1` 데이터 결함 · `2` 설정 오류 · `3` 인프라/UI 차단(E010 포함). 앱이 죽은 날 exit 1이 나가지 않도록 분리했습니다.

원 명세와 달라진 지점(B1 클릭 가려짐을 `E010`으로 분리한 이유, 추가한 단계, 지원 범위 밖 명령)은 [`docs/SPEC-CHANGES.md`](docs/SPEC-CHANGES.md)에 모아 두었습니다.

## 설정 상세

기본은 택소노미 YAML 하나로 충분합니다. 아래는 사이트 성격에 따라 필요할 때만 쓰는 옵션입니다.

<details>
<summary><b>record로 초안 만들기</b> — 페이지를 열어 실제 이벤트를 덤프하고 YAML 초안을 생성</summary>

시나리오를 손으로 쓰기 전에 페이지를 열어 실제 애널리틱스 이벤트를 덤프하고, 택소노미/시나리오 YAML 초안을 자동 생성할 수 있습니다.

```bash
# 비대화형: 로드 후 5초 관찰하고 클릭까지 실행
npx eventproof record http://127.0.0.1:3000/checkout \
  --out .eventproof.yaml --wait-ms 5000 --click '[data-testid=pay-button]'

# 수동 탐색: 브라우저에서 직접 클릭하고, 끝나면 터미널에서 Enter
npx eventproof record http://127.0.0.1:3000 --headed --out .eventproof.yaml
```

- GA4/Amplitude/Mixpanel/Meta Pixel 중 가장 많이 관찰된 provider를 자동 선택합니다(`--provider`로 고정 가능). 다른 provider 이벤트는 덤프에는 보이지만 초안에서는 제외됐다고 알려줍니다. `custom`은 기존 매핑 설정이 필요해 자동 감지 대상이 아닙니다.
- 관찰된 이벤트 이름·속성 존재 여부·타입·발사 횟수로 `required`/`optional`, `min_fires`/`max_fires`를 추론합니다. 1회 탐색 기준 초안이므로 의도한 택소노미인지 검토 후 커밋하세요.
- 수동 클릭은 `data-testid`·`id`·`aria-label`·`name` 우선 셀렉터로 기록합니다. 입력값 자체는 기록하지 않습니다.
- 애널리틱스 요청은 route 인터셉트와 전송 후킹으로 가로채 실제 벤더로 보내지 않습니다. 출력 파일이 이미 있으면 `--force` 없이는 덮어쓰지 않습니다.
- 로그인 뒤 화면은 `--storage-state auth.json`으로 탐색할 수 있습니다.

```bash
node dist/cli.js run --config .eventproof.yaml --reporter cli,html,json
node dist/cli.js adapters         # 지원 어댑터 목록
```

</details>

<details>
<summary><b>캡처 모드 (M1/M2/M3)</b> — 같은 요청은 한 번만 세고, SDK 엔드포인트를 로컬 스텁으로 돌리기</summary>

기본은 M1(route 인터셉트)+M2(sendBeacon/fetch/XMLHttpRequest 후킹)입니다. M2는 Blob·FormData·`Request` 객체 본문까지 읽어 복사본을 만들고(못 읽으면 복사본을 만들지 않아 가짜 중복을 막습니다), M1/M2 복사본은 본문 표기 차이(multipart↔urlencoded, JSON 키 순서 등)를 정규화해 짝지어 한 번만 셉니다. pagehide 직전에 stash 됐다가 늦게 회수된 복사본도 같은 요청으로 짝지으므로, 진짜 더블파이어만 2건으로 남습니다(이 회귀를 잡는 E2E가 함께 있습니다).

SDK 엔드포인트를 로컬 스텁 서버로 돌리는 M3도 쓸 수 있습니다. 요청이 애초에 스텁으로 오므로 Chromium unload route bypass가 무의미해지고, 실제 벤더로 데이터가 나가지 않습니다.

```yaml
capture: { mode: stub }
endpoint_override: "http://127.0.0.1:8787"   # 생략하면 자동 포트
capture: { unload_flush: false }              # 종료 시 pagehide 비콘 회수를 끄려면 (기본 켜짐)
```

테스트 환경 SDK 설정에서 엔드포인트를 스텁 주소로 바꾸세요: GA4 `transport_url`, Amplitude `serverUrl`, Mixpanel `api_host`. 자동 포트를 쓰면 러너가 페이지에 `window.__EVENTPROOF_ENDPOINT__`로 주소를 노출합니다. 스텁으로 간 요청은 스텁(wire)이 정본이며, 같은 요청의 M1/M2 복사본은 중복 계상하지 않습니다. 벤더 주소로 나간 요청은 기존대로 M1이 가로챕니다.

</details>

<details>
<summary><b>스마트 웨이트</b> — 배치로 늦게 오는 후속 이벤트 기다리기</summary>

gtag처럼 후속 이벤트를 배치로 늦게 보내는 SDK를 위해, 시나리오 스텝이 끝나도 `expect_events`가 아직 안 왔으면 상한까지 폴링 대기합니다. 수동 `wait_ms` 스텝은 필요 없습니다. 기대 이벤트가 다 와도 중복·옛 이름 같은 후속 배치 이벤트를 놓치지 않게 settle 구간(GA4/Mixpanel 기본 6.5초, `capture.settle_ms`로 조정)까지 관찰한 뒤 종료하고, 상한을 넘으면 기존 판정(E100 등) 그대로입니다. blocked/infra 시나리오는 기다리지 않습니다.

```yaml
capture: { flush_timeout_ms: 8000 }   # 기본값. 0이면 대기 없음
scenarios:
  - id: checkout
    smart_wait_ms: 12000              # 시나리오별 오버라이드 (선택)
```

</details>

<details>
<summary><b>SDK 자동 이벤트 허용 목록</b> — W400 경고를 자동 이벤트에 내지 않기</summary>

GA4 자동 수집·향상된 측정(`first_visit`, `session_start`, `user_engagement`, `page_view`, `scroll`, outbound `click`, `view_search_results`, `video_*`, `file_download`, `form_start`/`form_submit`, GTM 기본 이벤트), Amplitude autocapture(`[Amplitude] Page Viewed` 등), Mixpanel autocapture(`$mp_web_page_view`, `$mp_click` 등)는 택소노미에 없어도 기본적으로 `W400` 미등록 경고를 내지 않습니다. 종료 플러시로 잡히는 이탈 이벤트 때문에 택소노미에 자동 이벤트를 일일이 등록할 필요가 없습니다.

자동 이벤트까지 엄격히 검사하려면 끄세요.

```yaml
policy: { allow_sdk_auto_events: false }
```

택소노미에 자동 이벤트를 명시하면 허용 목록보다 택소노미가 우선해 스키마·발사 횟수·deprecated 판정을 그대로 받습니다. `forbid_events`에 넣은 자동 이벤트도 금지 판정(`W402`)을 받습니다. GA4 `click`은 `outbound: true`인 향상된 측정 이벤트만 자동 이벤트로 보고, 같은 이름의 수동 이벤트는 숨기지 않습니다.

</details>

<details>
<summary><b>로그인 상태 (storage_state)</b> — 로그인 뒤 화면·세션 만료 감지</summary>

로그인 뒤에만 보이는 화면·이벤트는 Playwright `storage_state` 파일로 검사합니다. 한 번 로그인한 컨텍스트에서 `context.storageState({ path: 'auth.json' })`로 저장한 뒤 설정에 경로를 적으면, 모든 시나리오 컨텍스트에 적용됩니다. 상대경로는 설정 파일이 있는 디렉터리 기준입니다.

```yaml
storage_state: ./auth.json
```

파일이 없거나 형식이 틀리면 설정 오류(exit 2)로 멈춥니다. `auth.json`은 세션 쿠키 등 자격증명이므로 저장소에 커밋하지 마세요(CI에서는 secret으로 주입). EventProof는 파일 내용을 로그·리포트에 남기지 않습니다.

세션이 만료돼 기대 이벤트가 누락되고 현재 페이지가 로그인 화면으로 떨어진 정황(로그인 URL·로그인 폼·로그인 필요/세션 만료 문구 등 강한 신호의 조합)이 보이면, `E100` 메시지에 **"세션 만료 의심"**을 구분 표시하고 `storage_state` 재발급을 먼저 확인하라는 힌트를 붙입니다. 코드와 exit code는 기존 `E100` 그대로입니다. 원래 로그인 화면 자체를 검사하는 시나리오, 의도한 로그아웃 이동, 결제·회원가입·비밀번호 변경 화면의 비밀번호 필드만으로는 표시하지 않습니다. `login` 스텝 제출 뒤에도 로그인 화면에 머무는 경우도 같은 표시가 붙습니다.

</details>

<details>
<summary><b>로그인 헬퍼 (login 스텝)</b> — 시나리오 안에서 직접 로그인</summary>

storage_state 없이 시나리오 안에서 직접 로그인할 수도 있습니다. 자격증명은 `env:NAME` 환경변수 참조만 허용하고, YAML 평문 비밀번호는 설정 오류(exit 2)로 거부합니다. 환경변수가 없으면 실행 전에 설정 오류로 멈추며, 자격증명 값은 오류·리포트·이벤트 데이터에 남기지 않습니다(사이트가 요청에 실어 보내도 정확히 일치하는 부분은 지웁니다).

```yaml
scenarios:
  - id: login-mypage
    path: "/"
    steps:
      - action: login
        url: "/login"                  # 선택. 생략하면 현재 페이지에서 입력
        username: env:EVENTPROOF_USERNAME
        password: env:EVENTPROOF_PASSWORD
        username_selector: "[data-testid=login-username]"
        password_selector: "[data-testid=login-password]"
        submit_selector: "[data-testid=login-submit]"
        success_selector: "[data-testid=member-only]"  # 선택. 로그인 성공 확인
    expect_events: [mypage_view]
```

CI에서는 `EVENTPROOF_USERNAME`/`EVENTPROOF_PASSWORD`를 secret으로 주입하세요. 캡차·2FA·소셜 로그인은 자동화하지 않습니다(그 경우 storage_state를 쓰세요).

</details>

<details>
<summary><b>CMP 동의 헬퍼 (consent 스텝)</b> — 동의 배너 먼저 수락</summary>

동의 배너를 수락해야 이벤트가 발사되는 사이트는 `consent` 스텝을 시나리오 앞에 넣으세요. 흔한 CMP(OneTrust·Cookiebot·Didomi·Quantcast 등)의 수락 버튼 셀렉터를 먼저 찾고, 없으면 한국어·영어 동의 문구("모두 동의", "Accept all cookies" 등) 휴리스틱으로 찾습니다. 거부·설정 버튼은 누르지 않고, 모든 프레임과 Shadow DOM을 탐색합니다.

```yaml
steps:
  - action: consent            # 배너 없으면 기본적으로 통과(optional)
  # - action: consent
  #   selector: "[data-testid=cmp-accept-btn]"  # 직접 지정
  # - action: consent
  #   text: "시작하기"          # 문구로 지정
  #   optional: false           # 배너 없으면 실패로 처리
```

`timeout_ms` 기본값은 3000ms입니다(늦게 뜨는 배너 대기). demo-shop `/consent`(한국어·`?variant=en` 영어·`?variant=custom` 커스텀 문구)에서 동의 전 이벤트 없음/동의 후 발사를 E2E로 검증했습니다.

</details>

## 검증 완료

2026-12-15 기준 확인한 내용입니다.

| 항목 | 결과 |
|---|---|
| **CI·배포** | Actions 셀프 테스트 초록 · PR sticky 코멘트 ✅→❌→✅ 갱신(코멘트 1개 유지) · fork PR은 코멘트만 스킵하고 게이트 유지 · 소비자 저장소 `@v0` 실행 · npm `eventproof@0.1.0` 배포·`npx` 실행 |
| **테스트** | **90개 통과** (실패 0) — 판정 14 · 어댑터 17 · 실 SDK 픽스처 11 · E2E 19 · CI 10 · record 5 · PII 5 · 세션 4 · 스텁 3 · gtag demo 2 |
| **실 SDK 패킷** | **4종** — gtag.js · Amplitude 2.55.0 · Mixpanel 2.87.0/2.7.0 · Meta Pixel 2.9.447, 공식 SDK + 가짜 ID로 캡처(벤더 전송 0건) |
| **공개 사이트 실측** | **52곳** — GA4 패킷 16건 디코딩 **100%**(이벤트 17건) · DoubleClick 경유 collect 미매칭 발견·수정 |
| **언로드 비콘·중복 계상** | pagehide `sendBeacon` route bypass를 localStorage stash 회수+중복 제거로 잡아 URLSearchParams·Blob 본문 E2E 검증 · 늦게 회수된 복사본도 짝지어 진짜 더블파이어만 2건 · M3 스텁 모드 중복 계상 0 |
| **로그인·PII** | `storage_state`·`login` 스텝 E2E(demo-shop `/login`→`/mypage`) · 세션 만료 의심 표시 · PII 마스킹을 산출물 전체에 적용(판정은 원본) · 스크린샷 기본 `blur-text`(모든 글자·이미지 흐림, fail-closed) |
| **gtag demo** | wire 흉내판과 실제 gtag.js판(`/gtag-checkout`·`/gtag-cart`) 모두 버그 5종 같은 코드로 검출, 끄면 0건 |

<details>
<summary><b>검증 상세</b> — SDK별 캡처 형식과 예외 케이스</summary>

**실 SDK 패킷 픽스처** — 공식 SDK + 가짜 ID, 벤더 전송 0건. 원본 [`test/fixtures/sdk-packets.json`](test/fixtures/sdk-packets.json) · 재캡처 [`tools/capture-sdk-fixtures.mjs`](tools/capture-sdk-fixtures.mjs).

- **gtag.js** — purchase · 배치 · page_view/sign_up · user_properties(`up.`/`upn.`, `uid`는 meta)
- **Amplitude 2.55.0** — 배치 · Revenue 객체(`revenue_amount`의 `$price` 등 정규화, gzip 본문 포함) · 그룹(`$groupidentify` 제외)
- **Mixpanel 2.87.0** — form `data=` JSON(기존 base64 가정 수정) · people/groups(`/engage/`·`/groups/` 비매칭, 슈퍼프로퍼티·그룹 값은 이벤트 속성) · 구형 2.7.0 GET `/track/?data=` base64 · img 비콘(`img=1`) · verbose(`/decide/` 비매칭)
- **Meta Pixel fbevents.js 2.9.447** — img 비콘 GET(PageView·Purchase·커스텀) · 긴 페이로드 sendBeacon POST multipart 전환(`disableConfigLoading`으로 signals/config 없이 가짜 픽셀 ID 발사)

**외부 실측** — GA4를 쓰는 공개 사이트 52곳에서 수집한 패킷으로 확인했습니다. Amplitude·Mixpanel 실전 패킷은 이번 측정에서 관찰되지 않았고, 택소노미가 없어 판정이 아닌 관찰 수준입니다. 측정 방법·사이트 목록: [`docs/external-field-test.md`](docs/external-field-test.md)

**중복 계상** — M2는 본문을 읽지 못하면 복사본을 만들지 않고, 본문 표기 차이가 있는 M1/M2 복사본은 정규화해 짝짓습니다. pagehide 직전 stash 됐다가 늦게 회수된 복사본도 같은 요청으로 인식하므로, 클릭 1회가 2건으로 보이지 않습니다. `test/e2e.test.ts`의 늦은 복사본 회수 케이스가 이 동작을 고정합니다. M3는 `capture.mode: stub`.

**언로드 비콘** — pagehide `sendBeacon` route bypass를 재현한 뒤 localStorage stash 회수+중복 제거로 URLSearchParams·Blob 본문을 회수하는 것을 E2E로 검증했습니다. 시나리오가 끝나면 컨텍스트를 닫기 전에 같은 origin 빈 페이지(route 응답, 부작용 이벤트 없음)로 이동해 pagehide 비콘을 발생·회수합니다. `capture.unload_flush: false`로 끌 수 있고, blocked/infra 시나리오에서는 생략합니다.

**로그인 상태·login 스텝** — `storage_state`의 상대경로는 설정 파일이 있는 디렉터리 기준이고, 파일이 없거나 형식이 틀리면 설정 오류로 멈춥니다. `login` 스텝은 `env:` 환경변수 참조만 허용하고 YAML 평문 비밀번호는 거부하며, 자격증명 값은 오류·리포트·이벤트 데이터에 남기지 않습니다.

**세션 만료 표시** — 원래 로그인 화면을 검사하는 시나리오·결제 비밀번호 필드 같은 오탐 케이스는 제외함을 E2E로 확인했습니다.

**PII 마스킹** — 산출물 전체(HTML·JSON·PR 코멘트·CLI·baseline)에 적용하고 판정은 원본으로 합니다. 스크린샷(E010 등)은 촬영 직전 모든 프레임·Shadow DOM에 스타일을 주입해 입력 칸 값과 화면의 모든 글자·이미지를 흐리게 하고 촬영 후 원복합니다(레이아웃·판정 불변, 주입 실패 시 촬영 생략). `report.screenshot: inputs`면 입력 칸만, `off`면 촬영하지 않습니다.

**gtag demo** — SDK는 실행 시 CDN에서 받아 메모리 캐시합니다(오프라인이면 `EVENTPROOF_GTAG_FILE`). 러너 없이 직접 열지 마세요.

</details>

## 지원 범위와 동작 방식

웹 브라우저에서 시나리오가 실제로 지나간 경로의 패킷만 택소노미와 대조합니다. 그 범위 안에서의 동작과 범위 밖 영역입니다.

- **검사 범위 = 시나리오 커버리지** — 시나리오가 지나간 경로만 검사하고, 커버리지·미도달 이벤트 목록을 리포트에 항상 남깁니다.
- **브라우저 밖 영역** — GA4 커스텀 디멘션 등록 여부·모바일 앱·서버사이드 이벤트(Conversions API 포함)는 판정하지 않습니다. 마케팅 픽셀은 Meta Pixel만 지원합니다.
- **종료 플러시** — `capture.unload_flush`가 기본 켜짐이라 페이지를 실제로 떠나 SDK 이탈 이벤트(engagement 등)가 함께 잡힐 수 있고, 알려진 자동 이벤트는 `W400` 허용 목록으로 뺍니다(blocked/infra 시나리오는 플러시 안 함).
- **SDK 형식 변화** — 버전 차이나 미캡처 기능(예: Amplitude receipt 검증)은 조용히 넘기지 않고 `I900`+"신뢰할 수 없음"으로 남깁니다.
- **인증·개인정보 한계** — 캡차·2FA·소셜 로그인은 자동화 범위 밖(`storage_state` 사용), 세션 만료 감지는 로그인 화면 휴리스틱, PII 마스킹은 패턴 기반입니다. 스크린샷은 기본적으로 모든 글자를 흐리지만 흐리기는 픽셀 단위라 글자 길이·배치 같은 형태 정보는 남을 수 있습니다.
- **스마트 웨이트 상한** — 후속 이벤트 배치 지연은 기본 상한 8초까지 기다리므로 수동 대기 스텝이 필요 없고, 상한보다 늦게 오는 이벤트는 누락으로 판정됩니다.

<details>
<summary><b>범위 밖·한계 세부</b> — 위 6줄의 예외와 세부 조건</summary>

- **커버리지** — `record`로 실제 탐색에서 초안을 만들 수 있고, 탐색하지 않은 경로는 검사 범위 밖입니다.
- **CMP** — `consent` 스텝으로 동의 배너 수락을 돕지만, 동의 상태별 이벤트 차등 발사 자체는 판정 대상이 아닙니다.
- **종료 플러시** — 자동 이벤트까지 엄격히 보려면 `policy.allow_sdk_auto_events: false`로 끕니다. `unload_flush: false`는 플러시 이동만 끄는 것이라, 컨텍스트 종료 시 pagehide 비콘이 route 인터셉트에 잡히는 환경에서는 종료 이벤트가 그래도 캡처될 수 있습니다.
- **세션 만료** — 로그인 화면으로 떨어지지 않는 만료(빈 화면·API 401만 반환 등)나 특이한 로그인 UI는 구분 표시 없이 일반 누락(`E100`)으로 보일 수 있습니다.
- **PII** — 패턴 기반이라 미지 형식은 남을 수 있고, 기본 스크린샷은 모든 글자를 흐리지만 이미지 위에 얇게 그려진 글자나 흐림 뒤에도 남는 레이아웃 정보까지 지우지는 않습니다. 민감한 화면은 `report.screenshot_mask`로 요소를 덮거나 `off`로 촬영을 끄세요.
- **gtag `items`** — gtag는 비이커머스 이벤트의 `items`를 버릴 수 있습니다. 택소노미에서 `items`가 필수인데 GA4 패킷에 없고 이벤트명이 GA4 이커머스 권장 이벤트(`view_cart`, `purchase` 등)가 아니면 `E200` 메시지에 이 가능성을 힌트로 붙입니다.

</details>

## 구조

엔진에 회사별 지식이 없습니다. Core(판정) / Taxonomy(YAML) / Adapter(SDK별 디코더) 3층 분리라, 새 회사는 YAML만 쓰고 `provider` 한 줄만 고르면 됩니다.

```
src/core/      types · spec(YAML→Spec) · judge(판정 엔진, 순수 함수)
src/adapters/  ga4 · amplitude · mixpanel · meta · custom (+공통 decode 유틸)
src/runner/    Playwright 캡처: M1 route 인터셉트 + M2 sendBeacon/fetch/XHR 후킹 + M3 로컬 스텁 서버, 클릭 가려짐 검사
src/report/    CLI 표 · 단일 HTML(외부 요청 0, 스크린샷 내장) · JSON
src/ci/        기준선 diff · sticky PR 코멘트 마크다운 · GitHub API upsert (순수 함수 + 테스트)
action.yml     composite GitHub Action (uses: paul9172-star/eventproof@v0)
src/record/    record: 페이지 탐색·이벤트 덤프·택소노미/시나리오 YAML 초안 생성
src/cli.ts     run / record / adapters
demo-shop/     버그 5종을 쿼리 플래그(?bugs=1,2,3)로 켜고 끄는 정적 쇼핑몰 (+실제 gtag.js 연동판 /gtag-*)
examples/      demo-shop용 택소노미 YAML
test/          어댑터 디코딩 · 실 SDK 패킷 픽스처 · 판정 엔진 · demo-shop E2E
tools/         실 SDK 패킷 픽스처 재캡처 스크립트 (가짜 ID, 벤더 전송 0건)
```

캡처는 provider 요청을 가로채 204로 응답하므로 **실제 벤더로 데이터가 나가지 않습니다.** GA4 숫자 판정은 wire 규칙을 따릅니다: `epn.value`(숫자 선언)는 통과, `ep.value="24,000원"`(문자열 선언)은 E201, JSON 숫자 문자열은 lenient 정책에 따라 I910 info.

어댑터 5종: GA4 `g/collect`(쿼리·배치 본문, `pr1..prN`→`items[]`), Amplitude `/2/httpapi`·`/batch`, Mixpanel `/track/`(form `data=`JSON이 현행 SDK 기본형, 구형 base64·JSON body·query `data=`도 지원), Meta Pixel `facebook.com/tr`(img 비콘 GET·sendBeacon POST multipart·formPOST, `cd[...]` 커스텀 데이터 타입 복원, `ud[...]`·`fbp`/`fbc`/`eid`는 meta), custom(URL 매칭 + JSONPath-lite 매핑). 현재 어댑터는 위 5종이며, Segment·PostHog·Snowplow는 지원 범위 밖입니다.

## 문서

[`docs/external-field-test.md`](docs/external-field-test.md) 외부 공개 사이트 실측 · [`docs/SPEC-CHANGES.md`](docs/SPEC-CHANGES.md) 명세 대비 변경 사항 · [`examples/`](examples) 택소노미 YAML 예시 · [`action.yml`](action.yml) GitHub Action 입력·출력

## 라이선스

MIT

## 피드백

직접 쓰다가 막히거나, 지원했으면 하는 SDK·케이스가 있으면 [Issues](https://github.com/paul9172-star/eventproof/issues/new)에 남겨 주세요. "이 사이트에서 이벤트를 못 잡는다" 같은 제보도 환영합니다. 쓸 만했다면 [⭐ Star](https://github.com/paul9172-star/eventproof)가 다음 사람에게 이 도구를 보여 주는 가장 빠른 방법입니다. 감사합니다.
