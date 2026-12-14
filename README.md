# EventProof

> 기획자의 이벤트 택소노미(YAML)와, 헤드리스 브라우저가 실제로 버튼을 눌렀을 때 날아간 HTTP 패킷을 대조해서 — "안 날아갔음 / 값이 틀림 / 두 번 날아갔음"을 근거와 함께 돌려주는 계측 QA CLI.

코드를 읽지 않고 **패킷을 읽습니다.** `track('purchase')`가 코드에 예쁘게 있는지가 아니라, `g/collect?...&en=purchase&ep.value=24%2C000%EC%9B%90`이 실제로 나갔는지를 봅니다. AI 코드 리뷰·정적 분석이 원리적으로 못 보는 층(런타임 DOM, 비동기 값, 중복 발사, SDK 직렬화 결과)을 결정론 규칙으로 판정합니다. LLM은 판정에 쓰이지 않습니다.

**경계**: 택소노미에 정의되고 시나리오가 실제로 지나간 경로에서만 보장합니다. 정의되지 않은 화면은 0%이고, 그래서 커버리지와 미도달 이벤트 목록을 리포트에 항상 찍습니다.

Screenpin(개발 후 화면 QA)·Marginproof(출시 후 원가)와 짝을 이루는 3부작의 마지막 조각으로, 배포 전(PR 단계) 데이터 계측을 맡습니다. "화면이 안 깨졌는지 → 데이터가 제대로 쌓이는지 → 그게 돈을 남기는지."

## 빠른 시작 (demo-shop 자가 검증)

```bash
npm install
npx playwright install chromium   # 또는 EVENTPROOF_CHROMIUM=/path/to/chrome
npm run demo:serve                # 터미널 1: demo-shop (127.0.0.1:4173)
npm run demo                      # 터미널 2: 버그 5종 검출 + HTML/JSON 리포트
npm test                          # 단위 + 실 SDK 픽스처 + E2E 54개
```

설치 없이 바로 쓰려면 `npx eventproof run --config .eventproof.yaml` (npm `eventproof@0.1.0`).

자기 프로젝트에 붙일 때는 `.eventproof.yaml` 하나를 쓰면 됩니다. 형식은 [examples/demo-shop.eventproof.yaml](examples/demo-shop.eventproof.yaml) 참고.

```bash
node dist/cli.js run --config .eventproof.yaml --reporter cli,html,json
node dist/cli.js adapters         # 지원 어댑터 목록
```

## 캡처 모드 (M1/M2/M3)

기본은 M1(route 인터셉트)+M2(sendBeacon/fetch 후킹)입니다. SDK 엔드포인트를 로컬 스텁 서버로 돌리는 M3도 쓸 수 있습니다. 요청이 애초에 스텁으로 오므로 Chromium unload route bypass가 무의미해지고, 실제 벤더로 데이터가 나가지 않습니다.

```yaml
capture: { mode: stub }
endpoint_override: "http://127.0.0.1:8787"   # 생략하면 자동 포트
```

테스트 환경 SDK 설정에서 엔드포인트를 스텁 주소로 바꾸세요: GA4 `transport_url`, Amplitude `serverUrl`, Mixpanel `api_host`. 자동 포트를 쓰면 러너가 페이지에 `window.__EVENTPROOF_ENDPOINT__`로 주소를 노출합니다. 스텁으로 간 요청은 스텁(wire)이 정본이며, 같은 요청의 M1/M2 복사본은 중복 계상하지 않습니다. 벤더 주소로 나간 요청은 기존대로 M1이 가로챕니다.

## 로그인 상태 (storage_state)

로그인 뒤에만 보이는 화면·이벤트는 Playwright `storage_state` 파일로 검사합니다. 한 번 로그인한 컨텍스트에서 `context.storageState({ path: 'auth.json' })`로 저장한 뒤 설정에 경로를 적으면, 모든 시나리오 컨텍스트에 적용됩니다. 상대경로는 설정 파일이 있는 디렉터리 기준입니다.

```yaml
storage_state: ./auth.json
```

파일이 없거나 형식이 틀리면 설정 오류(exit 2)로 멈춥니다. `auth.json`은 세션 쿠키 등 자격증명이므로 저장소에 커밋하지 마세요(CI에서는 secret으로 주입). EventProof는 파일 내용을 로그·리포트에 남기지 않습니다.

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

## CI에 붙이기 (Phase 3)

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

### 명세 대비 변경 사항 (2026-12-14 확정)

원 명세(상세 기획·개발서 v1.0)는 B1(버튼 가려짐)을 `E100 MISSING` + 스크린샷으로 처리했습니다. 구현에서는 이를 **`E010 CLICK_BLOCKED` 별도 실행/UI 차단 오류로 분리**했습니다. 쿠키 배너에 가려 버튼이 안 눌렸는데 "purchase 이벤트 누락"이라고 뜨면 개발자가 트래킹 코드만 뒤지며 헛고생하기 때문입니다. E010이 발생한 시나리오에서는 같은 원인의 E100을 중복 보고하지 않고, 리포트에 "다른 요소에 가려 클릭 불가 + 가린 요소 + 스크린샷"을 찍으며, 데이터 결함이 없을 때 exit code는 1이 아닌 3입니다.

처음에는 명세 Phase 1+2로 한정했고(core 판정 엔진 + 어댑터 4종 + 헤드리스 캡처 + demo-shop 5종 검출 + HTML 리포트 + CLI 표), 이후 Phase 3(CI 연결: GitHub Action, sticky PR 코멘트, 기준선 diff)를 추가했습니다. `record`/`doctor`/`explain` 명령과 모드 B(Playwright fixture)는 여전히 제외 상태입니다.

## 구조

엔진에 회사별 지식이 없습니다. Core(판정) / Taxonomy(YAML) / Adapter(SDK별 디코더) 3층 분리라, 새 회사는 YAML만 쓰고 `provider` 한 줄만 고르면 됩니다.

```
src/core/      types · spec(YAML→Spec) · judge(판정 엔진, 순수 함수)
src/adapters/  ga4 · amplitude · mixpanel · custom (+공통 decode 유틸)
src/runner/    Playwright 캡처: M1 route 인터셉트 + M2 sendBeacon/fetch 후킹 + M3 로컬 스텁 서버, 클릭 가려짐 검사
src/report/    CLI 표 · 단일 HTML(외부 요청 0, 스크린샷 내장) · JSON
src/ci/        기준선 diff · sticky PR 코멘트 마크다운 · GitHub API upsert (순수 함수 + 테스트)
action.yml     composite GitHub Action (uses: paul9172-star/eventproof@v0)
src/cli.ts     run / adapters
demo-shop/     버그 5종을 쿼리 플래그(?bugs=1,2,3)로 켜고 끄는 정적 쇼핑몰 (+실제 gtag.js 연동판 /gtag-*)
examples/      demo-shop용 택소노미 YAML
test/          어댑터 디코딩 · 실 SDK 패킷 픽스처 · 판정 엔진 · demo-shop E2E
tools/         실 SDK 패킷 픽스처 재캡처 스크립트 (가짜 ID, 벤더 전송 0건)
```

캡처는 provider 요청을 가로채 204로 응답하므로 **실제 벤더로 데이터가 나가지 않습니다.** GA4 숫자 판정은 wire 규칙을 따릅니다: `epn.value`(숫자 선언)는 통과, `ep.value="24,000원"`(문자열 선언)은 E201, JSON 숫자 문자열은 lenient 정책에 따라 I910 info.

어댑터 4종: GA4 `g/collect`(쿼리·배치 본문, `pr1..prN`→`items[]`), Amplitude `/2/httpapi`·`/batch`, Mixpanel `/track/`(form `data=`JSON이 현행 SDK 기본형, 구형 base64·JSON body·query `data=`도 지원), custom(URL 매칭 + JSONPath-lite 매핑). Segment·PostHog·Snowplow는 미지원입니다.

## 한계 (정직하게)

- **CI·배포 실검증 완료 (2026-12-14)**: 실제 GitHub Actions 셀프 테스트 초록, 실제 PR에서 sticky 코멘트 통과(✅)→결함 주입 시 ❌ 표로 갱신→원복 시 ✅ 재갱신(코멘트 1개 유지), fork PR에서는 코멘트만 스킵되고 게이트 판정 유지, 소비자 저장소에서 `uses: paul9172-star/eventproof@v0` 실행 성공, npm `eventproof@0.1.0` 배포와 `npx eventproof` 실행까지 확인했습니다. 로컬 반복 실행 40회(버그 설정 20회·클린 설정 20회)에서 exit code·검출 건수 불일치 0회였습니다. 다만 이는 로컬 단일 머신·demo-shop 기준 표본이라, CI 러너 환경의 flaky율로 일반화할 수는 없습니다.
- **실 SDK 패킷 검증 범위 (2026-12-14 캡처)**: 공식 SDK를 로컬로 서빙하고 가짜 측정 ID/토큰으로 발사한 패킷을 route 인터셉트로 차단(벤더 전송 0건)해 캡처한 픽스처([test/fixtures/sdk-packets.json](test/fixtures/sdk-packets.json))로 어댑터를 검증합니다. 검증된 범위: gtag.js(버전 미공개, 캡처일 기준 최신)의 purchase(쿼리)·cart_view/price_check(배치 본문)·page_view/sign_up, @amplitude/analytics-browser 2.55.0의 identify+이벤트 2건 기본 배치(`/2/httpapi`), mixpanel-browser 2.87.0의 identify/purchase/cart_view(비배치·배치, `/track/` form `data=`JSON). 이 과정에서 Mixpanel 현행 기본형이 기존 가정(base64)과 달라 어댑터를 수정했습니다. 다만 SDK 버전이 바뀌거나 캡처하지 않은 기능(예: Amplitude revenue 객체, GA4 user_properties, Mixpanel 구형 클라이언트)에서는 형식이 다를 수 있고, 그 경우 조용히 버리지 않고 `I900`으로 남기고 MISSING 판정에 "신뢰할 수 없음"을 표시합니다. 재캡처는 [tools/capture-sdk-fixtures.mjs](tools/capture-sdk-fixtures.mjs) 참고.
- **외부 실전 측정 (2026-12-14)**: 공개 사이트 70곳을 방문해(정상 방문 52곳, 벤더 전송은 인터셉트로 차단) 실제 GA4 패킷을 캡처했습니다. 이벤트 포함 GA4 `/g/collect` 패킷 16건 전부 디코딩 성공(100%, 이벤트 17건), 이 과정에서 `stats.g.doubleclick.net` 경유 collect 미매칭을 발견해 수정했습니다. Amplitude/Mixpanel 실전 패킷은 관찰되지 않았고, 택소노미가 없어 결함 판정이 아닌 디코딩·관찰 수준입니다. 상세: [docs/external-field-test.md](docs/external-field-test.md)
- **시나리오 커버리지가 곧 검사 커버리지**: 지나가지 않은 경로는 검사하지 않습니다.
- **GA4 커스텀 디멘션 미등록은 감지 불가**: 패킷이 완벽해도 등록 안 된 파라미터는 리포트에 안 나옵니다. 브라우저 밖 문제입니다.
- **언로드 비콘 실측 검증 완료 (2026-12-14)**: Chromium pagehide `sendBeacon`은 M1 route 인터셉트와 `page.on('request')`를 모두 우회해 서버로 직행하고(route bypass 재현), 언로드 중 M2 binding 호출도 유실됨을 확인했습니다. 그래서 언로드 시점 복사본을 localStorage stash에 동기 저장해 다음 페이지 로드/러너 수확으로 회수하고, 고유 ID로 즉시본과 중복 제거합니다. URLSearchParams·Blob(gtag 방식) 본문 모두 E2E로 검증했습니다. 단, 시나리오 종료 시 컨텍스트를 닫으며 발생하는 비콘은 회수할 다음 페이지가 없어 잡지 못하므로, 언로드 이벤트는 `goto` 스텝으로 페이지를 떠나며 검사하세요. M3 스텁 서버 모드(`capture.mode: stub`)도 구현해 스텁으로 쏜 이벤트가 M1/M2 복사본과 중복 계상되지 않음을 E2E로 검증했습니다.
- 마케팅 픽셀·동의 배너(CMP), 모바일 앱, 서버사이드 이벤트(Measurement Protocol)는 범위 밖입니다.
- 로그인(`storage_state`) 지원: 설정에 Playwright storage_state 파일 경로를 적으면 컨텍스트에 적용됩니다(상대경로는 설정 파일 기준, 파일 없음/형식 오류는 설정 오류). demo-shop `/mypage`(로그인 쿠키 없으면 `mypage_view` 누락 E100, 있으면 통과)로 E2E 검증했습니다. 단, 로그인 자체를 수행하는 기능은 없고, 만료된 세션은 로그인 화면으로 떨어져 누락으로 보입니다. PII 마스킹은 표시·저장 산출물(HTML·JSON·PR 코멘트·CLI 출력·baseline 파일) 전체에 적용됩니다: 판정은 원본으로 하되, 이메일·한국 전화번호·카드번호(Luhn 통과분)·주민번호 패턴, 토큰/시크릿·사용자 식별 키 이름의 값, URL 쿼리의 민감 파라미터와 userinfo, Authorization/JWT를 `***`로 가립니다. 단 패턴 기반이라 알려지지 않은 형식은 남을 수 있고, 스크린샷 이미지 안에 찍힌 개인정보는 마스킹하지 못합니다.
- demo-shop은 두 버전입니다: GA4 wire 형식을 흉내 낸 정적 페이지(기본, 버그 5종)와 실제 공식 gtag.js 연동판(`/gtag-checkout`·`/gtag-cart`, [examples/demo-shop-gtag.eventproof.yaml](examples/demo-shop-gtag.eventproof.yaml)). gtag.js 파일은 용량·라이선스·버전 고정 방지를 위해 저장소에 커밋하지 않고, demo-shop 서버가 실행 시점에 공식 CDN에서 받아 메모리에만 캐시해 로컬 서빙합니다(오프라인이면 `EVENTPROOF_GTAG_FILE`로 로컬 파일 지정, 못 받으면 해당 E2E는 skip). 측정 ID는 가짜(`G-FAKE000000`)이고 collect 요청은 러너 route 인터셉트가 가로채 벤더 전송 0건입니다. 단 러너 없이 gtag 페이지를 브라우저로 직접 열면 가짜 ID로 실제 벤더에 요청이 나갈 수 있으니 EventProof 시나리오로만 실행하세요. 실제 SDK에서도 버그 5종이 같은 코드(E010/E200/E201/E300/W400)로 검출되고 버그를 끄면 0건임을 E2E로 검증했습니다. 이 과정에서 gtag가 비이커머스 이벤트(`cart_view`)의 `items`를 버려 `view_cart`로 바꿨고, 후속 이벤트 배치 전송 지연 때문에 시나리오에 대기 스텝이 필요합니다.

## 라이선스

MIT
