#!/usr/bin/env node
/**
 * 실제 공식 SDK 패킷 픽스처 재캡처 도구.
 *
 * 공식 SDK를 로컬로 서빙하는 테스트 페이지에서 가짜 측정 ID/토큰으로 이벤트를
 * 발사하고, 모든 외부 요청을 Playwright route 인터셉트로 차단(fulfill)하면서
 * 원본 패킷(URL·메서드·본문)을 기록한다. 벤더 서버로 실제 전송은 0건이다.
 *
 * 준비 (SDK 파일은 저장소에 넣지 않는다):
 *   mkdir /tmp/sdk && cd /tmp/sdk && npm init -y
 *   npm i @amplitude/analytics-browser mixpanel-browser
 *   curl -s "https://www.googletagmanager.com/gtag/js?id=G-FAKE000000" -o gtag.js
 *   cp node_modules/@amplitude/analytics-browser/lib/scripts/amplitude-min.umd.js amplitude.js
 *   cp node_modules/mixpanel-browser/dist/mixpanel.umd.js mixpanel.js
 *   curl -s "https://connect.facebook.net/en_US/fbevents.js" -o fbevents.js
 * 구형 Mixpanel(legacy-* 시나리오): npm pack mixpanel-browser@2.7.0 으로 받은
 * mixpanel.min.js+snippet(MIXPANEL_LIB_URL을 로컬 경로로 치환)을 로컬 서빙해
 * 기본 GET base64·img:true·verbose:true 세 변형을 같은 방식으로 캡처했다.
 * 실행:
 *   node tools/capture-sdk-fixtures.mjs --sdk-dir /tmp/sdk --out /tmp/captured.json
 * 출력 JSON을 검토(실토큰·개인정보 없음 확인)한 뒤 test/fixtures/sdk-packets.json
 * 형식에 맞춰 반영하고, SDK 버전·캡처 날짜를 메타데이터와 README 한계 섹션에 갱신한다.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const sdkDir = opt('--sdk-dir', '/tmp/sdk');
const outPath = opt('--out', '/tmp/captured.json');
const FILES = {
  '/gtag.js': path.join(sdkDir, 'gtag.js'),
  '/amplitude.js': path.join(sdkDir, 'amplitude.js'),
  '/mixpanel.js': path.join(sdkDir, 'mixpanel.js'),
  '/fbevents.js': path.join(sdkDir, 'fbevents.js'),
};
for (const [route, file] of Object.entries(FILES)) {
  if (!fs.existsSync(file)) { console.error(`SDK 파일 없음: ${file} (${route}) — 파일 상단 준비 절차 참고`); process.exit(2); }
}

const PAGES = {
  '/ga4.html': `<!doctype html><meta charset="utf-8"><title>ga4 capture</title>
<script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}</script>
<script src="/gtag.js"></script><script>
gtag('js', new Date());
gtag('config', 'G-FAKE000000', { send_page_view: false });
window.__fire = () => {
  gtag('event', 'purchase', { transaction_id: 'T-FAKE-1', value: 24000, currency: 'KRW',
    items: [{ item_id: 'sku_9', item_name: 'Shoes', price: 12000, quantity: 2, item_brand: 'Acme', item_category: 'footwear' }] });
  gtag('event', 'cart_view', { item_count: 1, method: 'button' });
  gtag('event', 'price_check', { value: '24,000원' });
};
</script>`,
  '/ga4-pageview.html': `<!doctype html><meta charset="utf-8"><title>ga4 pageview capture</title>
<script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}</script>
<script src="/gtag.js"></script><script>
gtag('js', new Date());
gtag('config', 'G-FAKE000000');
window.__fire = () => { gtag('event', 'sign_up', { method: 'email' }); };
</script>`,
  '/amplitude.html': `<!doctype html><meta charset="utf-8"><title>amplitude capture</title>
<script src="/amplitude.js"></script><script>
window.__ready = amplitude.init('FAKE_API_KEY_EVENTPROOF_0000000000', { defaultTracking: false, autocapture: false }).promise;
window.__fire = async () => {
  await window.__ready;
  amplitude.setUserId('fake-user-1');
  const identify = new amplitude.Identify(); identify.set('plan', 'pro');
  amplitude.identify(identify);
  amplitude.track('Purchase Completed', { value: 24000, currency: 'KRW', item_count: 2, items: [{ id: 'sku_9', price: 12000 }] });
  amplitude.track('Cart Viewed', { item_count: 1 });
  await amplitude.flush().promise;
};
</script>`,
  '/mixpanel.html': `<!doctype html><meta charset="utf-8"><title>mixpanel capture</title>
<script src="/mixpanel.js"></script><script>
mixpanel.init('FAKE_TOKEN_EVENTPROOF_000000000000', { track_pageview: false, persistence: 'localStorage', batch_requests: false });
window.__fire = () => {
  mixpanel.identify('fake-user-1');
  mixpanel.track('purchase', { value: 24000, currency: 'KRW', item_count: 2, items: [{ id: 'sku_9', price: 12000 }] });
  mixpanel.track('cart_view', { item_count: 1 });
  mixpanel.people.set({ plan: 'pro' });
};
</script>`,
  '/ga4-user-props.html': `<!doctype html><meta charset="utf-8"><title>ga4 user properties capture</title>
<script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}</script>
<script src="/gtag.js"></script><script>
gtag('js', new Date());
gtag('config', 'G-FAKE000000', { send_page_view: false, user_id: 'fake-user-1' });
window.__fire = () => {
  gtag('set', 'user_properties', { plan: 'pro', level: 3, beta_tester: true });
  gtag('event', 'level_up', { level: 3, character: 'mage' });
};
</script>`,
  '/amplitude-revenue.html': `<!doctype html><meta charset="utf-8"><title>amplitude revenue capture</title>
<script src="/amplitude.js"></script><script>
window.__ready = amplitude.init('FAKE_API_KEY_EVENTPROOF_0000000000', { defaultTracking: false, autocapture: false }).promise;
window.__fire = async () => {
  await window.__ready;
  amplitude.setUserId('fake-user-1');
  amplitude.setGroup('company', 'fake-co');
  const gi = new amplitude.Identify(); gi.set('plan', 'pro');
  amplitude.groupIdentify('company', 'fake-co', gi);
  const rev = new amplitude.Revenue();
  rev.setProductId('sku_9').setPrice(12000).setQuantity(2).setRevenueType('purchase').setCurrency('KRW');
  rev.setEventProperties({ coupon: 'FAKE10' });
  amplitude.revenue(rev);
  amplitude.track('Checkout Completed', { value: 24000, currency: 'KRW' }, { groups: { company: 'fake-co' } });
  await amplitude.flush().promise;
};
</script>`,
  '/mixpanel-people-groups.html': `<!doctype html><meta charset="utf-8"><title>mixpanel people groups capture</title>
<script src="/mixpanel.js"></script><script>
mixpanel.init('FAKE_TOKEN_EVENTPROOF_000000000000', { track_pageview: false, persistence: 'localStorage', batch_requests: false });
window.__fire = () => {
  mixpanel.identify('fake-user-1');
  mixpanel.register({ plan: 'pro' });
  mixpanel.set_group('company', 'fake-co');
  mixpanel.people.set({ plan: 'pro', level: 3 });
  mixpanel.people.increment('login_count', 1);
  mixpanel.get_group('company', 'fake-co').set({ plan: 'pro', seats: 5 });
  mixpanel.track('checkout_completed', { value: 24000, currency: 'KRW' });
};
</script>`,
  '/mixpanel-batch.html': `<!doctype html><meta charset="utf-8"><title>mixpanel batch capture</title>
<script src="/mixpanel.js"></script><script>
mixpanel.init('FAKE_TOKEN_EVENTPROOF_000000000000', { track_pageview: false, persistence: 'localStorage' });
window.__fire = () => {
  mixpanel.track('purchase', { value: 24000, currency: 'KRW' });
  mixpanel.track('cart_view', { item_count: 1 });
  if (mixpanel.flush) mixpanel.flush();
};
</script>`,
  '/meta.html': `<!doctype html><meta charset="utf-8"><title>meta capture</title>
<script>
!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,'script','/fbevents.js');
// signals/config(픽셀별 설정 스크립트) 없이 발사하기 위한 내부 플래그.
// config를 받으려면 실제 픽셀 ID가 필요하므로 가짜 ID 캡처에서는 이 방식만 가능하다.
fbq.disableConfigLoading = true;
fbq('set', 'autoConfig', false, '123456789012345');
fbq('init', '123456789012345');
window.__fire = () => {
  fbq('track', 'PageView');
  fbq('track', 'Purchase', { value: 24000, currency: 'KRW', content_ids: ['sku_9'],
    content_type: 'product', num_items: 2, contents: [{ id: 'sku_9', quantity: 2, item_price: 12000 }] });
  fbq('trackCustom', 'CheckoutCompleted', { value: 24000, currency: 'KRW', coupon: 'FAKE10', is_member: true });
  // URL 길이 상한을 넘겨 sendBeacon POST(multipart)로 전환되는 형태까지 캡처
  fbq('trackCustom', 'LongPayload', { value: 100, currency: 'KRW', note: 'x'.repeat(4000) });
};
</script>`,
};

function vendorResponse(url) {
  if (url.includes('facebook.com/tr')) return { status: 200, contentType: 'image/gif', body: Buffer.from('R0lGODlhAQABAAAAACw=', 'base64') };
  if (url.includes('amplitude.com')) return { status: 200, contentType: 'application/json', body: JSON.stringify({ code: 200, events_ingested: 1, payload_size_bytes: 0, server_upload_time: Date.now() }) };
  if (url.includes('mixpanel.com')) return { status: 200, contentType: 'text/plain', body: '1' };
  return { status: 204, body: '' };
}

function findChromium() {
  if (process.env.EVENTPROOF_CHROMIUM) return process.env.EVENTPROOF_CHROMIUM;
  const root = path.join(process.env.HOME, '.cache', 'ms-playwright');
  if (!fs.existsSync(root)) return undefined;
  for (const dir of fs.readdirSync(root).filter((d) => d.startsWith('chromium'))) {
    for (const rel of ['chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-linux/chrome',
      'chrome-mac/Chromium.app/Contents/MacOS/Chromium']) {
      const p = path.join(root, dir, rel);
      if (fs.existsSync(p)) return p;
    }
  }
  return undefined;
}

async function capture(browser, base, pagePath, waitMs) {
  const context = await browser.newContext();
  const external = [];
  await context.route('**/*', async (route) => {
    const req = route.request();
    const url = req.url();
    if (url.startsWith(base) || url.startsWith('data:') || url.startsWith('blob:')) return route.continue();
    const buf = req.postDataBuffer();
    // gzip 등 바이너리 본문(Amplitude 대용량 배치)은 utf8 변환 시 깨지므로 base64로 기록한다.
    const isGzip = buf && buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b;
    external.push({ url, method: req.method(), headers: req.headers(),
      body: buf ? (isGzip ? buf.toString('base64') : buf.toString('utf8')) : null,
      ...(isGzip ? { bodyEncoding: 'base64' } : {}) });
    return route.fulfill(vendorResponse(url)); // 벤더로 실제 전송하지 않는다
  });
  const page = await context.newPage();
  await page.goto(base + pagePath, { waitUntil: 'load' });
  await page.waitForTimeout(1500);
  await page.evaluate(() => window.__fire());
  await page.waitForTimeout(waitMs); // GA4는 후속 이벤트를 수 초 배치 지연시킨다
  await context.close();
  return external;
}

const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://127.0.0.1').pathname;
  if (PAGES[p]) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(PAGES[p]); }
  if (FILES[p]) { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(fs.readFileSync(FILES[p])); }
  res.writeHead(404); res.end('nf');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ executablePath: findChromium(), args: ['--no-sandbox'] });
const out = {};
const only = opt('--only', null); // 예: --only /amplitude-revenue.html
for (const p of Object.keys(PAGES).filter((p) => !only || p === only)) {
  out[p] = await capture(browser, base, p, p.startsWith('/ga4') ? 12000 : 5000);
  console.log(`${p}: 외부 요청 ${out[p].length}건 인터셉트(전송 0건)`);
}
fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
console.log(`기록: ${outPath}`);
await browser.close();
server.close();
