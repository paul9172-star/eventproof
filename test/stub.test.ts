import { test } from 'node:test';
import assert from 'node:assert';
import * as http from 'node:http';
import { gzipSync } from 'node:zlib';
import { parseEndpointOverride, startStubServer, StubRequest } from '../src/runner/stub';
import { parseSpec } from '../src/core/spec';
import { runAll } from '../src/runner/runner';

test('M3: endpoint_override 해석 — auto/고정 포트/비로컬 거부', () => {
  assert.deepEqual(parseEndpointOverride(null), { host: '127.0.0.1', port: 0 });
  assert.deepEqual(parseEndpointOverride('auto'), { host: '127.0.0.1', port: 0 });
  assert.deepEqual(parseEndpointOverride('http://127.0.0.1:8787'), { host: '127.0.0.1', port: 8787 });
  assert.throws(() => parseEndpointOverride('https://example.com'), /로컬/);
  assert.throws(() => parseEndpointOverride('http://192.168.0.2:8787'), /로컬/);
});

test('M3: 스텁 서버가 패킷 수집·gzip 해제·CORS·SDK별 응답을 한다', async () => {
  const got: StubRequest[] = [];
  const stub = await startStubServer(null, (r) => got.push(r));
  try {
    const ga = await fetch(`${stub.url}/g/collect?v=2&tid=G-X&en=purchase`, {
      method: 'POST', body: 'epn.value=24000&cu=KRW',
    });
    assert.equal(ga.status, 204);
    assert.equal(ga.headers.get('access-control-allow-origin'), '*');

    const amp = await fetch(`${stub.url}/2/httpapi`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
      body: gzipSync(JSON.stringify({ api_key: 'k', events: [{ event_type: 'Purchase' }] })),
    });
    assert.equal(amp.status, 200);
    assert.deepEqual(await amp.json(), { code: 200 });

    const pre = await fetch(`${stub.url}/g/collect`, { method: 'OPTIONS' });
    assert.equal(pre.status, 204);

    assert.equal(got.length, 2, 'OPTIONS는 캡처하지 않는다');
    assert.match(got[0]!.url, /\/g\/collect\?/);
    assert.equal(got[0]!.body?.toString(), 'epn.value=24000&cu=KRW');
    assert.match(got[1]!.body!.toString(), /Purchase/, 'gzip 본문이 해제돼야 한다');
  } finally {
    await stub.close();
  }
});

test('M3 E2E: 스텁으로 쏜 이벤트를 한 번만 센다 (M1/M2 복사본 중복 제거)', { timeout: 60000 }, async () => {
  // 앱 페이지: 러너가 노출한 __EVENTPROOF_ENDPOINT__로 GA4 패킷을 쏜다 (transport_url 시연)
  const app = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><script>
      const ep = window.__EVENTPROOF_ENDPOINT__;
      navigator.sendBeacon(ep + '/g/collect?v=2&tid=G-STUB&en=purchase',
        new URLSearchParams({ 'ep.transaction_id': 'T-1', 'epn.value': '24000', cu: 'KRW', pr1: 'idsku_9~nmShoes~pr24000~qt1' }));
    </script>ok`);
  });
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  const appPort = (app.address() as any).port;
  try {
    const spec = parseSpec(`
version: 1
base_url: "http://127.0.0.1:${appPort}"
provider: ga4
capture: { mode: stub }
scenarios:
  - id: stub-checkout
    path: "/"
    steps: [{ action: wait_ms, ms: 300 }]
    expect_events: [purchase]
events:
  purchase:
    max_fires: 1
    required:
      transaction_id: { type: string, non_empty: true }
      value: { type: number, min: 0 }
      currency: { type: string, enum: [KRW, USD] }
      items: { type: array, min_items: 1 }
`);
    const { events, requests, stubUrl } = await runAll(spec);
    assert.ok(stubUrl?.startsWith('http://127.0.0.1:'), '스텁 주소 반환');
    const purchases = events.filter((e) => e.name === 'purchase');
    assert.equal(purchases.length, 1, `스텁 1건만 세야 한다 (실제 ${purchases.length}건, 요청 소스: ${requests.map((r) => r.source).join(',')})`);
    assert.equal(purchases[0]!.properties.value, 24000);
    assert.ok(requests.some((r) => r.source === 'stub'), '스텁 소스 요청이 있어야 한다');
    assert.equal(requests.filter((r) => r.source !== 'stub' && r.url.startsWith(stubUrl!)).length, 0, 'M1/M2 복사본은 버려져야 한다');
  } finally {
    app.closeAllConnections?.();
    await new Promise<void>((r) => app.close(() => r()));
  }
});
