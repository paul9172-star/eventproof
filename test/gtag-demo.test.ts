import { test, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn, ChildProcess } from 'node:child_process';
import * as path from 'node:path';
import { loadSpec, parseSpec } from '../src/core/spec';
import { exitCodeFor, judge } from '../src/core/judge';
import { runAll } from '../src/runner/runner';

// 실제 공식 gtag.js 연동 demo-shop E2E.
// gtag.js는 demo-shop 서버가 실행 시점에 공식 CDN에서 받아 로컬 서빙한다
// (SDK 파일은 저장소에 없음). 네트워크가 없으면 /gtag.js가 502를 주므로
// 그 경우에만 skip한다 — EVENTPROOF_GTAG_FILE로 로컬 파일을 지정하면 오프라인 실행 가능.
// 측정 ID는 가짜(G-FAKE000000)이고 collect 요청은 러너 route 인터셉트가
// 가로채 204로 응답하므로 벤더 전송은 0건이다.
const PORT = 4189;
let server: ChildProcess;
let gtagAvailable = false;

before(async () => {
  server = spawn('node', [path.join(__dirname, '..', '..', 'demo-shop', 'server.js'), String(PORT)], { stdio: 'ignore' });
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/`); if (r.ok) break; } catch { /* */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/gtag.js`);
    const body = await r.text();
    gtagAvailable = r.ok && body.length > 10000;
  } catch { gtagAvailable = false; }
});
after(() => { server?.kill(); });

test('E2E: 실제 gtag.js에서도 버그 5종이 같은 코드로 검출된다 (B1=E010)', { timeout: 90000 }, async (t) => {
  if (!gtagAvailable) return t.skip('gtag.js를 가져올 수 없음 (오프라인) — EVENTPROOF_GTAG_FILE 지정 시 실행');
  const spec = loadSpec(path.join(__dirname, '..', '..', 'examples', 'demo-shop-gtag.eventproof.yaml'));
  spec.base_url = `http://127.0.0.1:${PORT}`;
  const { runs, events, decodeErrors, requests } = await runAll(spec);
  const { findings } = judge(spec, runs, events, decodeErrors);
  const byCode = findings.map((f) => f.code).sort();
  assert.deepEqual(byCode, ['E010', 'E200', 'E201', 'E300', 'W400'], JSON.stringify(findings, null, 2));
  assert.equal(findings.some((f) => f.code === 'E100'), false, 'B1이 E100으로 뭉뚱그려지면 안 됨');
  assert.equal(exitCodeFor(spec, findings, runs), 1);
  // 실제 SDK가 만든 패킷인지: 벤더 호스트 collect 요청이 캡처됐어야 한다
  const vendor = requests.filter((r) => /google-analytics\.com|doubleclick\.net/.test(r.url) && r.url.includes('/g/collect'));
  assert.ok(vendor.length > 0, '실제 gtag.js collect 패킷이 캡처돼야 함');
  const purchase = events.find((e) => e.name === 'purchase');
  assert.ok(purchase, 'purchase 디코딩');
  assert.equal(purchase!.properties.transaction_id, 'T-8841');
});

test('E2E 회귀: 실제 gtag.js에서 버그를 끄면 결함 0건', { timeout: 90000 }, async (t) => {
  if (!gtagAvailable) return t.skip('gtag.js를 가져올 수 없음 (오프라인) — EVENTPROOF_GTAG_FILE 지정 시 실행');
  const spec = parseSpec(`
version: 1
base_url: "http://127.0.0.1:${PORT}"
provider: ga4
measurement_ids: ["G-FAKE000000"]
scenarios:
  - id: gtag-checkout-clean
    path: "/gtag-checkout"
    steps:
      - { action: click, selector: "[data-testid=pay-button]" }
      - { action: wait_for, selector: "[data-testid=done]" }
    expect_events: [purchase]
  - id: gtag-cart-clean
    path: "/gtag-cart"
    steps: [{ action: wait_for, selector: "[data-testid=cart-list]" }]
    expect_events: [view_cart]
events:
  purchase:
    max_fires: 1
    required:
      transaction_id: { type: string, non_empty: true }
      value: { type: number, min: 0 }
      currency: { type: string, enum: [KRW, USD] }
      items: { type: array, min_items: 1 }
  view_cart:
    max_fires: 1
    required: { items: { type: array, min_items: 0 } }
  # gtag 자동 이벤트: 종료 플러시(pagehide) 때 발사된다
  user_engagement: { severity: info, min_fires: 0, max_fires: 5 }
`);
  const { runs, events, decodeErrors } = await runAll(spec);
  const { findings } = judge(spec, runs, events, decodeErrors);
  assert.deepEqual(findings, [], JSON.stringify(findings, null, 2));
  assert.equal(exitCodeFor(spec, findings, runs), 0);
  const purchase = events.find((e) => e.name === 'purchase')!;
  assert.equal(purchase.properties.value, 24000);
  assert.equal(purchase.properties.currency, 'KRW');
});
