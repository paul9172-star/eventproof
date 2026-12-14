import { test } from 'node:test';
import assert from 'node:assert';
import { checkSchema, exitCodeFor, GA4_ECOMMERCE_EVENTS, isSdkAutoEvent, judge, SDK_AUTO_EVENTS } from '../src/core/judge';
import { parseSpec } from '../src/core/spec';
import { NormalizedEvent, ScenarioRun, Spec } from '../src/core/types';

const specYaml = `
version: 1
base_url: "http://127.0.0.1:4173"
provider: ga4
measurement_ids: ["G-DEMO12345"]
scenarios:
  - id: checkout
    path: /checkout
    steps: [{ action: click, selector: "[data-testid=pay-button]" }]
    expect_events: [purchase]
    forbid_events: [purchase_done]
events:
  purchase:
    max_fires: 1
    required:
      transaction_id: { type: string, non_empty: true }
      value: { type: number, min: 0 }
      currency: { type: string, enum: [KRW, USD] }
      items: { type: array, min_items: 1 }
    optional:
      coupon_code: { type: string, regex: "^[A-Z0-9]{4,12}$" }
  old_event: { deprecated: true }
`;
const spec: Spec = parseSpec(specYaml);
const run = (over: Partial<ScenarioRun> = {}): ScenarioRun => ({
  id: 'checkout', spec: spec.scenarios[0]!, startedAt: 0, endedAt: 1000, steps: [], blocked: [], ...over,
});
const ev = (name: string, properties: Record<string, unknown> = {}, over: Partial<NormalizedEvent> = {}): NormalizedEvent => ({
  name, properties, meta: { tid: 'G-DEMO12345' }, fidelity: 'wire', provider: 'ga4',
  requestId: 'r1', eventIndex: 0, ts: 500, scenarioId: 'checkout', stepIndex: 0,
  rawUrl: 'http://127.0.0.1/g/collect', rawPreview: 'en=' + name, ...over,
});
const good = () => ev('purchase', { transaction_id: 'T-1', value: 24000, currency: 'KRW', items: [{ id: 'a' }] });
const codes = (r: ReturnType<typeof judge>) => r.findings.map((f) => f.code);

test('정상 패킷은 결함 0, exit 0', () => {
  const r = judge(spec, [run()], [good()], []);
  assert.deepEqual(r.findings, []);
  assert.equal(exitCodeFor(spec, r.findings, [run()]), 0);
});

test('E100 MISSING: 기대 이벤트 0건', () => {
  assert.deepEqual(codes(judge(spec, [run()], [], [])), ['E100']);
});

test('E010 CLICK_BLOCKED: 가려짐은 E100이 아니라 E010, exit 3', () => {
  const blockedRun = run({ blocked: [{ stepIndex: 0, selector: '[data-testid=pay-button]', covering: 'div.cookie-banner', coveragePct: 100 }] });
  const r = judge(spec, [blockedRun], [], []);
  assert.deepEqual(codes(r), ['E010']);
  assert.match(r.findings[0]!.message, /다른 요소에 가려 클릭 불가/);
  assert.match(r.findings[0]!.hint!, /트래킹 코드 누락이 아닙니다/);
  assert.equal(r.findings[0]!.category, 'INFRA');
  assert.equal(exitCodeFor(spec, r.findings, [blockedRun]), 3);
});

test('E200 필수 키 누락 / E201 ep. 문자열 금액 / E203 enum / E204 regex / E205 범위', () => {
  const bad = ev('purchase', { transaction_id: 'T-1', value: '24,000원', currency: 'krw', items: [], coupon_code: 'welcome10' },
    { stringParams: ['value', 'currency'] });
  const r = judge(spec, [run()], [bad], []);
  assert.ok(codes(r).includes('E201'));
  assert.ok(codes(r).includes('E203'));
  assert.ok(codes(r).includes('E204'));
  assert.ok(codes(r).includes('E205')); // items min_items
  const missing = ev('purchase', { transaction_id: 'T-1', value: 1, items: [{}] });
  assert.ok(codes(judge(spec, [run()], [missing], [])).includes('E200'));
  const neg = ev('purchase', { transaction_id: 'T-1', value: -5, currency: 'KRW', items: [{}] });
  assert.ok(codes(judge(spec, [run()], [neg], [])).includes('E205'));
  const empty = ev('purchase', { transaction_id: '', value: 1, currency: 'KRW', items: [{}] });
  assert.ok(codes(judge(spec, [run()], [empty], [])).includes('E202'));
});

test('gtag items 버림 힌트: GA4 비이커머스 이벤트의 필수 items 누락에만 붙는다', () => {
  const requiredItems = { required: { items: { type: 'array' as const, min_items: 1 } } };
  const hint = /gtag가 비이커머스 이벤트의 items를 버렸을 가능성\(view_cart 등 이커머스 이벤트명 확인\)/;

  const dropped = checkSchema(spec, 'checkout', 'cart_view', requiredItems, ev('cart_view'));
  assert.deepEqual(dropped.map((f) => f.code), ['E200']);
  assert.match(dropped[0]!.message, hint);
  assert.match(dropped[0]!.hint!, hint);

  // 이커머스 이벤트의 items 누락은 호출부 문제로 보고 일반 힌트만 준다.
  for (const name of ['purchase', 'view_cart']) {
    const findings = checkSchema(spec, 'checkout', name, requiredItems, ev(name));
    assert.deepEqual(findings.map((f) => f.code), ['E200']);
    assert.doesNotMatch(findings[0]!.message, hint);
    assert.doesNotMatch(findings[0]!.hint!, hint);
  }

  // 같은 이벤트명이라도 GA4 패킷이 아니면 gtag 동작으로 추정하지 않는다.
  const amplitude = checkSchema(
    spec, 'checkout', 'cart_view', requiredItems,
    ev('cart_view', {}, { provider: 'amplitude' }),
  );
  assert.doesNotMatch(amplitude[0]!.message, hint);
  assert.doesNotMatch(amplitude[0]!.hint!, hint);

  // 선택 파라미터이거나 items가 실제로 도착한 경우에는 힌트를 붙이지 않는다.
  assert.deepEqual(
    checkSchema(spec, 'checkout', 'cart_view', { optional: requiredItems.required }, ev('cart_view')),
    [],
  );
  const emptyItems = checkSchema(spec, 'checkout', 'cart_view', requiredItems, ev('cart_view', { items: [] }));
  assert.deepEqual(emptyItems.map((f) => f.code), ['E205']);
  assert.doesNotMatch(emptyItems[0]!.message, hint);

  // items가 아닌 필수 파라미터 누락에도 붙이지 않는다.
  const otherProp = checkSchema(
    spec, 'checkout', 'cart_view',
    { required: { cart_id: { type: 'string' as const } } },
    ev('cart_view'),
  );
  assert.doesNotMatch(otherProp[0]!.message, hint);
  assert.doesNotMatch(otherProp[0]!.hint!, hint);

  assert.ok(GA4_ECOMMERCE_EVENTS.has('view_cart'));
  assert.ok(GA4_ECOMMERCE_EVENTS.has('purchase'));
  assert.equal(GA4_ECOMMERCE_EVENTS.has('cart_view'), false);
});

test('JSON 숫자 문자열은 lenient면 I910, ep. 문자열은 무조건 E201', () => {
  const jsonStr = ev('purchase', { transaction_id: 'T', value: '24000', currency: 'KRW', items: [{}] });
  assert.deepEqual(codes(judge(spec, [run()], [jsonStr], [])), ['I910']);
  const epStr = ev('purchase', { transaction_id: 'T', value: '24000', currency: 'KRW', items: [{}] }, { stringParams: ['value'] });
  assert.deepEqual(codes(judge(spec, [run()], [epStr], [])), ['E201']);
});

test('E300 중복 발사 / W400 미등록 / W402 금지 / W401 deprecated', () => {
  const r = judge(spec, [run()], [good(), good(), ev('purchase_done'), ev('mystery'), ev('old_event')], []);
  const c = codes(r);
  for (const code of ['E300', 'W400', 'W402', 'W401']) assert.ok(c.includes(code as any), code);
});


test('SDK 자동 이벤트 기본 허용: GA4/Amplitude/Mixpanel 자동 이벤트는 W400 제외', () => {
  const autoEvents = [
    ev('first_visit'), ev('session_start'), ev('user_engagement'), ev('page_view'),
    ev('scroll'), ev('click', { outbound: true }), ev('view_search_results'),
    ev('video_start'), ev('video_progress'), ev('video_complete'), ev('file_download'),
    ev('form_start'), ev('form_submit'),
    ev('[Amplitude] Page Viewed', {}, { provider: 'amplitude' }),
    ev('[Amplitude] Form Submitted', {}, { provider: 'amplitude' }),
    ev('session_end', {}, { provider: 'amplitude' }),
    ev('$mp_web_page_view', {}, { provider: 'mixpanel' }),
    ev('$mp_click', {}, { provider: 'mixpanel' }),
    ev('$mp_page_leave', {}, { provider: 'mixpanel' }),
  ];
  const r = judge(spec, [run()], [good(), ...autoEvents, ev('mystery')], []);
  assert.deepEqual(r.findings.map((f) => [f.code, f.event]), [['W400', 'mystery']]);
  assert.ok(SDK_AUTO_EVENTS.ga4.has('user_engagement'));
  assert.ok(isSdkAutoEvent({ provider: 'amplitude', name: '[Amplitude] Future Autocapture', properties: {} }));
  assert.ok(isSdkAutoEvent({ provider: 'mixpanel', name: '$mp_future_autocapture', properties: {} }));

  // 같은 이름이라도 수동 click/custom page_view까지 숨기지는 않는다.
  const manual = judge(spec, [run()], [
    good(), ev('click'), ev('page_view', {}, { provider: 'custom' }),
  ], []);
  assert.deepEqual(
    manual.findings.filter((f) => f.code === 'W400').map((f) => f.event).sort(),
    ['click', 'page_view'],
  );
});

test('policy.allow_sdk_auto_events: false면 자동 이벤트도 W400, 잘못된 값은 설정 오류', () => {
  const strict = parseSpec(`${specYaml}\npolicy: { allow_sdk_auto_events: false }\n`);
  assert.equal(strict.policy.allow_sdk_auto_events, false);
  const r = judge(strict, [run()], [good(), ev('user_engagement'), ev('page_view')], []);
  assert.deepEqual(
    r.findings.filter((f) => f.code === 'W400').map((f) => f.event).sort(),
    ['page_view', 'user_engagement'],
  );
  assert.equal(parseSpec(specYaml).policy.allow_sdk_auto_events, true);
  assert.throws(
    () => parseSpec(`${specYaml}\npolicy: { allow_sdk_auto_events: "false" }\n`),
    /allow_sdk_auto_events/,
  );

  // 택소노미에 명시한 자동 이벤트는 허용 목록보다 택소노미 판정이 우선한다.
  const explicit = parseSpec(specYaml.replace(
    '  old_event: { deprecated: true }',
    '  old_event: { deprecated: true }\n  page_view: { deprecated: true }',
  ));
  assert.deepEqual(codes(judge(explicit, [run()], [good(), ev('page_view')], [])), ['W401']);
});

test('E500 측정 ID 불일치', () => {
  const wrong = good(); wrong.meta = { tid: 'G-STAGING' };
  assert.ok(codes(judge(spec, [run()], [wrong], [])).includes('E500'));
});

test('디코딩 실패 시 I900 + needsReview, MISSING 힌트에 신뢰 불가 표시', () => {
  const r = judge(spec, [run()], [], [{ requestId: 'r9', url: 'u', reason: 'JSON 파싱 실패', scenarioId: 'checkout' }]);
  assert.ok(codes(r).includes('I900'));
  assert.equal(r.needsReview, true);
  assert.match(r.findings.find((f) => f.code === 'E100')!.hint!, /신뢰할 수 없습니다/);
});

test('인프라 실패 시나리오는 MISSING으로 오보하지 않는다', () => {
  const r = judge(spec, [run({ infraError: '접속 실패' })], [], []);
  assert.deepEqual(r.findings, []);
  assert.equal(exitCodeFor(spec, r.findings, [run({ infraError: 'x' })]), 3);
});

test('커버리지: 미도달 목록', () => {
  const r = judge(spec, [run()], [good()], []);
  assert.equal(r.coverage.covered, 1);
  assert.equal(r.coverage.total, 1); // deprecated 제외
});

test('설정 오류: 없는 이벤트 참조, version 불일치', () => {
  assert.throws(() => parseSpec(specYaml.replace('expect_events: [purchase]', 'expect_events: [nope]')), /택소노미/);
  assert.throws(() => parseSpec(specYaml.replace('version: 1', 'version: 2')), /version/);
});
