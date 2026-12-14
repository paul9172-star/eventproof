import { test } from 'node:test';
import assert from 'node:assert';
import { judge } from '../src/core/judge';
import { parseSpec } from '../src/core/spec';
import { ScenarioRun } from '../src/core/types';
import {
  classifyLoginScreen, hasAuthContext, intendsLoginScreen, isLoginUrl,
  LoginScreenObservation,
} from '../src/runner/session';

const obs = (over: Partial<LoginScreenObservation> = {}): LoginScreenObservation => ({
  url: 'http://127.0.0.1:4173/mypage',
  visiblePasswordInputs: 0,
  loginForms: 0,
  hasUsernameInput: false,
  hasLoginSubmit: false,
  loginRequiredText: false,
  loginRequiredHeading: false,
  sessionExpiredText: false,
  hasLoginCta: false,
  ...over,
});

test('로그인 화면 분류: 강한 신호가 겹칠 때만 세션 만료 의심', () => {
  // storage_state 만료로 /mypage가 로그인 필요 화면을 보여주는 형태
  assert.deepEqual(
    classifyLoginScreen(obs({ loginRequiredText: true, loginRequiredHeading: true }))?.signals,
    ['로그인 필요 문구'],
  );
  // 로그인 URL로 리다이렉트 + 로그인 폼
  const redirected = classifyLoginScreen(obs({
    url: 'http://127.0.0.1:4173/login?next=/mypage',
    visiblePasswordInputs: 1,
    loginForms: 1,
    hasUsernameInput: true,
    hasLoginSubmit: true,
  }));
  assert.ok(redirected?.signals.includes('로그인 URL'));
  assert.ok(redirected?.signals.includes('로그인 폼'));
  // 세션 만료 문구는 URL이 그대로여도 강한 신호
  assert.ok(classifyLoginScreen(obs({ sessionExpiredText: true }))?.signals.includes('세션 만료/다시 로그인 문구'));
  // URL 쿼리의 민감값은 suspect URL에 남지 않는다
  const masked = classifyLoginScreen(obs({
    url: 'http://127.0.0.1:4173/login?access_token=secret-token-value',
    visiblePasswordInputs: 1,
    loginForms: 1,
  }));
  assert.equal(masked?.url.includes('secret-token-value'), false);
});

test('로그인 화면 분류 오탐 방지: 결제·회원가입·비밀번호 변경·일반 페이지는 제외', () => {
  // 결제 페이지: 이메일+비밀번호 필드가 있어도 로그인 폼 의미가 없으면 제외
  assert.equal(classifyLoginScreen(obs({
    url: 'http://127.0.0.1:4173/checkout',
    visiblePasswordInputs: 1,
    hasUsernameInput: true,
    hasLoginCta: true,
  })), undefined);
  // 회원가입: 비밀번호+아이디가 있어도 로그인 제출이 아니면 제외
  assert.equal(classifyLoginScreen(obs({
    url: 'http://127.0.0.1:4173/signup',
    visiblePasswordInputs: 2,
    hasUsernameInput: true,
    hasLoginCta: true,
  })), undefined);
  // 비밀번호 변경: 현재/새 비밀번호 필드만으로 제외
  assert.equal(classifyLoginScreen(obs({
    url: 'http://127.0.0.1:4173/settings/password',
    visiblePasswordInputs: 3,
    hasUsernameInput: true,
  })), undefined);
  // 로그인 URL이어도 폼·문구가 없는 안내 페이지는 제외
  assert.equal(classifyLoginScreen(obs({ url: 'http://127.0.0.1:4173/login' })), undefined);
  // 헤더의 로그인 버튼만 있는 일반 페이지 제외
  assert.equal(classifyLoginScreen(obs({ hasLoginCta: true })), undefined);
  // author 등 auth를 포함한 다른 단어는 로그인 URL이 아니다
  assert.equal(isLoginUrl('http://127.0.0.1:4173/author/profile'), false);
  assert.equal(isLoginUrl('http://127.0.0.1:4173/mypage?returnUrl=/login'), false);
  assert.equal(isLoginUrl('http://127.0.0.1:4173/#/sign-in'), true);
});

const yaml = (extra: string, steps = '[]', path = '/mypage') => `
version: 1
base_url: "http://127.0.0.1:4173"
provider: ga4
${extra}
capture: { settle_ms: 400 }
policy: { undocumented: off }
scenarios:
  - id: mypage
    path: "${path}"
    steps: ${steps}
    expect_events: [mypage_view]
events:
  mypage_view: { max_fires: 1 }
`;

test('인증 맥락과 원래 로그인 화면 의도를 구분한다', () => {
  const anon = parseSpec(yaml(''));
  assert.equal(hasAuthContext(anon, anon.scenarios[0]!), false);

  const stored = parseSpec(yaml('storage_state: ./auth.json'));
  assert.equal(hasAuthContext(stored, stored.scenarios[0]!), true);
  assert.equal(intendsLoginScreen(stored.scenarios[0]!), false);

  const loginPage = parseSpec(yaml('storage_state: ./auth.json', '[]', '/login'));
  assert.equal(intendsLoginScreen(loginPage.scenarios[0]!), true, '로그인 화면 자체 검사는 오탐 제외');

  const loginStep = parseSpec(yaml('', `[{ action: login, url: "/login", username: env:U, password: env:P, username_selector: "#u", password_selector: "#p", submit_selector: "#s" }]`));
  assert.equal(hasAuthContext(loginStep, loginStep.scenarios[0]!), true);
  assert.equal(intendsLoginScreen(loginStep.scenarios[0]!), false, 'login 제출 뒤에는 이탈이 기대됨');

  const logout = parseSpec(yaml('storage_state: ./auth.json', `[{ action: click, selector: "[data-testid=logout]" }]`));
  assert.equal(intendsLoginScreen(logout.scenarios[0]!), true, '의도한 로그아웃 이동은 제외');
});

test('E100 판정: 인증 맥락에서만 세션 만료 의심을 구분 표시한다', () => {
  const suspect = { url: 'http://127.0.0.1:4173/login', signals: ['로그인 URL', '로그인 폼'] };
  const mkRun = (spec: ReturnType<typeof parseSpec>): ScenarioRun => ({
    id: 'mypage', spec: spec.scenarios[0]!, startedAt: 0, endedAt: 1000,
    steps: [], blocked: [], sessionExpirySuspect: suspect,
  });

  const stored = parseSpec(yaml('storage_state: ./auth.json'));
  const finding = judge(stored, [mkRun(stored)], [], []).findings[0]!;
  assert.equal(finding.code, 'E100', '코드는 기존 E100 유지');
  assert.match(finding.message, /세션 만료 의심 \(로그인 화면으로 떨어짐: 로그인 URL, 로그인 폼\)/);
  assert.match(finding.hint!, /storage_state 재발급/);
  assert.deepEqual(finding.actual, {
    observed: 0, sessionExpirySuspected: true,
    signals: ['로그인 URL', '로그인 폼'], url: 'http://127.0.0.1:4173/login',
  });

  // 인증 맥락이 없으면 suspect가 있어도 표시하지 않는다 (익명 방문의 정상 로그인 화면)
  const anon = parseSpec(yaml(''));
  const anonFinding = judge(anon, [mkRun(anon)], [], []).findings[0]!;
  assert.doesNotMatch(anonFinding.message, /세션 만료 의심/);
  assert.equal(anonFinding.actual, '관측 0건');
});
