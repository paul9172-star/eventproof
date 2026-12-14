import { test } from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ga4Adapter } from '../src/adapters/ga4';
import { amplitudeAdapter, metaAdapter, mixpanelAdapter } from '../src/adapters/others';
import { Adapter, CapturedRequest, DecodedEvent } from '../src/core/types';

/**
 * 실제 공식 SDK 패킷 픽스처 검증 (test/fixtures/sdk-packets.json).
 * 2026-12-14 캡처: gtag.js(버전 미공개) / @amplitude/analytics-browser 2.55.0 /
 * mixpanel-browser 2.87.0. 가짜 ID만 사용, 벤더 전송 0건(route 인터셉트).
 */
interface FixtureRequest { url: string; method: string; body: string | null; bodyEncoding?: string }
interface Fixture { sdks: Record<string, { scenarios: { id: string; requests: FixtureRequest[] }[] }> }

const fixture = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', '..', 'test', 'fixtures', 'sdk-packets.json'), 'utf8'),
) as Fixture;

function requests(sdk: string, scenarioId: string): CapturedRequest[] {
  const scenario = fixture.sdks[sdk]!.scenarios.find((s) => s.id === scenarioId);
  assert.ok(scenario, `${sdk}/${scenarioId} 시나리오가 픽스처에 있어야 함`);
  return scenario.requests.map((r, i) => ({
    id: `${sdk}-${i}`, url: r.url, method: r.method, headers: {},
    body: r.body ? Buffer.from(r.body, r.bodyEncoding === 'base64' ? 'base64' : 'utf8') : null,
    ts: 0, source: 'route' as const, scenarioId, stepIndex: 0,
  }));
}

function decodeAll(adapter: Adapter, reqs: CapturedRequest[]): DecodedEvent[] {
  const out: DecodedEvent[] = [];
  for (const req of reqs) {
    if (!adapter.matches(req)) continue;
    assert.equal(adapter.decodeError?.(req) ?? null, null, `decodeError 없음: ${req.url}`);
    out.push(...adapter.decode(req));
  }
  return out;
}

test('실 SDK GA4: purchase 쿼리 패킷 (epn.value 숫자, cu→currency, pr1 items)', () => {
  const evs = decodeAll(ga4Adapter, requests('ga4', 'purchase-and-batch'));
  const purchase = evs.find((e) => e.name === 'purchase')!;
  assert.ok(purchase);
  assert.equal(purchase.properties.value, 24000);
  assert.equal(purchase.properties.currency, 'KRW');
  assert.equal(purchase.properties.transaction_id, 'T-FAKE-1');
  assert.deepEqual(purchase.properties.items, [
    { id: 'sku_9', name: 'Shoes', price: 12000, quantity: 2, brand: 'Acme', category: 'footwear' },
  ]);
  assert.equal(purchase.meta.tid, 'G-FAKE000000');
  assert.ok(!purchase.stringParams!.includes('value'), 'value는 epn(숫자 선언)이어야 함');
});

test('실 SDK GA4: 배치 본문 2줄 (cart_view epn, price_check 문자열 금액 ep)', () => {
  const evs = decodeAll(ga4Adapter, requests('ga4', 'purchase-and-batch'));
  assert.deepEqual(evs.map((e) => e.name), ['purchase', 'cart_view', 'price_check']);
  const cart = evs[1]!;
  assert.equal(cart.properties.item_count, 1);
  assert.equal(cart.properties.method, 'button');
  const priceCheck = evs[2]!;
  assert.equal(priceCheck.properties.value, '24,000원');
  assert.deepEqual(priceCheck.stringParams, ['value'], '문자열 금액은 ep.value로 나가야 함(E201 근거)');
});

test('실 SDK GA4: 기본 config page_view + sign_up', () => {
  const evs = decodeAll(ga4Adapter, requests('ga4', 'page-view-and-signup'));
  assert.deepEqual(evs.map((e) => e.name), ['page_view', 'sign_up']);
  assert.equal(evs[1]!.properties.method, 'email');
});

test('실 SDK Amplitude: 기본 배치 1건에 $identify+이벤트 2건, $identify 제외', () => {
  const reqs = requests('amplitude', 'identify-purchase-cart-batched');
  const configGets = reqs.filter((r) => r.url.includes('sr-client-cfg'));
  assert.ok(configGets.length > 0 && configGets.every((r) => !amplitudeAdapter.matches(r)),
    '원격 설정 GET은 어댑터에 매칭되면 안 됨');
  const evs = decodeAll(amplitudeAdapter, reqs);
  assert.deepEqual(evs.map((e) => e.name), ['Purchase Completed', 'Cart Viewed']);
  assert.equal(evs[0]!.properties.value, 24000);
  assert.equal(evs[0]!.properties.currency, 'KRW');
  assert.deepEqual(evs[0]!.properties.items, [{ id: 'sku_9', price: 12000 }]);
  assert.equal(evs[0]!.meta.user_id, 'fake-user-1');
});

test('실 SDK Mixpanel: /track/ + form data=JSON, $identify 제외, /engage 비매칭', () => {
  const reqs = requests('mixpanel', 'identify-purchase-cart-unbatched');
  const engage = reqs.filter((r) => r.url.includes('/engage'));
  assert.ok(engage.length > 0 && engage.every((r) => !mixpanelAdapter.matches(r)),
    'people.set /engage/는 이벤트 어댑터에 매칭되면 안 됨');
  const evs = decodeAll(mixpanelAdapter, reqs);
  assert.deepEqual(evs.map((e) => e.name), ['purchase', 'cart_view'], '$identify는 제외돼야 함');
  const purchase = evs[0]!;
  assert.equal(purchase.properties.value, 24000);
  assert.equal(purchase.properties.currency, 'KRW');
  assert.deepEqual(purchase.properties.items, [{ id: 'sku_9', price: 12000 }]);
  assert.equal(purchase.meta.transport, 'form-json');
  assert.equal(purchase.meta.distinct_id, 'fake-user-1');
  assert.equal(purchase.properties.mp_lib, undefined, 'mp_* 자동값은 meta로');
  assert.equal(purchase.properties.token, undefined);
});

test('실 SDK Mixpanel: 기본 배치 data=[...] 배열 1건 분해', () => {
  const evs = decodeAll(mixpanelAdapter, requests('mixpanel', 'purchase-cart-batched'));
  assert.deepEqual(evs.map((e) => e.name), ['purchase', 'cart_view']);
  assert.equal(evs[0]!.properties.value, 24000);
  assert.equal(evs[0]!.meta.transport, 'form-json');
});

test('실 SDK GA4: user_properties up./upn. + uid는 meta로', () => {
  const evs = decodeAll(ga4Adapter, requests('ga4', 'user-properties'));
  assert.deepEqual(evs.map((e) => e.name), ['level_up']);
  const ev = evs[0]!;
  assert.equal(ev.properties.level, 3);
  assert.equal(ev.properties.character, 'mage');
  assert.deepEqual(ev.meta.user_properties, { plan: 'pro', level: 3, beta_tester: 'true' });
  assert.equal(ev.meta.uid, 'fake-user-1');
  assert.equal(ev.properties.plan, undefined, 'user_properties는 이벤트 속성이 아님');
});

test('실 SDK Amplitude: Revenue 객체 revenue_amount 정규화 + 그룹, $identify/$groupidentify 제외', () => {
  const evs = decodeAll(amplitudeAdapter, requests('amplitude', 'revenue-and-groups'));
  assert.deepEqual(evs.map((e) => e.name), ['revenue_amount', 'Checkout Completed']);
  const rev = evs[0]!;
  assert.equal(rev.properties.product_id, 'sku_9');
  assert.equal(rev.properties.price, 12000);
  assert.equal(rev.properties.quantity, 2);
  assert.equal(rev.properties.currency, 'KRW');
  assert.equal(rev.properties.revenue_type, 'purchase');
  assert.equal(rev.properties.revenue, 24000, 'top-level revenue가 없어 price×quantity로 계산');
  assert.equal(rev.properties.coupon, 'FAKE10');
  assert.equal(rev.properties.$price, undefined, '$ 키는 정규화돼 남지 않음');
  assert.deepEqual(evs[1]!.meta.groups, { company: 'fake-co' });
});

test('실 SDK Mixpanel: people/groups는 비매칭, 슈퍼프로퍼티·그룹은 이벤트에 실림', () => {
  const reqs = requests('mixpanel', 'people-and-groups');
  const nonEvent = reqs.filter((r) => r.url.includes('/engage') || r.url.includes('/groups'));
  assert.ok(nonEvent.length >= 4 && nonEvent.every((r) => !mixpanelAdapter.matches(r)),
    'people.set/increment /engage/와 get_group().set /groups/는 이벤트 어댑터에 매칭되면 안 됨');
  const evs = decodeAll(mixpanelAdapter, reqs);
  assert.deepEqual(evs.map((e) => e.name), ['checkout_completed'], '$identify 제외');
  assert.equal(evs[0]!.properties.value, 24000);
  assert.equal(evs[0]!.properties.plan, 'pro', 'register 슈퍼프로퍼티는 이벤트 속성');
  assert.deepEqual(evs[0]!.properties.company, ['fake-co'], 'set_group 값은 이벤트 속성으로 실림');
});

test('실 SDK Mixpanel 구형 2.7.0: GET /track/?data=base64, img 비콘, verbose', () => {
  for (const id of ['legacy-2.7.0-get-base64', 'legacy-2.7.0-img-beacon', 'legacy-2.7.0-verbose']) {
    const reqs = requests('mixpanel', id);
    const decide = reqs.filter((r) => r.url.includes('/decide/'));
    assert.ok(decide.length > 0 && decide.every((r) => !mixpanelAdapter.matches(r)), `${id}: /decide/ 비매칭`);
    const evs = decodeAll(mixpanelAdapter, reqs);
    assert.deepEqual(evs.map((e) => e.name), ['purchase', 'cart_view'], id);
    assert.equal(evs[0]!.properties.value, 24000, id);
    assert.equal(evs[0]!.properties.currency, 'KRW', id);
    assert.equal(evs[0]!.meta.transport, 'query-base64', id);
    assert.equal(evs[0]!.meta.$lib_version, '2.7.0', id);
    assert.equal(evs[0]!.meta.distinct_id, 'fake-user-1', id);
    assert.equal(evs[0]!.properties.token, undefined, id);
  }
});

test('실 SDK Meta Pixel: img 비콘 GET 3건 + sendBeacon POST multipart 1건', () => {
  const reqs = requests('meta', 'pageview-purchase-custom-longpayload');
  // multipart 본문은 boundary가 content-type 헤더에 있어 픽스처(헤더 제거)에서는 본문 접두사로 판별한다
  const evs = decodeAll(metaAdapter, reqs);
  assert.deepEqual(evs.map((e) => e.name), ['PageView', 'Purchase', 'CheckoutCompleted', 'LongPayload']);
  const purchase = evs[1]!;
  assert.equal(purchase.properties.value, 24000);
  assert.equal(purchase.properties.currency, 'KRW');
  assert.deepEqual(purchase.properties.content_ids, ['sku_9']);
  assert.deepEqual(purchase.properties.contents, [{ id: 'sku_9', quantity: 2, item_price: 12000 }]);
  assert.equal(purchase.meta.pixel_id, '123456789012345');
  assert.equal(purchase.meta.transport, 'img-beacon');
  assert.equal(evs[2]!.properties.is_member, true);
  assert.equal(evs[3]!.meta.transport, 'sendbeacon-multipart');
  assert.equal(evs[3]!.properties.value, 100);
});
