import { test, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn, ChildProcess } from 'node:child_process';
import * as path from 'node:path';
import { loadSpec, parseSpec } from '../src/core/spec';
import { exitCodeFor, judge } from '../src/core/judge';
import { runAll } from '../src/runner/runner';

const PORT = 4187;
let server: ChildProcess;

before(async () => {
  server = spawn('node', [path.join(__dirname, '..', '..', 'demo-shop', 'server.js'), String(PORT)], { stdio: 'ignore' });
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/`); if (r.ok) return; } catch { /* */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('demo-shop 서버 기동 실패');
});
after(() => { server?.kill(); });

test('E2E: demo-shop 버그 5종이 각각 의도한 코드로 검출된다 (B1=E010)', { timeout: 60000 }, async () => {
  const spec = loadSpec(path.join(__dirname, '..', '..', 'examples', 'demo-shop.eventproof.yaml'));
  spec.base_url = `http://127.0.0.1:${PORT}`;
  const { runs, events, decodeErrors } = await runAll(spec);
  const { findings, coverage } = judge(spec, runs, events, decodeErrors);
  const byCode = findings.map((f) => f.code).sort();
  assert.deepEqual(byCode, ['E010', 'E200', 'E201', 'E300', 'W400'], JSON.stringify(findings, null, 2));
  const e010 = findings.find((f) => f.code === 'E010')!;
  assert.match(e010.evidence!.covering!, /cookie-banner/);
  assert.ok(e010.evidence!.screenshotDataUrl?.startsWith('data:image/png'), 'E010 스크린샷 첨부');
  assert.equal(findings.some((f) => f.code === 'E100'), false, 'B1이 E100으로 뭉뚱그려지면 안 됨');
  // 데이터 결함이 있으므로 exit 1 (E010 단독이면 3)
  assert.equal(exitCodeFor(spec, findings, runs), 1);
  assert.equal(coverage.missing.includes('refund_requested'), true);
});

test('E2E 회귀: 버그를 끄면 결함 0건 (하나 고치면 그 결함만 사라진다)', { timeout: 60000 }, async () => {
  const spec = parseSpec(`
version: 1
base_url: "http://127.0.0.1:${PORT}"
provider: ga4
measurement_ids: ["G-DEMO12345"]
scenarios:
  - id: checkout-clean
    path: "/checkout"
    steps:
      - { action: click, selector: "[data-testid=pay-button]" }
      - { action: wait_for, selector: "[data-testid=done]" }
    expect_events: [purchase]
  - id: cart-clean
    path: "/cart"
    steps: [{ action: wait_for, selector: "[data-testid=cart-list]" }]
    expect_events: [cart_view]
events:
  purchase:
    max_fires: 1
    required:
      transaction_id: { type: string, non_empty: true }
      value: { type: number, min: 0 }
      currency: { type: string, enum: [KRW, USD] }
      items: { type: array, min_items: 1 }
  cart_view:
    max_fires: 1
    required: { items: { type: array, min_items: 0 } }
`);
  const { runs, events, decodeErrors } = await runAll(spec);
  const { findings } = judge(spec, runs, events, decodeErrors);
  assert.deepEqual(findings, [], JSON.stringify(findings, null, 2));
  assert.equal(exitCodeFor(spec, findings, runs), 0);
});

// 실측(2026-12-14): pagehide sendBeacon은 M1 route 인터셉트와 page.on('request')를 모두
// 우회해 서버로 직행하고(route bypass), 언로드 중 M2 binding 호출도 유실된다.
// 러너는 언로드 복사본을 localStorage stash에 동기 저장해 다음 페이지에서 회수한다.
test('E2E: pagehide 언로드 비콘(URLSearchParams·Blob)을 stash 회수로 잡는다', { timeout: 60000 }, async () => {
  const spec = parseSpec(`
version: 1
base_url: "http://127.0.0.1:${PORT}"
provider: ga4
measurement_ids: ["G-DEMO12345"]
policy: { undocumented: off }
scenarios:
  - id: unload-beacon-params
    path: "/unload-beacon"
    steps:
      - { action: wait_for, selector: "[data-testid=beacon-armed]" }
      - { action: goto, path: "/" }
    expect_events: [session_end]
  - id: unload-beacon-blob
    path: "/unload-beacon?blob=1"
    steps:
      - { action: wait_for, selector: "[data-testid=beacon-armed]" }
      - { action: goto, path: "/" }
    expect_events: [session_end]
events:
  session_end:
    max_fires: 1
    required:
      engagement_time_msec: { type: number, min: 0 }
      exit_page: { type: string, non_empty: true }
`);
  const { runs, events, decodeErrors, requests } = await runAll(spec);
  const { findings } = judge(spec, runs, events, decodeErrors);
  for (const id of ['unload-beacon-params', 'unload-beacon-blob']) {
    const got = events.filter((e) => e.scenarioId === id && e.name === 'session_end');
    assert.equal(got.length, 1, `${id}: session_end 정확히 1건 (즉시본+회수본 중복 없음)`);
    assert.equal(got[0]!.properties.engagement_time_msec, 4200);
    assert.equal(got[0]!.properties.exit_page, '/unload-beacon');
    // route bypass라 M1으로는 안 잡히고 M2 hook(stash 회수)으로만 잡힌다
    const reqs = requests.filter((r) => r.scenarioId === id && r.url.includes('en=session_end'));
    assert.deepEqual(reqs.map((r) => r.source), ['hook'], `${id}: hook 소스 1건`);
  }
  assert.deepEqual(findings, [], JSON.stringify(findings, null, 2));
  assert.equal(exitCodeFor(spec, findings, runs), 0);
});
