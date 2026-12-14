import { test } from 'node:test';
import assert from 'node:assert';
import { isSensitiveKey, maskPreview, maskText, maskUrl, maskValue } from '../src/core/mask';
import { renderCli, renderHtml, renderJson, ReportData } from '../src/report/report';
import { renderPrComment } from '../src/ci/pr-comment';
import { makeBaseline } from '../src/ci/baseline';
import { Finding, NormalizedEvent, Spec } from '../src/core/types';

// 전부 가짜 값이다. 주민번호 패턴 샘플은 리터럴로 남기지 않게 조립한다.
const EMAIL = 'hong.gildong+test@example.com';
const PHONE = '010-1234-5678';
const PHONE_INTL = '+82 10-9876-5432';
const LANDLINE = '02-123-4567';
const CARD = '4242 4242 4242 4242';
const RRN = ['900101', '1234567'].join('-');
const TOKEN = 'tok_live_abcdef1234567890';
const SECRETS = [EMAIL, PHONE, PHONE_INTL, LANDLINE, CARD, '4242-4242-4242-4242', RRN, TOKEN, 'hong%40example.com'];

function assertNoSecrets(label: string, out: string) {
  for (const s of SECRETS) assert.ok(!out.includes(s), `${label}에 원문이 남음: ${s}`);
}

test('maskText: 이메일·전화(한국 형식)·카드·주민번호 패턴', () => {
  const out = maskText(`연락 ${EMAIL} / ${PHONE} / ${PHONE_INTL} / ${LANDLINE} / 01012345678 / 카드 ${CARD} / 4242-4242-4242-4242 / 주민 ${RRN} / 인코딩 hong%40example.com`);
  assertNoSecrets('maskText', out);
  assert.ok(!out.includes('01012345678'));
  assert.equal(maskText('value=24000, currency=KRW, token_count=123'), 'value=24000, currency=KRW, token_count=123');
  assert.ok(maskText('주문 1234 5678 9012 3456').includes('1234 5678 9012 3456'), 'Luhn 실패는 카드로 보지 않음');
});

test('maskText: 토큰/시크릿 키 이름과 Authorization, JWT', () => {
  const out = maskText(
    `access_token=${TOKEN}&ep.user_token=${TOKEN} {"api_key":"${TOKEN}","client_secret": "${TOKEN}"} ` +
    `Authorization: Bearer ${TOKEN} password=${TOKEN} user_id=user-42 distinct_id=abc123`,
  );
  assertNoSecrets('maskText keys', out);
  assert.ok(!out.includes('user-42') && !out.includes('abc123'));
  assert.match(out, /access_token=\*\*\*/);
  assert.match(out, /"api_key":"\*\*\*"/);
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart123';
  assert.ok(!maskText(`jwt ${jwt}`).includes(jwt));
});

test('maskUrl: 쿼리 민감 파라미터와 userinfo', () => {
  const out = maskUrl(`https://user:${TOKEN}@example.com/cb?token=${TOKEN}&email=${encodeURIComponent(EMAIL)}&phone=${PHONE}&next=/home&value=24000`);
  assertNoSecrets('maskUrl', out);
  assert.ok(out.includes('value=24000'));
});

test('isSensitiveKey / maskValue: 중첩 객체, 원본 불변', () => {
  assert.ok(isSensitiveKey('ep.email'));
  assert.ok(isSensitiveKey('accessToken'));
  assert.ok(isSensitiveKey('refresh_token'));
  assert.ok(!isSensitiveKey('token_count'));
  assert.ok(!isSensitiveKey('value'));
  const original = {
    email: EMAIL, nested: { api_key: TOKEN, note: `전화 ${PHONE}`, items: [{ card_number: CARD }] },
    value: 24000, name: 'Shoes',
  };
  const masked = maskValue(original);
  assertNoSecrets('maskValue', JSON.stringify(masked));
  assert.equal(masked.value, 24000);
  assert.equal(masked.name, 'Shoes');
  assert.equal(original.email, EMAIL, '판정용 원본은 그대로');
  assert.equal(maskPreview(`email=${EMAIL}`), 'email=***');
});

const spec = {
  provider: 'ga4', base_url: `https://shop.example.com?token=${TOKEN}`,
} as unknown as Spec;

function fixture(): ReportData {
  const finding: Finding = {
    id: 'f1', code: 'E201', severity: 'error', category: 'DATA',
    scenarioId: 'checkout', event: 'purchase',
    message: `'contact' 타입 불일치: 실제 string("${EMAIL}") 전화 ${PHONE}`,
    expected: { email: EMAIL }, actual: { phone: PHONE, card: CARD, rrn: RRN, access_token: TOKEN },
    hint: `담당자 ${EMAIL}에게 확인`,
    evidence: {
      requestId: 'req_1',
      url: `https://www.google-analytics.com/g/collect?en=purchase&ep.email=${encodeURIComponent(EMAIL)}&token=${TOKEN}`,
      bodyPreview: `en=purchase&ep.email=${EMAIL}&ep.phone=${PHONE}&ep.card=${CARD}&ep.rrn=${RRN}&api_key=${TOKEN}`,
    },
  };
  const event: NormalizedEvent = {
    name: 'purchase', provider: 'ga4', requestId: 'req_1', eventIndex: 0, ts: 1,
    scenarioId: 'checkout', stepIndex: 0, fidelity: 'wire',
    properties: { value: 24000, email: EMAIL, memo: `연락처 ${PHONE_INTL}`, nested: { secret: TOKEN } },
    meta: {}, rawUrl: finding.evidence!.url!, rawPreview: finding.evidence!.bodyPreview!,
  };
  return {
    spec,
    runs: [{
      id: 'checkout', spec: {} as never, startedAt: 0, endedAt: 1000,
      steps: [{ index: 0, action: 'fill', selector: `[data-email="${EMAIL}"]`, status: 'ok', startedAt: 0, endedAt: 1 }],
      blocked: [],
    }],
    events: [event], findings: [finding],
    coverage: { covered: 1, total: 1, ratio: 1, missing: [], coveredNames: ['purchase'] },
    startedAt: 0, durationMs: 1000, exitCode: 1,
  };
}

test('산출물 전체: CLI·HTML·JSON·PR 코멘트·baseline에 원문 없음', () => {
  const d = fixture();
  assertNoSecrets('CLI', renderCli(d));
  assertNoSecrets('HTML', renderHtml(d));
  const json = renderJson(d);
  assertNoSecrets('JSON', json);
  assert.equal(JSON.parse(json).scenarios[0].events[0].properties.value, 24000, '일반 값은 유지');
  const md = renderPrComment({
    findings: d.findings, scenarioCount: 1, failedScenarioCount: 1,
    coverage: d.coverage, durationMs: 1000, exitCode: 1, failOn: 'error',
    artifactUrl: `https://example.com/report?token=${TOKEN}`, configPath: '.eventproof.yaml',
  });
  assertNoSecrets('PR 코멘트', md);
  assertNoSecrets('baseline', JSON.stringify(makeBaseline(d.findings)));
  assert.equal(d.events[0]!.properties.email, EMAIL, '판정 입력 원본 불변');
  assert.equal((d.findings[0]!.actual as { phone: string }).phone, PHONE);
});
