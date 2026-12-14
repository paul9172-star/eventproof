import { test } from 'node:test';
import assert from 'node:assert';
import { ga4Adapter } from '../src/adapters/ga4';
import { amplitudeAdapter, makeCustomAdapter, metaAdapter, mixpanelAdapter } from '../src/adapters/others';
import { CapturedRequest } from '../src/core/types';

const req = (url: string, body = '', method = 'POST'): CapturedRequest => ({
  id: 'r1', url, method, headers: {}, body: body ? Buffer.from(body) : null,
  ts: 0, source: 'route', scenarioId: 's', stepIndex: 0,
});

test('ga4: epn은 number, ep는 문자열 파라미터로 구분', () => {
  const [e] = ga4Adapter.decode(req(
    'https://www.google-analytics.com/g/collect?v=2&tid=G-X&en=purchase',
    'epn.value=24000&ep.currency=KRW&ep.transaction_id=T-1&pr1=idsku_9~nmShoes~pr12000~qt2'));
  assert.equal(e!.name, 'purchase');
  assert.equal(e!.properties.value, 24000);
  assert.equal(e!.properties.currency, 'KRW');
  assert.deepEqual(e!.stringParams, ['currency', 'transaction_id']);
  assert.deepEqual(e!.properties.items, [{ id: 'sku_9', name: 'Shoes', price: 12000, quantity: 2 }]);
  assert.equal(e!.meta.tid, 'G-X');
});

test('ga4: 배치 본문 2줄 = 이벤트 2건', () => {
  const evs = ga4Adapter.decode(req(
    'https://www.google-analytics.com/g/collect?v=2&tid=G-X',
    'en=cart_view&epn.item_count=1\nen=purchase&epn.value=100'));
  assert.deepEqual(evs.map((e) => e.name), ['cart_view', 'purchase']);
});

test('ga4: en 없는 config hit은 버린다', () => {
  assert.deepEqual(ga4Adapter.decode(req('https://www.google-analytics.com/g/collect?v=2&tid=G-X&_p=1')), []);
});

test('ga4: stats.g.doubleclick.net 경유 collect도 매칭 (외부 실전 관찰)', () => {
  const configHit = req('https://stats.g.doubleclick.net/g/collect?v=2&tid=G-X&cid=1.2');
  assert.ok(ga4Adapter.matches(configHit));
  assert.deepEqual(ga4Adapter.decode(configHit), []);
  assert.equal(ga4Adapter.decodeError!(configHit), null);
  const [e] = ga4Adapter.decode(req('https://stats.g.doubleclick.net/g/collect?v=2&tid=G-X&en=page_view'));
  assert.equal(e!.name, 'page_view');
});

test('ga4: 문자열 금액은 ep.value로 남는다(B2 재현)', () => {
  const [e] = ga4Adapter.decode(req('http://127.0.0.1:4173/g/collect?en=purchase', 'ep.value=24%2C000%EC%9B%90'));
  assert.equal(e!.properties.value, '24,000원');
  assert.deepEqual(e!.stringParams, ['value']);
});

test('amplitude: events[] 분해, $identify 무시, revenue 승격', () => {
  const evs = amplitudeAdapter.decode(req('https://api2.amplitude.com/2/httpapi', JSON.stringify({
    api_key: 'k',
    events: [
      { event_type: '$identify', user_properties: { plan: 'pro' } },
      { event_type: 'Subscription Upgraded', event_properties: { plan_id: 'pro', mrr_delta: 30000 }, revenue: 30000, insert_id: 'i1' },
    ],
  })));
  assert.equal(evs.length, 1);
  assert.equal(evs[0]!.name, 'Subscription Upgraded');
  assert.equal(evs[0]!.properties.mrr_delta, 30000);
  assert.equal(evs[0]!.properties.revenue, 30000);
});

test('amplitude: 깨진 JSON은 decodeError를 남긴다(조용히 버리지 않음)', () => {
  const r = req('https://api2.amplitude.com/2/httpapi', '{broken');
  assert.deepEqual(amplitudeAdapter.decode(r), []);
  assert.ok(amplitudeAdapter.decodeError!(r));
});

test('mixpanel: JSON 배열 body, $ 자동값은 meta로', () => {
  const [e] = mixpanelAdapter.decode(req('https://api.mixpanel.com/track', JSON.stringify([
    { event: 'purchase', properties: { value: 100, distinct_id: 'u1', $device_id: 'd1', token: 't' } },
  ])));
  assert.equal(e!.properties.value, 100);
  assert.equal(e!.meta.distinct_id, 'u1');
  assert.equal(e!.properties.distinct_id, undefined);
});

test('mixpanel: form data=base64 (URL-safe, 패딩 없음)', () => {
  const payload = Buffer.from(JSON.stringify([{ event: 'signup', properties: { plan: 'pro' } }]))
    .toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const [e] = mixpanelAdapter.decode(req('https://api.mixpanel.com/track', `data=${payload}`));
  assert.equal(e!.name, 'signup');
  assert.equal(e!.meta.transport, 'form-base64');
});

test('mixpanel: query data=base64', () => {
  const payload = Buffer.from(JSON.stringify({ event: 'login', properties: {} })).toString('base64');
  const [e] = mixpanelAdapter.decode(req(`https://api-eu.mixpanel.com/track?data=${encodeURIComponent(payload)}`, '', 'GET'));
  assert.equal(e!.name, 'login');
});

test('mixpanel: 현행 SDK 기본형 /track/ + form data=JSON, $identify 제외', () => {
  const body = `data=${encodeURIComponent(JSON.stringify({ event: '$identify', properties: { distinct_id: 'u1' } }))}`;
  assert.deepEqual(mixpanelAdapter.decode(req('https://api-js.mixpanel.com/track/?ip=1', body)), []);
  const [e] = mixpanelAdapter.decode(req('https://api-js.mixpanel.com/track/?ip=1',
    `data=${encodeURIComponent(JSON.stringify({ event: 'purchase', properties: { value: 100, mp_lib: 'web' } }))}`));
  assert.equal(e!.name, 'purchase');
  assert.equal(e!.meta.transport, 'form-json');
  assert.equal(e!.properties.mp_lib, undefined);
});


test('mixpanel: $mp_* autocapture는 디코딩하고 $identify는 제외', () => {
  const evs = mixpanelAdapter.decode(req('https://api-js.mixpanel.com/track/', JSON.stringify([
    { event: '$identify', properties: { distinct_id: 'u1' } },
    { event: '$mp_web_page_view', properties: { $mp_autocapture: true, current_url_path: '/' } },
    { event: '$mp_click', properties: { $mp_autocapture: true } },
  ])));
  assert.deepEqual(evs.map((e) => e.name), ['$mp_web_page_view', '$mp_click']);
  assert.equal(evs[0]!.meta.$mp_autocapture, true);
  assert.equal(evs[0]!.properties.current_url_path, '/');
});

test('custom: match + JSONPath-lite 매핑 + const', () => {
  const a = makeCustomAdapter({
    match: 'https://api.mycompany.com/v1/events', format: 'json',
    event_name: '$.event.name', properties: '$.event.props',
    property_map: { '$.event.props.price_krw': 'value' }, const: { currency: 'KRW' },
  });
  const r = req('https://api.mycompany.com/v1/events', JSON.stringify({ event: { name: 'billing.paid', props: { price_krw: 9900 } } }));
  assert.ok(a.matches(r));
  const [e] = a.decode(r);
  assert.equal(e!.name, 'billing.paid');
  assert.equal(e!.properties.value, 9900);
  assert.equal(e!.properties.currency, 'KRW');
});

test('custom: ndjson', () => {
  const a = makeCustomAdapter({ match: '^https://x\\.io/log', format: 'ndjson', event_name: '$.name', properties: '$.props' });
  const evs = a.decode(req('https://x.io/log', '{"name":"a","props":{}}\n{"name":"b","props":{}}'));
  assert.deepEqual(evs.map((e) => e.name), ['a', 'b']);
});

test('meta: img 비콘 GET cd[...] 디코딩, 타입 복원, 식별자는 meta로', () => {
  const url = 'https://www.facebook.com/tr/?id=123456789012345&ev=Purchase&dl=http%3A%2F%2F127.0.0.1%2Fcheckout'
    + '&cd[value]=24000&cd[currency]=KRW&cd[content_ids]=%5B%22sku_9%22%5D&cd[num_items]=2&cd[is_member]=true'
    + '&ud[em]=abc123hash&fbp=fb.1.123.456&eid=evt-1&v=2.9.447&rqm=GET';
  const r = req(url, '', 'GET');
  assert.ok(metaAdapter.matches(r));
  const [e] = metaAdapter.decode(r);
  assert.equal(e!.name, 'Purchase');
  assert.equal(e!.properties.value, 24000);
  assert.equal(e!.properties.currency, 'KRW');
  assert.deepEqual(e!.properties.content_ids, ['sku_9']);
  assert.equal(e!.properties.num_items, 2);
  assert.equal(e!.properties.is_member, true);
  assert.equal(e!.meta.pixel_id, '123456789012345');
  assert.deepEqual(e!.meta.user_data, { em: 'abc123hash' });
  assert.equal(e!.meta.fbp, 'fb.1.123.456');
  assert.equal(e!.meta.transport, 'img-beacon');
  assert.equal(e!.properties.em, undefined);
});

test('meta: 문자열 금액은 문자열로 남는다(E201 근거), ev 없으면 decodeError', () => {
  const [e] = metaAdapter.decode(req(
    'https://www.facebook.com/tr/?id=123&ev=Purchase&cd[value]=24%2C000%EC%9B%90&cd[currency]=KRW', '', 'GET'));
  assert.equal(e!.properties.value, '24,000원');
  const bad = req('https://www.facebook.com/tr/?id=123', '', 'GET');
  assert.deepEqual(metaAdapter.decode(bad), []);
  assert.ok(metaAdapter.decodeError!(bad));
  // signals/config는 매칭되지 않는다
  assert.equal(metaAdapter.matches(req('https://connect.facebook.net/signals/config/123?v=2.9.447', '', 'GET')), false);
});

test('meta: sendBeacon POST multipart와 formPOST urlencoded', () => {
  const boundary = '----WebKitFormBoundaryTEST';
  const multipart = [`--${boundary}`, 'Content-Disposition: form-data; name="id"', '', '123456789012345',
    `--${boundary}`, 'Content-Disposition: form-data; name="ev"', '', 'Purchase',
    `--${boundary}`, 'Content-Disposition: form-data; name="cd[value]"', '', '24000',
    `--${boundary}`, 'Content-Disposition: form-data; name="cd[currency]"', '', 'KRW',
    `--${boundary}`, 'Content-Disposition: form-data; name="rqm"', '', 'SB', `--${boundary}--`, ''].join('\r\n');
  const r1: CapturedRequest = { ...req('https://www.facebook.com/tr/', multipart),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
  const [e1] = metaAdapter.decode(r1);
  assert.equal(e1!.name, 'Purchase');
  assert.equal(e1!.properties.value, 24000);
  assert.equal(e1!.meta.transport, 'sendbeacon-multipart');

  const r2: CapturedRequest = { ...req('https://www.facebook.com/tr/',
    'id=123&ev=Lead&cd[value]=100&cd[currency]=KRW&rqm=formPOST'),
    headers: { 'content-type': 'application/x-www-form-urlencoded' } };
  const [e2] = metaAdapter.decode(r2);
  assert.equal(e2!.name, 'Lead');
  assert.equal(e2!.meta.transport, 'form-post');
});
