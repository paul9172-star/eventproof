import { test } from 'node:test';
import assert from 'node:assert';
import { Finding } from '../src/core/types';
import { diffBaseline, fingerprint, makeBaseline, parseBaseline } from '../src/ci/baseline';
import { findStickyComment, PR_COMMENT_MARKER, renderPrComment } from '../src/ci/pr-comment';
import { prNumberFromEnv, upsertPrComment } from '../src/ci/github';

const f = (over: Partial<Finding>): Finding => ({
  id: 'x', code: 'E200', severity: 'error', category: 'DATA',
  scenarioId: 'checkout', event: 'purchase',
  message: "필수 파라미터 'currency'이(가) 패킷에 없습니다", ...over,
});
const coverage = { covered: 2, total: 4, ratio: 0.5, missing: ['refund_requested'], coveredNames: ['purchase', 'cart_view'] };

test('baseline: 지문은 숫자·따옴표 값이 달라도 같은 결함이면 같다', () => {
  const a = f({ code: 'E201', message: '\'value\' 타입 불일치: 기대 number ≠ 실제 string("24,000원")' });
  const b = f({ code: 'E201', message: '\'value\' 타입 불일치: 기대 number ≠ 실제 string("9,900원")' });
  assert.equal(fingerprint(a), fingerprint(b));
  const c = f({ code: 'E201', message: '\'currency\' 타입 불일치: 기대 number ≠ 실제 string("9,900원")' });
  assert.notEqual(fingerprint(a), fingerprint(c), '파라미터가 다르면 다른 결함');
});

test('baseline diff: 기존은 숨기고 신규만, 고쳐진 건 resolved로 센다', () => {
  const known = f({});
  const fixed = f({ code: 'E300', severity: 'warning', event: 'cart_view', scenarioId: 'cart', message: "'cart_view'이(가) 2회 발사됐습니다 (허용 1회)" });
  const baseline = makeBaseline([known, fixed], new Date('2026-12-14T00:00:00Z'));
  const fresh = f({ code: 'W400', severity: 'warning', event: 'purchase_done', message: "택소노미에 없는 이벤트 'purchase_done'이(가) 1회 발사됐습니다" });
  const diff = diffBaseline([known, fresh], baseline);
  assert.deepEqual(diff.newFindings, [fresh]);
  assert.deepEqual(diff.knownFindings, [known]);
  assert.equal(diff.resolvedCount, 1);
});

test('baseline 파일 형식: round-trip과 형식 오류 거부', () => {
  const baseline = makeBaseline([f({})]);
  assert.deepEqual(parseBaseline(JSON.stringify(baseline)), baseline);
  assert.throws(() => parseBaseline('{"version":2,"findings":[]}'));
  assert.throws(() => parseBaseline('{"version":1,"findings":[{"code":"E200"}]}'));
});

test('PR 코멘트: 마커·표·5행 초과 접기·기준선 안내', () => {
  const findings = Array.from({ length: 7 }, (_, i) =>
    f({ code: 'E200', event: `ev${i}`, message: `필수 파라미터 'p${i}' 누락 | 파이프` }));
  const md = renderPrComment({
    findings, knownCount: 3, resolvedCount: 1,
    scenarioCount: 3, failedScenarioCount: 2, coverage,
    durationMs: 41000, exitCode: 1, failOn: 'error',
    artifactUrl: 'https://example.com/artifact', configPath: '.eventproof.yaml',
  });
  assert.ok(md.startsWith(PR_COMMENT_MARKER));
  assert.match(md, /신규 결함 7개/);
  assert.match(md, /나머지 2개 결함/);
  assert.match(md, /기존 결함 3개는 기준선으로 숨김/);
  assert.match(md, /고쳐진 결함 1개/);
  assert.match(md, /\[HTML 리포트 열기\]\(https:\/\/example\.com\/artifact\)/);
  assert.ok(!md.includes('누락 | 파이프'), '표 셀의 파이프는 이스케이프');
  assert.match(md, /누락 \\\| 파이프/);
});

test('PR 코멘트: 통과 상태와 E010 표기', () => {
  const pass = renderPrComment({
    findings: [], scenarioCount: 3, failedScenarioCount: 0, coverage,
    durationMs: 5000, exitCode: 0, failOn: 'error',
  });
  assert.match(pass, /✅ 3개 시나리오 통과/);
  const blocked = renderPrComment({
    findings: [f({ code: 'E010', category: 'INFRA', event: null, message: '다른 요소에 가려 클릭 불가' })],
    scenarioCount: 1, failedScenarioCount: 1, coverage,
    durationMs: 3000, exitCode: 3, failOn: 'error',
  });
  assert.match(blocked, /실행\/UI 차단/);
  assert.match(blocked, /데이터 결함 아님/);
});

test('sticky 코멘트 찾기: 마커 있는 것만', () => {
  assert.equal(findStickyComment([{ id: 1, body: '일반 코멘트' }]), null);
  assert.equal(findStickyComment([{ id: 1, body: 'x' }, { id: 2, body: `${PR_COMMENT_MARKER}\n본문` }])?.id, 2);
});

test('upsert: 토큰 없으면 스킵 (포크 PR에서 실패하지 않음)', async () => {
  const r = await upsertPrComment({ repository: 'o/r', prNumber: 1, body: 'x' });
  assert.equal(r.status, 'skipped');
  const r2 = await upsertPrComment({ token: 't', body: 'x' });
  assert.equal(r2.status, 'skipped');
});

test('upsert: 기존 마커 코멘트는 PATCH, 없으면 POST, 403이면 스킵', async () => {
  const calls: { url: string; method: string }[] = [];
  const fake = (comments: unknown[], writeStatus = 201) => (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method ?? 'GET' });
    if ((init?.method ?? 'GET') === 'GET') {
      return { ok: true, status: 200, json: async () => comments } as Response;
    }
    return { ok: writeStatus < 300, status: writeStatus, json: async () => ({ id: 99 }) } as Response;
  }) as typeof fetch;

  calls.length = 0;
  const created = await upsertPrComment({ token: 't', repository: 'o/r', prNumber: 7, body: 'b', fetchFn: fake([]) });
  assert.equal(created.status, 'created');
  assert.match(calls[1]!.url, /issues\/7\/comments$/);
  assert.equal(calls[1]!.method, 'POST');

  calls.length = 0;
  const updated = await upsertPrComment({
    token: 't', repository: 'o/r', prNumber: 7, body: 'b',
    fetchFn: fake([{ id: 42, body: `${PR_COMMENT_MARKER} 옛 본문` }], 200),
  });
  assert.equal(updated.status, 'updated');
  assert.match(calls[1]!.url, /issues\/comments\/42$/);
  assert.equal(calls[1]!.method, 'PATCH');

  const denied = await upsertPrComment({ token: 't', repository: 'o/r', prNumber: 7, body: 'b', fetchFn: fake([], 403) });
  assert.equal(denied.status, 'skipped');
});

test('PR 번호: env·ref·이벤트 파일 순으로 찾는다', () => {
  const noFile = () => { throw new Error('없음'); };
  assert.equal(prNumberFromEnv({ EVENTPROOF_PR_NUMBER: '12' }, noFile), 12);
  assert.equal(prNumberFromEnv({ GITHUB_REF: 'refs/pull/34/merge' }, noFile), 34);
  assert.equal(
    prNumberFromEnv({ GITHUB_EVENT_PATH: '/tmp/ev.json' }, () => JSON.stringify({ pull_request: { number: 56 } })),
    56,
  );
  assert.equal(prNumberFromEnv({ GITHUB_REF: 'refs/heads/main' }, noFile), undefined);
});

test('PR 코멘트: 사이트가 정한 문자열은 @멘션·HTML·코드 스팬 탈출로 해석되지 않는다', () => {
  const md = renderPrComment({
    findings: [f({ scenarioId: '@octocat', event: 'buy`@octocat`', message: "<img src=x> @octocat 누락" })],
    scenarioCount: 1, failedScenarioCount: 1, coverage, durationMs: 1000, exitCode: 1, failOn: 'error',
  });
  assert.ok(!/(^|[^`])@octocat/.test(md.replace(/`[^`\n]*`/g, '')), '코드 스팬 밖에 맨 @멘션이 없다');
  assert.ok(!md.includes('<img'), 'HTML 태그는 이스케이프');
  assert.ok(md.includes("`buy'@octocat'`"), '이벤트 이름의 백틱은 코드 스팬을 깨지 않는다');
});
