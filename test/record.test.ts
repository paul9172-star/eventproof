import { test, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn, ChildProcess, execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { loadSpec, parseSpec } from '../src/core/spec';
import { judge } from '../src/core/judge';
import { runAll } from '../src/runner/runner';
import { buildRecordDraft, recordPage } from '../src/record/record';
import type { NormalizedEvent } from '../src/core/types';

const execFileAsync = promisify(execFile);
const PORT = 4197;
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

function fakeEvent(name: string, properties: Record<string, unknown>, eventIndex = 0): NormalizedEvent {
  return {
    name, properties, meta: { tid: 'G-TEST12345' }, fidelity: 'wire', provider: 'ga4',
    requestId: `req_${eventIndex}`, eventIndex, ts: Date.now(), scenarioId: 'recorded-flow', stepIndex: 0,
    rawUrl: '', rawPreview: '',
  };
}

test('record 초안: 관찰 이벤트에서 required/optional·타입·횟수를 추론하고 파싱된다', () => {
  const yaml = buildRecordDraft({
    baseUrl: 'http://127.0.0.1:4173',
    path: '/checkout',
    provider: 'ga4',
    steps: [{ action: 'click', selector: '[data-testid=pay-button]' }],
    events: [
      fakeEvent('purchase', { transaction_id: 'T-1', value: 24000, currency: 'KRW', items: [{ id: 'sku_9' }], coupon: 'WELCOME' }),
      fakeEvent('purchase', { transaction_id: 'T-2', value: 12000, currency: 'KRW', items: [{ id: 'sku_1' }] }, 1),
    ],
  });
  const spec = parseSpec(yaml);
  assert.equal(spec.provider, 'ga4');
  assert.deepEqual(spec.measurement_ids, ['G-TEST12345']);
  assert.equal(spec.scenarios[0]!.path, '/checkout');
  assert.deepEqual(spec.scenarios[0]!.steps, [{ action: 'click', selector: '[data-testid=pay-button]' }]);
  assert.deepEqual(spec.scenarios[0]!.expect_events.map((e) => e.name), ['purchase']);
  assert.equal(spec.events.purchase!.max_fires, 2);
  assert.deepEqual(spec.events.purchase!.required!.value, { type: 'number', min: 0 });
  assert.deepEqual(spec.events.purchase!.required!.currency, { type: 'string', non_empty: true, enum: ['KRW'] });
  assert.deepEqual(spec.events.purchase!.required!.items, { type: 'array', min_items: 1 });
  assert.deepEqual(spec.events.purchase!.optional!.coupon, { type: 'string', non_empty: true });
});

test('E2E record: demo-shop 클릭 이벤트를 덤프하고 초안이 run으로 이어진다', { timeout: 60000 }, async () => {
  const seen: string[] = [];
  const result = await recordPage({
    url: `http://127.0.0.1:${PORT}/checkout`,
    waitMs: 500,
    clicks: ['[data-testid=pay-button]'],
    onEvent: (event) => seen.push(event.name),
  });
  assert.equal(result.provider, 'ga4');
  assert.deepEqual(seen, ['purchase']);
  assert.deepEqual(result.events.map((e) => e.name), ['purchase']);
  assert.equal(result.events[0]!.properties.value, 24000);
  assert.equal(result.events[0]!.properties.currency, 'KRW');

  const spec = parseSpec(result.yaml);
  assert.deepEqual(spec.measurement_ids, ['G-DEMO12345']);
  assert.deepEqual(spec.scenarios[0]!.steps, [{ action: 'click', selector: '[data-testid=pay-button]' }]);
  const out = await runAll(spec);
  const findings = judge(spec, out.runs, out.events, out.decodeErrors).findings;
  assert.deepEqual(findings, [], JSON.stringify(findings, null, 2));
});

test('E2E record: fetch Blob/FormData/Request 본문 파라미터까지 기록한다', { timeout: 60000 }, async () => {
  for (const variant of ['blob', 'formdata', 'request']) {
    const result = await recordPage({
      url: `http://127.0.0.1:${PORT}/hook-bodies?variant=${variant}`,
      waitMs: 800,
    });
    assert.equal(result.provider, 'ga4', variant);
    assert.deepEqual(result.events.map((e) => e.name), ['hook_view'], variant);
    assert.equal(result.events[0]!.properties.transport, variant, `${variant}: 본문 파라미터까지 디코딩`);
    assert.equal(result.events[0]!.properties.value, 1, variant);
  }
});

test('E2E record CLI: 비대화형으로 YAML 파일을 만들고 기존 파일은 --force 없이는 덮지 않는다', { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eventproof-record-'));
  const outFile = path.join(dir, 'recorded.yaml');
  const cli = path.join(__dirname, '..', 'src', 'cli.js');
  try {
    const { stdout } = await execFileAsync(process.execPath, [
      cli, 'record', `http://127.0.0.1:${PORT}/cart`,
      '--out', outFile, '--wait-ms', '300',
    ], { cwd: dir });
    assert.match(stdout, /\[ga4\] cart_view/);
    assert.match(stdout, /provider\s+ga4/);
    const spec = loadSpec(outFile);
    assert.equal(spec.scenarios[0]!.path, '/cart');
    assert.deepEqual(spec.scenarios[0]!.expect_events.map((e) => e.name), ['cart_view']);
    assert.deepEqual(spec.events.cart_view!.required!.items, { type: 'array', min_items: 1 });

    await assert.rejects(
      execFileAsync(process.execPath, [cli, 'record', `http://127.0.0.1:${PORT}/cart`, '--out', outFile, '--wait-ms', '0'], { cwd: dir }),
      /출력 파일이 이미 있습니다/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('record 초안: Meta Pixel provider와 픽셀 ID가 measurement_ids로 들어간다', () => {
  const event: NormalizedEvent = {
    name: 'Purchase', properties: { value: 24000, currency: 'KRW' },
    meta: { pixel_id: '123456789012345' }, fidelity: 'wire', provider: 'meta',
    requestId: 'req_meta', eventIndex: 0, ts: Date.now(), scenarioId: 'recorded-flow', stepIndex: 0,
    rawUrl: '', rawPreview: '',
  };
  const yaml = buildRecordDraft({
    baseUrl: 'http://127.0.0.1:4173', path: '/checkout', provider: 'meta', steps: [], events: [event],
  });
  const spec = parseSpec(yaml);
  assert.equal(spec.provider, 'meta');
  assert.deepEqual(spec.measurement_ids, ['123456789012345']);
});
