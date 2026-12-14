import { test, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn, ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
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

// storage_state: 로그인 쿠키가 있어야 mypage_view가 나가는 demo-shop /mypage로 검증.
// 상대경로는 설정 파일 디렉터리 기준, 파일 내용은 오류·리포트에 남기지 않는다.
test('E2E: storage_state 없으면 mypage_view 누락(E100), 있으면 통과', { timeout: 60000 }, async () => {
  const yaml = (extra: string) => `
version: 1
base_url: "http://127.0.0.1:${PORT}"
provider: ga4
measurement_ids: ["G-DEMO12345"]
${extra}
policy: { undocumented: off }
scenarios:
  - id: mypage
    path: "/mypage"
    steps: [{ action: wait_ms, ms: 300 }]
    expect_events: [mypage_view]
events:
  mypage_view:
    max_fires: 1
    required: { member_tier: { type: string, enum: [gold, silver] } }
`;
  // 없음: 로그인 필요 화면이라 이벤트 누락
  const anon = parseSpec(yaml(''));
  const anonOut = await runAll(anon);
  const anonFindings = judge(anon, anonOut.runs, anonOut.events, anonOut.decodeErrors).findings;
  assert.deepEqual(anonFindings.map((f) => f.code), ['E100'], JSON.stringify(anonFindings, null, 2));

  // 있음: 설정 파일 옆 auth.json을 상대경로로 지정
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eventproof-auth-'));
  try {
    fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({
      cookies: [{
        name: 'demo_session', value: 'test-secret-value', domain: '127.0.0.1', path: '/',
        expires: -1, httpOnly: false, secure: false, sameSite: 'Lax',
      }],
      origins: [],
    }));
    const cfg = path.join(dir, 'eventproof.yaml');
    fs.writeFileSync(cfg, yaml('storage_state: ./auth.json'));
    const spec = loadSpec(cfg);
    assert.equal(spec.storage_state, path.join(dir, 'auth.json'), '설정 파일 기준 상대경로 해석');
    const out = await runAll(spec);
    const findings = judge(spec, out.runs, out.events, out.decodeErrors).findings;
    assert.deepEqual(findings, [], JSON.stringify(findings, null, 2));
    assert.equal(exitCodeFor(spec, findings, out.runs), 0);
    assert.equal(JSON.stringify(out.events).includes('test-secret-value'), false, '쿠키 값이 이벤트/리포트 데이터에 새면 안 됨');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('storage_state 파일 없음/형식 오류는 설정 오류, 내용 비노출', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eventproof-auth-'));
  try {
    const cfg = path.join(dir, 'eventproof.yaml');
    const base = (p: string) => `version: 1\nbase_url: "http://127.0.0.1:${PORT}"\nprovider: ga4\nstorage_state: ${p}\nscenarios: [{ id: s, path: "/", steps: [], expect_events: [] }]\nevents: {}\n`;
    fs.writeFileSync(cfg, base('./missing.json'));
    assert.throws(() => loadSpec(cfg), /storage_state 파일을 찾을 수 없습니다/);
    fs.writeFileSync(path.join(dir, 'bad.json'), 'not-json-secret');
    fs.writeFileSync(cfg, base('./bad.json'));
    assert.throws(() => loadSpec(cfg), (e: any) => /올바른 JSON이 아닙니다/.test(e.message) && !e.message.includes('not-json-secret'));
    fs.writeFileSync(path.join(dir, 'shape.json'), JSON.stringify({ cookies: 'nope-secret' }));
    fs.writeFileSync(cfg, base('./shape.json'));
    assert.throws(() => loadSpec(cfg), (e: any) => /형식이 올바르지 않습니다/.test(e.message) && !e.message.includes('nope-secret'));
    fs.writeFileSync(cfg, base('123'));
    assert.throws(() => loadSpec(cfg), /storage_state는 .*문자열/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('E2E: 스마트 웨이트 — 수동 wait 없이 지연 이벤트를 기다리고, 상한을 넘으면 기존 판정(E100)', { timeout: 60000 }, async () => {
  const mk = (extra: string) => parseSpec(`
version: 1
base_url: "http://127.0.0.1:${PORT}"
provider: ga4
measurement_ids: ["G-DEMO12345"]
${extra}
scenarios:
  - id: delayed
    path: "/delayed-event?delay=2500"
    steps: [{ action: wait_for, selector: "[data-testid=delayed-armed]" }]
    expect_events: [delayed_view]
events:
  delayed_view:
    max_fires: 1
    required: { delay_ms: { type: number, min: 0 } }
`);
  // 기본 스마트 웨이트(8s): wait_ms 스텝 없이 2.5초 지연 이벤트를 잡는다
  const spec = mk('');
  const out = await runAll(spec);
  const findings = judge(spec, out.runs, out.events, out.decodeErrors).findings;
  assert.deepEqual(findings, [], JSON.stringify(findings, null, 2));
  assert.ok(out.events.some((e) => e.name === 'delayed_view'), '지연 이벤트 캡처');
  // 상한을 짧게 잡으면 타임아웃 후 기존 판정 그대로 E100
  const spec2 = mk('capture: { flush_timeout_ms: 300 }');
  const out2 = await runAll(spec2);
  const findings2 = judge(spec2, out2.runs, out2.events, out2.decodeErrors).findings;
  assert.deepEqual(findings2.map((f) => f.code), ['E100'], JSON.stringify(findings2, null, 2));
});
