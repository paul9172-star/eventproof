import { test, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn, ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadSpec, parseSpec } from '../src/core/spec';
import { exitCodeFor, judge } from '../src/core/judge';
import { chromium } from 'playwright-core';
import { applyScreenshotInputMask, applyScreenshotMask, canonicalBodyKey, createCopyPairer, findChromium, runAll } from '../src/runner/runner';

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

// 종료 플러시: goto 스텝 없이 시나리오가 끝나도, 컨텍스트를 닫기 전에 같은 origin
// 빈 페이지로 이동해 pagehide 비콘을 발생시키고 stash에서 회수한다.
// 빈 페이지는 route가 응답하므로 page_view 등 부작용 이벤트가 없어야 한다.
// capture.unload_flush: false면 플러시 이동을 하지 않는다. 다만 컨텍스트 종료 시
// pagehide 비콘이 route 인터셉트에 잡히는지는 Chromium 환경마다 달라(로컬은 우회,
// CI는 포착) opt-out에서 비콘 유무 자체는 단정하지 않는다.
test('E2E: goto 없이 종료만으로 언로드 비콘을 회수한다 (unload_flush opt-out 포함)', { timeout: 60000 }, async () => {
  const yaml = (capture: string) => `
version: 1
base_url: "http://127.0.0.1:${PORT}"
provider: ga4
measurement_ids: ["G-DEMO12345"]
capture: { settle_ms: 400, flush_timeout_ms: 3000${capture} }
policy: { undocumented: off }
scenarios:
  - id: unload-end-params
    path: "/unload-beacon"
    steps:
      - { action: wait_for, selector: "[data-testid=beacon-armed]" }
    expect_events: [session_end]
  - id: unload-end-blob
    path: "/unload-beacon?blob=1"
    steps:
      - { action: wait_for, selector: "[data-testid=beacon-armed]" }
    expect_events: [session_end]
events:
  session_end:
    max_fires: 1
    required:
      engagement_time_msec: { type: number, min: 0 }
      exit_page: { type: string, non_empty: true }
`;
  const spec = parseSpec(yaml(''));
  const { runs, events, decodeErrors, requests } = await runAll(spec);
  const { findings } = judge(spec, runs, events, decodeErrors);
  for (const id of ['unload-end-params', 'unload-end-blob']) {
    const got = events.filter((e) => e.scenarioId === id && e.name === 'session_end');
    assert.equal(got.length, 1, `${id}: 종료 플러시로 session_end 정확히 1건`);
    assert.equal(got[0]!.properties.engagement_time_msec, 4200);
    const reqs = requests.filter((r) => r.scenarioId === id && r.url.includes('en=session_end'));
    assert.deepEqual(reqs.map((r) => r.source), ['hook'], `${id}: hook 소스 1건`);
  }
  // 빈 페이지 이동이 page_view/product_list_view 같은 부작용 이벤트를 만들면 안 된다
  assert.deepEqual(events.filter((e) => e.name !== 'session_end'), [], '종료 플러시 부작용 이벤트 없음');
  assert.deepEqual(findings, [], JSON.stringify(findings, null, 2));
  assert.equal(exitCodeFor(spec, findings, runs), 0);
  assert.deepEqual(runs.map((r) => r.unloadFlushed), [true, true], '기본값에서는 종료 플러시 수행');

  // opt-out: unload_flush: false면 플러시 이동 자체를 하지 않는다.
  // 종료 비콘이 route에 잡히는 환경에서는 session_end가 캡처될 수도 있으므로
  // 유무를 단정하지 않고, 판정이 캡처 결과와 일치하는지만 검증한다.
  const offSpec = parseSpec(yaml(', unload_flush: false'));
  const off = await runAll(offSpec);
  assert.deepEqual(off.runs.map((r) => r.unloadFlushed ?? false), [false, false], 'opt-out 시 플러시 이동 없음');
  const offFindings = judge(offSpec, off.runs, off.events, off.decodeErrors).findings;
  const missing = ['unload-end-params', 'unload-end-blob']
    .filter((id) => !off.events.some((e) => e.scenarioId === id && e.name === 'session_end'));
  assert.deepEqual(
    offFindings.map((f) => f.code),
    missing.map(() => 'E100'),
    `캡처 못 한 시나리오만 E100이어야 한다: ${JSON.stringify(offFindings, null, 2)}`,
  );

  // 잘못된 옵션 값은 설정 오류
  assert.throws(() => parseSpec(yaml(', unload_flush: "false"')), /unload_flush/);
});

// 늦은 복사본 짝짓기: beforeunload keepalive fetch는 route(M1)가 즉시 보지만,
// hook(M2) 복사본은 binding 유실(재현 페이지가 언로드 중 호출을 버림)로 stash에만
// 남아 느린 다음 페이지(2.2초 지연)에서 회수된다. 같은 발사가 2건(E300)으로
// 세어지면 안 된다.
test('E2E: 늦게 회수된 hook 복사본이 route 복사본과 짝지어져 1건으로 센다', { timeout: 60000 }, async () => {
  const spec = loadSpec(path.join(__dirname, '..', '..', 'examples', 'demo-shop-late-copy.eventproof.yaml'));
  spec.base_url = `http://127.0.0.1:${PORT}`;
  const { runs, events, decodeErrors, requests } = await runAll(spec);
  const { findings } = judge(spec, runs, events, decodeErrors);
  const got = events.filter((e) => e.name === 'late_exit');
  assert.equal(got.length, 1, `late_exit 정확히 1건이어야 한다: ${JSON.stringify(got, null, 2)}`);
  assert.equal(got[0]!.properties.exit_page, '/late-copy');
  const reqs = requests.filter((r) => r.url.includes('en=late_exit'));
  assert.equal(reqs.length, 1, `요청도 1건으로 짝지어져야 한다: ${JSON.stringify(reqs.map((r) => r.source))}`);
  assert.equal(findings.some((f) => f.code === 'E300'), false, '가짜 E300이 뜨면 안 됨');
  assert.deepEqual(findings, [], JSON.stringify(findings, null, 2));
  assert.equal(exitCodeFor(spec, findings, runs), 0);
});

test('createCopyPairer: 늦게 회수된 hook 복사본도 보낸 시각으로 route와 짝짓고, 진짜 더블파이어는 2건', () => {
  const late = createCopyPairer(1500);
  assert.equal(late('route', 'k', 1_000), false);
  // stash 회수본: 다음 페이지에서 5초 뒤 도착하지만 보낸 시각(t)은 route와 같다
  assert.equal(late('hook', 'k', 1_010), true);

  const twice = createCopyPairer(1500);
  const kept = [['route', 0], ['hook', 2], ['route', 300], ['hook', 305]]
    .filter(([src, ts]) => !twice(src as 'route' | 'hook', 'k', ts as number)).length;
  assert.equal(kept, 2);

  // 창 밖의 반대쪽 복사본은 다른 발사로 본다
  const apart = createCopyPairer(1500);
  assert.equal(apart('route', 'k', 0), false);
  assert.equal(apart('hook', 'k', 5_000), false);
});

test('canonicalBodyKey: multipart↔urlencoded, JSON 키 순서, GA4 배치 줄 표기 차이를 흡수한다', () => {
  const boundary = '----WebKitFormBoundary7MA4YWxkTrZu0gW';
  const multipart = [
    `--${boundary}`, 'Content-Disposition: form-data; name="ep.transport"', '', 'formdata',
    `--${boundary}`, 'Content-Disposition: form-data; name="epn.value"', '', '1',
    `--${boundary}--`, '',
  ].join('\r\n');
  assert.equal(
    canonicalBodyKey(Buffer.from(multipart)),
    canonicalBodyKey(Buffer.from('epn.value=1&ep.transport=formdata')),
  );
  assert.equal(
    canonicalBodyKey(Buffer.from('{"b":2,"a":{"y":1,"x":2}}')),
    canonicalBodyKey(Buffer.from('{ "a": { "x": 2, "y": 1 }, "b": 2 }')),
  );
  assert.notEqual(
    canonicalBodyKey(Buffer.from('ep.transport=blob&epn.value=1')),
    canonicalBodyKey(Buffer.from('ep.transport=blob&epn.value=2')),
    '값이 다르면 다른 요청이다',
  );
  assert.equal(canonicalBodyKey(null), '');
});

// M2 hook이 Blob/FormData/Request 본문을 빈 값으로 기록하면 M1(route) 복사본과
// 중복 제거 키(url|body)가 어긋나, 쿼리에 en이 실린 GA4 패킷이 2건으로 세어져
// 가짜 E300이 뜬다. 전송 방식이 달라도 1건, 진짜 더블파이어만 2건이어야 한다.
test('E2E: Blob·FormData·Request·XHR 전송도 M1/M2 중복 제거로 1건만 센다', { timeout: 60000 }, async () => {
  const scenario = (variant: string, steps: string) => `
  - id: hook-${variant}
    path: "/hook-bodies?variant=${variant}"
    steps: ${steps}
    expect_events: [hook_view]`;
  const waitDone = '[{ action: wait_for, selector: "[data-testid=hook-done]" }]';
  const spec = parseSpec(`
version: 1
base_url: "http://127.0.0.1:${PORT}"
provider: ga4
measurement_ids: ["G-DEMO12345"]
capture: { settle_ms: 400, flush_timeout_ms: 3000 }
policy: { undocumented: off }
scenarios:${scenario('blob', waitDone)}${scenario('formdata', waitDone)}${scenario('request', waitDone)}${scenario('xhr', waitDone)}
  - id: hook-xhr-unload
    path: "/hook-bodies?variant=xhr-unload"
    steps:
      - { action: wait_for, selector: "[data-testid=hook-done]" }
      - { action: goto, path: "/" }
    expect_events: [hook_view]${scenario('double', waitDone)}
events:
  hook_view:
    max_fires: 1
    required:
      transport: { type: string, enum: [blob, formdata, request, xhr, xhr-unload, double] }
      value: { type: number, min: 0 }
`);
  const { runs, events, decodeErrors } = await runAll(spec);
  for (const variant of ['blob', 'formdata', 'request', 'xhr', 'xhr-unload']) {
    const got = events.filter((e) => e.scenarioId === `hook-${variant}` && e.name === 'hook_view');
    assert.equal(got.length, 1, `${variant}: hook_view 정확히 1건 (가짜 E300 없음)`);
    assert.equal(got[0]!.properties.transport, variant, `${variant}: 본문 파라미터까지 디코딩`);
    assert.equal(got[0]!.properties.value, 1);
  }
  const doubled = events.filter((e) => e.scenarioId === 'hook-double' && e.name === 'hook_view');
  assert.equal(doubled.length, 2, '진짜 더블파이어는 여전히 2건');
  const { findings } = judge(spec, runs, events, decodeErrors);
  assert.deepEqual(findings.map((f) => [f.scenarioId, f.code]), [['hook-double', 'E300']],
    JSON.stringify(findings, null, 2));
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

// 세션 만료 감지: 만료된 storage_state로 로그인 화면에 떨어지면 E100에 구분 표시하고,
// 원래 로그인 화면 검사·결제 비밀번호 필드 같은 오탐 케이스에는 붙이지 않는다.
test('E2E: 만료 세션은 E100에 세션 만료 의심 표시, 오탐 케이스는 제외', { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eventproof-expired-'));
  process.env.EVENTPROOF_TEST_USERNAME = 'demo-user';
  process.env.EVENTPROOF_TEST_PASSWORD = 'wrong-password';
  try {
    // 쿠키가 없는(만료된 것과 같은) storage_state
    fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ cookies: [], origins: [] }));
    const cfg = path.join(dir, 'eventproof.yaml');
    fs.writeFileSync(cfg, `
version: 1
base_url: "http://127.0.0.1:${PORT}"
provider: ga4
measurement_ids: ["G-DEMO12345"]
storage_state: ./auth.json
capture: { settle_ms: 400, flush_timeout_ms: 600 }
policy: { undocumented: off }
scenarios:
  - id: expired-mypage
    path: "/mypage"
    steps: [{ action: wait_ms, ms: 200 }]
    expect_events: [mypage_view]
  - id: intended-login
    path: "/login"
    steps: [{ action: wait_ms, ms: 200 }]
    expect_events: [mypage_view]
  - id: checkout-password
    path: "/checkout"
    steps: [{ action: wait_ms, ms: 200 }]
    expect_events: [mypage_view]
events:
  mypage_view:
    max_fires: 1
    required: { member_tier: { type: string, enum: [gold, silver] } }
`);
    const spec = loadSpec(cfg);
    const out = await runAll(spec);
    const findings = judge(spec, out.runs, out.events, out.decodeErrors).findings;
    const byScenario = new Map(findings.map((f) => [f.scenarioId, f]));
    assert.match(byScenario.get('expired-mypage')!.message, /세션 만료 의심/);
    assert.match(byScenario.get('expired-mypage')!.hint!, /storage_state 재발급/);
    assert.doesNotMatch(byScenario.get('intended-login')!.message, /세션 만료 의심/, '원래 로그인 화면 검사는 오탐 제외');
    assert.doesNotMatch(byScenario.get('checkout-password')!.message, /세션 만료 의심/, '결제 비밀번호 필드는 오탐 제외');

    // login 스텝 제출 뒤에도 로그인 화면에 머물면 같은 구분 표시
    const loginSpec = parseSpec(`
version: 1
base_url: "http://127.0.0.1:${PORT}"
provider: ga4
measurement_ids: ["G-DEMO12345"]
capture: { settle_ms: 400, flush_timeout_ms: 600 }
policy: { undocumented: off }
scenarios:
  - id: login-failed
    path: "/"
    steps:
      - action: login
        url: "/login"
        username: env:EVENTPROOF_TEST_USERNAME
        password: env:EVENTPROOF_TEST_PASSWORD
        username_selector: "[data-testid=login-username]"
        password_selector: "[data-testid=login-password]"
        submit_selector: "[data-testid=login-submit]"
    expect_events: [mypage_view]
events:
  mypage_view: { max_fires: 1 }
`);
    const loginOut = await runAll(loginSpec);
    const loginFinding = judge(loginSpec, loginOut.runs, loginOut.events, loginOut.decodeErrors).findings[0]!;
    assert.equal(loginFinding.code, 'E100');
    assert.match(loginFinding.message, /세션 만료 의심/);
  } finally {
    delete process.env.EVENTPROOF_TEST_USERNAME;
    delete process.env.EVENTPROOF_TEST_PASSWORD;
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

// 스크린샷 개인정보 보호: 촬영 직전 입력 필드(input/textarea/select/password,
// contenteditable, iframe·Shadow DOM 포함)를 블러 처리하고 촬영 후 원복한다.
// 레이아웃을 바꾸지 않으므로 E010 가려짐 판정에도 영향이 없어야 한다.
test('스크린샷 입력 필드 블러: 적용·복원, 값과 레이아웃 불변', { timeout: 60000 }, async () => {
  const browser = await chromium.launch({ executablePath: findChromium(), args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${PORT}/checkout?bugs=1`);
    await page.evaluate(() => {
      const host = document.createElement('div');
      host.id = 'shadow-host';
      host.attachShadow({ mode: 'open' }).innerHTML = '<input id="shadow-input" value="shadow-secret">';
      document.body.appendChild(host);
      const frame = document.createElement('iframe');
      frame.srcdoc = '<input id="frame-input" value="frame-secret">';
      document.body.appendChild(frame);
      const editable = document.createElement('div');
      editable.contentEditable = 'true';
      editable.textContent = 'editable-secret';
      document.body.appendChild(editable);
    });
    await page.waitForTimeout(300);
    const fieldState = () => page.evaluate(() => {
      const sels = ['[data-testid=buyer-email]', '[data-testid=buyer-password]', '[data-testid=delivery-note]', '[data-testid=pay-method]'];
      const fields = sels.map((s) => {
        const el = document.querySelector(s) as HTMLInputElement;
        const r = el.getBoundingClientRect();
        return { filter: getComputedStyle(el).filter, color: getComputedStyle(el).color, value: el.value, x: r.x, y: r.y, w: r.width, h: r.height };
      });
      const shadow = document.querySelector('#shadow-host')!.shadowRoot!.querySelector('input')!;
      const frameDoc = document.querySelector('iframe')!.contentDocument!;
      const editable = document.querySelector('[contenteditable]') as HTMLElement;
      const btn = document.querySelector('[data-testid=pay-button]')!.getBoundingClientRect();
      const top = document.elementFromPoint(btn.left + btn.width / 2, btn.top + btn.height / 2);
      return {
        fields,
        shadowFilter: getComputedStyle(shadow).filter,
        frameFilter: getComputedStyle(frameDoc.querySelector('input')!).filter,
        editableFilter: getComputedStyle(editable).filter,
        covering: top?.className ?? '',
      };
    });
    const before = await fieldState();
    assert.ok(before.fields.every((f) => f.filter === 'none'), '적용 전에는 블러 없음');
    const shotBefore = await page.screenshot({ type: 'png' });

    const restore = await applyScreenshotInputMask(page);
    const during = await fieldState();
    for (const f of during.fields) {
      assert.match(f.filter, /blur\(12px\)/, '입력 필드 블러 적용');
      assert.equal(f.color, 'rgba(0, 0, 0, 0)', '텍스트 투명 처리');
    }
    assert.match(during.shadowFilter, /blur\(12px\)/, 'Shadow DOM 입력 필드 블러');
    assert.match(during.frameFilter, /blur\(12px\)/, 'iframe 입력 필드 블러');
    assert.match(during.editableFilter, /blur\(12px\)/, 'contenteditable 블러');
    // 값·레이아웃·가려짐 판정 대상은 그대로여야 한다
    assert.deepEqual(during.fields.map((f) => f.value), before.fields.map((f) => f.value), '값 불변');
    assert.deepEqual(
      during.fields.map((f) => [f.x, f.y, f.w, f.h]),
      before.fields.map((f) => [f.x, f.y, f.w, f.h]),
      '레이아웃 불변',
    );
    assert.match(String(during.covering), /cookie-banner/, '가려짐 상태 불변');
    const shotDuring = await page.screenshot({ type: 'png' });
    assert.notDeepEqual(shotDuring, shotBefore, '마스킹이 스크린샷 픽셀에 반영됨');

    await restore();
    const after = await fieldState();
    assert.ok(after.fields.every((f) => f.filter === 'none'), '복원 후 블러 제거');
    assert.equal(after.shadowFilter, 'none', 'Shadow DOM 복원');
    assert.equal(after.frameFilter, 'none', 'iframe 복원');
  } finally {
    await browser.close().catch(() => {});
  }
});


// E1: 스크린샷 글자 흐리기 기본값. report.screenshot blur-text(기본)/inputs/off와
// screenshot_mask 선택자, 잘못된 값은 설정 오류.
test('report.screenshot: 기본 blur-text, 잘못된 값·마스킹 선택자는 설정 오류', () => {
  const yaml = (report: string) => `
version: 1
base_url: "http://127.0.0.1:${PORT}"
provider: ga4
${report}
scenarios:
  - id: s1
    path: "/"
    steps: []
    expect_events: [page_view]
events:
  page_view: { max_fires: 1 }
`;
  assert.deepEqual(parseSpec(yaml('')).report, { screenshot: 'blur-text', screenshot_mask: [] }, '기본값은 blur-text');
  assert.deepEqual(
    parseSpec(yaml('report: { screenshot: inputs, screenshot_mask: [".banner"] }')).report,
    { screenshot: 'inputs', screenshot_mask: ['.banner'] },
  );
  assert.throws(() => parseSpec(yaml('report: { screenshot: blur }')), /report\.screenshot/);
  assert.throws(() => parseSpec(yaml('report: { screenshot_mask: ".banner" }')), /screenshot_mask/);
  assert.throws(() => parseSpec(yaml('report: { screenshot_mask: [""] }')), /screenshot_mask/);
  assert.throws(() => parseSpec(yaml('report: { unknown: 1 }')), /알 수 없는 키/);
});

test('E2E: blur-text는 일반 글자까지 흐리고, off는 촬영하지 않으며, screenshot_mask가 요소를 덮는다', { timeout: 90000 }, async () => {
  // blur-text 마스크 자체: 알려진 글자(h1)의 색·그림자와 픽셀이 바뀌고 복원된다
  const browser = await chromium.launch({ executablePath: findChromium(), args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${PORT}/checkout?bugs=1`);
    const shotBefore = await page.screenshot({ type: 'png' });
    const restore = await applyScreenshotMask(page, 'blur-text');
    const during = await page.evaluate(() => {
      const h1 = document.querySelector('h1')!;
      const banner = document.querySelector('.cookie-banner')!;
      return {
        color: getComputedStyle(h1).color,
        shadow: getComputedStyle(h1).textShadow,
        bannerRect: (() => { const r = banner.getBoundingClientRect(); return [r.width, r.height]; })(),
      };
    });
    assert.equal(during.color, 'rgba(0, 0, 0, 0)', '일반 글자 투명 처리');
    assert.match(during.shadow, /6px/, '글자 그림자로 흐리기');
    assert.ok(during.bannerRect[0]! > 0 && during.bannerRect[1]! > 0, '가린 요소의 모양·위치는 남음');
    const shotDuring = await page.screenshot({ type: 'png' });
    assert.notDeepEqual(shotDuring, shotBefore, 'blur-text가 스크린샷 픽셀에 반영됨');
    await restore();
    const after = await page.evaluate(() => getComputedStyle(document.querySelector('h1')!).color);
    assert.notEqual(after, 'rgba(0, 0, 0, 0)', '복원 후 글자 색 복귀');
  } finally {
    await browser.close().catch(() => {});
  }

  const blockedYaml = (report: string) => `
version: 1
base_url: "http://127.0.0.1:${PORT}"
provider: ga4
measurement_ids: ["G-DEMO12345"]
capture: { settle_ms: 400 }
policy: { undocumented: off }
${report}
scenarios:
  - id: blocked-shot
    path: "/checkout?bugs=1"
    steps:
      - { action: click, selector: "[data-testid=pay-button]" }
    expect_events: [purchase]
events:
  purchase: { max_fires: 1 }
`;
  // off: E010 판정과 covering 설명은 남고 스크린샷만 없다
  const off = await runAll(parseSpec(blockedYaml('report: { screenshot: off }')));
  const offBlocked = off.runs[0]!.blocked[0]!;
  assert.match(offBlocked.covering, /cookie-banner/);
  assert.equal(offBlocked.screenshotDataUrl, undefined, 'off면 스크린샷 없음');
  assert.equal(offBlocked.screenshotPath, undefined, 'off면 스크린샷 파일 없음');

  // screenshot_mask: 지정 요소가 덮인 스크린샷이 마스크 없는 것과 다르다
  const plain = await runAll(parseSpec(blockedYaml('report: { screenshot: inputs }')));
  const masked = await runAll(parseSpec(blockedYaml('report: { screenshot: inputs, screenshot_mask: [".cookie-banner"] }')));
  const plainShot = plain.runs[0]!.blocked[0]!.screenshotDataUrl;
  const maskedShot = masked.runs[0]!.blocked[0]!.screenshotDataUrl;
  assert.ok(plainShot?.startsWith('data:image/png'), 'inputs 스크린샷 첨부');
  assert.ok(maskedShot?.startsWith('data:image/png'), '마스킹 스크린샷 첨부');
  assert.notEqual(maskedShot, plainShot, 'screenshot_mask가 픽셀에 반영됨');

  // 잘못된 마스킹 선택자는 fail-closed: 판정은 남고 스크린샷만 생략된다
  const bad = await runAll(parseSpec(blockedYaml('report: { screenshot: inputs, screenshot_mask: ["[invalid"] }')));
  assert.match(bad.runs[0]!.blocked[0]!.covering, /cookie-banner/);
  assert.equal(bad.runs[0]!.blocked[0]!.screenshotDataUrl, undefined, '마스킹 실패 시 촬영 생략');
});

// login 헬퍼: 자격증명은 env:NAME 참조만, 평문은 설정 오류. 로그인 후 마이페이지 이벤트 통과.
test('E2E: login 스텝으로 로그인 후 mypage_view 통과, 비밀번호 비노출', { timeout: 60000 }, async () => {
  const secret = 'unique-login-secret-9f3a';
  process.env.EVENTPROOF_TEST_USERNAME = 'demo-user-9f3a';
  process.env.EVENTPROOF_TEST_PASSWORD = secret;
  try {
    const spec = parseSpec(`
version: 1
base_url: "http://127.0.0.1:${PORT}"
provider: ga4
measurement_ids: ["G-DEMO12345"]
capture: { settle_ms: 400 }
policy: { undocumented: off }
scenarios:
  - id: login-mypage
    path: "/"
    steps:
      - action: login
        url: "/login"
        username: env:EVENTPROOF_TEST_USERNAME
        password: env:EVENTPROOF_TEST_PASSWORD
        username_selector: "[data-testid=login-username]"
        password_selector: "[data-testid=login-password]"
        submit_selector: "[data-testid=login-submit]"
        success_selector: "[data-testid=member-only]"
    expect_events: [mypage_view]
events:
  mypage_view:
    max_fires: 1
    required: { member_tier: { type: string, enum: [gold, silver] } }
`);
    const out = await runAll(spec);
    const findings = judge(spec, out.runs, out.events, out.decodeErrors).findings;
    assert.deepEqual(findings, [], JSON.stringify(findings, null, 2));
    assert.equal(exitCodeFor(spec, findings, out.runs), 0);
    const blob = JSON.stringify({ runs: out.runs, events: out.events, requests: out.requests.map((r) => ({ url: r.url, body: r.body?.toString('utf8') })) });
    assert.equal(blob.includes(secret), false, '비밀번호가 실행 결과/리포트 데이터에 남으면 안 됨');
    assert.equal(blob.includes('demo-user-9f3a'), false, '아이디도 남으면 안 됨');
  } finally {
    delete process.env.EVENTPROOF_TEST_USERNAME;
    delete process.env.EVENTPROOF_TEST_PASSWORD;
  }
});

test('login 평문 자격증명·알 수 없는 키·환경변수 없음은 설정 오류, 값 비노출', async () => {
  const base = (login: string) => `
version: 1
base_url: "http://127.0.0.1:${PORT}"
provider: ga4
scenarios:
  - id: s
    path: "/login"
    steps:
      - action: login
${login}
    expect_events: []
events: {}
`;
  const selectors = `        username_selector: "[data-testid=login-username]"
        password_selector: "[data-testid=login-password]"
        submit_selector: "[data-testid=login-submit]"`;
  assert.throws(
    () => parseSpec(base(`        username: env:U\n        password: plain-secret-123\n${selectors}`)),
    (e: any) => /평문 자격증명/.test(e.message) && !e.message.includes('plain-secret-123'));
  assert.throws(
    () => parseSpec(base(`        username: plain-user\n        password: env:P\n${selectors}`)),
    (e: any) => /env:NAME/.test(e.message) && !e.message.includes('plain-user'));
  assert.throws(
    () => parseSpec(base(`        username: env:U\n        password: env:P\n        password_value: plain-secret-123\n${selectors}`)),
    (e: any) => /알 수 없는 키/.test(e.message) && !e.message.includes('plain-secret-123'));
  delete process.env.EVENTPROOF_MISSING_USERNAME;
  delete process.env.EVENTPROOF_MISSING_PASSWORD;
  const spec = parseSpec(base(`        username: env:EVENTPROOF_MISSING_USERNAME\n        password: env:EVENTPROOF_MISSING_PASSWORD\n${selectors}`));
  await assert.rejects(() => runAll(spec), /환경변수 EVENTPROOF_MISSING_USERNAME가 설정되지 않았습니다/);
});

// CMP 동의 헬퍼: 동의 전에는 이벤트가 없고, consent 스텝 수락 후에만 발사된다.
test('E2E: consent 스텝이 동의 배너를 수락해야 이벤트가 발사된다', { timeout: 90000 }, async () => {
  const base = (steps: string, path = '/consent') => parseSpec(`
version: 1
base_url: "http://127.0.0.1:${PORT}"
provider: ga4
measurement_ids: ["G-DEMO12345"]
capture: { settle_ms: 300 }
scenarios:
  - id: consent-flow
    path: "${path}"
    steps:
${steps}
    expect_events: [consent_granted, page_view]
events:
  consent_granted:
    max_fires: 1
    required: { consent_type: { type: string, enum: [all] } }
  page_view: { max_fires: 1 }
`);
  // 동의 없이: 이벤트 없음 → 누락
  const noConsent = base('      - { action: wait_ms, ms: 300 }');
  const out1 = await runAll(noConsent);
  assert.equal(out1.events.filter((e) => e.name === 'consent_granted').length, 0, '동의 전에는 발사 없음');
  assert.ok(judge(noConsent, out1.runs, out1.events, out1.decodeErrors).findings.some((f) => f.code === 'E100'));

  // 한국어 휴리스틱 (거부/설정 버튼은 누르지 않음)
  const ko = base('      - { action: consent }');
  const out2 = await runAll(ko);
  assert.deepEqual(judge(ko, out2.runs, out2.events, out2.decodeErrors).findings, []);
  assert.equal(out2.runs[0]!.steps[0]!.status, 'ok');
  assert.match(out2.runs[0]!.steps[0]!.detail!, /동의 수락 클릭/);

  // 영어 문구
  const en = base('      - { action: consent }', '/consent?variant=en');
  const out3 = await runAll(en);
  assert.deepEqual(judge(en, out3.runs, out3.events, out3.decodeErrors).findings, []);

  // 휴리스틱에 안 걸리는 문구는 커스텀 selector로
  const custom = base('      - { action: consent, selector: "[data-testid=cmp-accept-btn]" }', '/consent?variant=custom');
  const out4 = await runAll(custom);
  assert.deepEqual(judge(custom, out4.runs, out4.events, out4.decodeErrors).findings, []);

  // 배너 없는 페이지: 기본 optional이라 통과 (skipped), optional:false면 실패
  const noBanner = parseSpec(`
version: 1
base_url: "http://127.0.0.1:${PORT}"
provider: ga4
measurement_ids: ["G-DEMO12345"]
capture: { settle_ms: 300 }
scenarios:
  - id: no-banner
    path: "/cart"
    steps: [{ action: consent, timeout_ms: 500 }]
    expect_events: [cart_view]
events:
  cart_view: { max_fires: 1, required: { items: { type: array, min_items: 0 } } }
`);
  const out5 = await runAll(noBanner);
  assert.equal(out5.runs[0]!.steps[0]!.status, 'skipped');
  assert.deepEqual(judge(noBanner, out5.runs, out5.events, out5.decodeErrors).findings, []);

  const required = base('      - { action: consent, timeout_ms: 500, optional: false }', '/cart');
  const out6 = await runAll(required);
  assert.ok(out6.runs[0]!.infraError, 'optional:false인데 배너 없으면 실패');
});

test('consent 알 수 없는 키·잘못된 값은 설정 오류', () => {
  const base = (step: string) => `
version: 1
base_url: "http://127.0.0.1:${PORT}"
provider: ga4
scenarios: [{ id: s, path: "/", steps: [{ action: consent, ${step} }], expect_events: [] }]
events: {}
`;
  assert.throws(() => parseSpec(base('foo: 1')), /consent 스텝에 알 수 없는 키/);
  assert.throws(() => parseSpec(base('selector: ""')), /consent.*selector|selector는/);
  assert.throws(() => parseSpec(base('timeout_ms: -1')), /timeout_ms/);
  assert.throws(() => parseSpec(base('optional: "yes"')), /optional/);
});
