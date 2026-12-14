import type { Page } from 'playwright-core';
import type { Scenario, SessionExpirySuspect, Spec } from '../core/types';
import { maskUrl } from '../core/mask';

/**
 * 로그인 화면 휴리스틱의 원시 관찰값.
 * 페이지 본문 원문은 저장하지 않고, 판정에 필요한 불리언/개수만 남긴다.
 */
export interface LoginScreenObservation {
  url: string;
  visiblePasswordInputs: number;
  /** 비밀번호 입력이 있는 폼 중 로그인 폼으로 볼 만한 의미 신호가 있는 폼 수 */
  loginForms: number;
  /** 비밀번호와 함께 보이는 아이디/이메일 입력 */
  hasUsernameInput: boolean;
  /** "로그인" / "Sign in" 제출 버튼 */
  hasLoginSubmit: boolean;
  /** 제목·알림·대화상자 등 눈에 띄는 위치의 로그인 필요 문구 */
  loginRequiredText: boolean;
  /** h1/h2 제목 자체가 로그인 필요 문구 (CTA가 없어도 강한 신호) */
  loginRequiredHeading: boolean;
  /** 세션 만료/다시 로그인 문구 */
  sessionExpiredText: boolean;
  /** 로그인 링크/버튼 CTA */
  hasLoginCta: boolean;
}

const LOGIN_PATH_TOKENS = new Set(['login', 'signin', 'auth', 'oauth', 'sso']);

/** URL 경로(해시 라우트 포함)가 로그인 경로인지. 쿼리의 returnUrl 등은 보지 않는다. */
export function isLoginUrl(rawUrl: string): boolean {
  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch { return false; }
  const route = `${parsed.pathname} ${parsed.hash.replace(/^#/, '')}`.toLowerCase();
  const tokens = route.split(/[^a-z0-9]+/).filter(Boolean);
  if (tokens.some((t) => LOGIN_PATH_TOKENS.has(t))) return true;
  // /sign-in, /log-in 처럼 하이픈으로 갈라진 형태
  return /(^|[^a-z])(sign|log)[-_]?in([^a-z]|$)/.test(route);
}

/**
 * 관찰값을 "로그인 화면으로 떨어졌다"로 볼 수 있는지 분류한다.
 * 비밀번호 필드 하나만으로는 부족하다(결제·회원가입·비밀번호 변경 화면 오탐 방지).
 * URL·폼 의미·문구 중 서로 다른 신호가 겹칠 때만 의심으로 본다.
 */
export function classifyLoginScreen(obs: LoginScreenObservation): SessionExpirySuspect | undefined {
  const signals: string[] = [];
  const loginUrl = isLoginUrl(obs.url);
  const hasPassword = obs.visiblePasswordInputs > 0;
  const semanticLoginForm = obs.loginForms > 0;
  const credentialForm = hasPassword && obs.hasUsernameInput && obs.hasLoginSubmit;

  if (obs.sessionExpiredText) signals.push('세션 만료/다시 로그인 문구');
  if (obs.loginRequiredText) signals.push('로그인 필요 문구');
  if (loginUrl && (hasPassword || semanticLoginForm || obs.loginRequiredText)) {
    signals.push('로그인 URL');
  }
  if (semanticLoginForm) signals.push('로그인 폼');
  else if (credentialForm) signals.push('아이디·비밀번호·로그인 버튼');

  const strong =
    obs.sessionExpiredText ||
    obs.loginRequiredHeading ||
    (obs.loginRequiredText && (loginUrl || hasPassword || obs.hasLoginCta)) ||
    (loginUrl && (hasPassword || semanticLoginForm)) ||
    semanticLoginForm ||
    credentialForm;
  if (!strong || signals.length === 0) return undefined;
  return { url: maskUrl(obs.url), signals: [...new Set(signals)] };
}

/** storage_state를 쓰거나 시나리오 안에서 로그인하는 경우에만 세션 만료를 의심한다. */
export function hasAuthContext(spec: Spec, scenario: Scenario): boolean {
  return Boolean(spec.storage_state) || scenario.steps.some((s) => s.action === 'login') || hasManualLoginAttempt(scenario);
}

function hasManualLoginAttempt(scenario: Scenario): boolean {
  const fillsPassword = scenario.steps.some((s) =>
    s.action === 'fill' && /password|passwd|pwd/i.test(s.selector ?? ''));
  const clicksLogin = scenario.steps.some((s) =>
    s.action === 'click' && /login|sign[-_ ]?in|submit/i.test(s.selector ?? ''));
  return fillsPassword && clicksLogin;
}

/**
 * 시나리오가 원래 로그인 화면에 머무는 것이 목적인지 본다.
 * 예: storage_state가 있어도 /login 자체의 이벤트를 검사하는 시나리오에서는
 * 로그인 폼이 보이는 것이 정상이므로 세션 만료로 표시하지 않는다.
 * 반대로 login 스텝 제출 뒤에도 로그인 화면이면 로그인 실패/만료 의심 대상이다.
 */
export function intendsLoginScreen(scenario: Scenario): boolean {
  // 로그아웃을 눌러 로그인 화면으로 가는 시나리오는 의도된 이동이다.
  if (scenario.steps.some((s) => s.action === 'click' && /logout|log[-_ ]?out|sign[-_ ]?out/i.test(s.selector ?? ''))) {
    return true;
  }
  let intended = isLoginUrl(`http://eventproof.invalid${scenario.path.startsWith('/') ? '' : '/'}${scenario.path}`);
  for (const step of scenario.steps) {
    if (step.action === 'login') {
      intended = false; // 제출 후에는 로그인 화면을 벗어나 있어야 한다
    } else if (step.action === 'goto' && step.path) {
      intended = isLoginUrl(`http://eventproof.invalid${step.path.startsWith('/') ? '' : '/'}${step.path}`);
    }
  }
  // 수동으로 비밀번호를 넣고 로그인 버튼을 누른 경우도 제출 후 이탈이 기대된다.
  if (intended && hasManualLoginAttempt(scenario)) intended = false;
  return intended;
}

/** 현재 페이지가 로그인 화면인지 관찰한다. 실패하면 undefined(판정을 막지 않음). */
export async function detectSessionExpiry(page: Page): Promise<SessionExpirySuspect | undefined> {
  const obs = await page.evaluate((): LoginScreenObservation => {
    const visible = (el: Element): boolean => {
      const r = (el as HTMLElement).getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      const style = getComputedStyle(el as HTMLElement);
      return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || '1') > 0;
    };
    const textOf = (el: Element): string => {
      const input = el as HTMLInputElement;
      return `${el.textContent ?? ''} ${input.value ?? ''} ${el.getAttribute('aria-label') ?? ''}`.replace(/\s+/g, ' ').trim();
    };
    const loginWords = /로그인|log\s*in|sign\s*in/i;
    const passwords = [...document.querySelectorAll('input[type="password"]')].filter(visible);
    const usernameSelector = [
      'input[autocomplete="username"]', 'input[autocomplete="email"]',
      'input[type="email"]', 'input[name*="user" i]', 'input[name*="email" i]',
      'input[id*="user" i]', 'input[id*="email" i]',
    ].join(',');
    const hasUsernameInput = [...document.querySelectorAll(usernameSelector)].some(visible);

    let loginForms = 0;
    let hasLoginSubmit = false;
    for (const form of [...document.querySelectorAll('form')].filter(visible)) {
      if (![...form.querySelectorAll('input[type="password"]')].some(visible)) continue;
      const formIdentity = [
        form.getAttribute('action') ?? '', form.id, form.className,
        form.getAttribute('name') ?? '', form.getAttribute('aria-label') ?? '',
        form.getAttribute('data-testid') ?? '',
      ].join(' ');
      const submits = [...form.querySelectorAll('button, input[type="submit"], input[type="button"]')]
        .filter(visible)
        .map(textOf);
      const loginSubmit = submits.some((t) => loginWords.test(t));
      if (loginSubmit) hasLoginSubmit = true;
      const formHasUsername = [...form.querySelectorAll(usernameSelector)].some(visible);
      const currentPassword = [...form.querySelectorAll('input[type="password"][autocomplete="current-password"]')].some(visible);
      if (
        /login|log[-_ ]?in|sign[-_ ]?in|auth|oauth|sso/i.test(formIdentity) ||
        (formHasUsername && loginSubmit) ||
        (formHasUsername && currentPassword && loginSubmit)
      ) loginForms++;
    }
    // 폼 밖 "로그인" 링크/버튼은 회원가입·일반 페이지에도 흔하므로 제출 신호로 보지 않는다.
    // (hasLoginCta로만 따로 기록해 로그인 필요 문구와 겹칠 때 보조 신호로 쓴다.)

    const prominent = [...document.querySelectorAll('h1, h2, [role="alert"], [role="dialog"], [aria-live]')]
      .filter(visible)
      .map((el) => el.textContent ?? '')
      .join(' ')
      .replace(/\s+/g, ' ');
    const headings = [...document.querySelectorAll('h1, h2')]
      .filter(visible)
      .map((el) => el.textContent ?? '')
      .join(' ')
      .replace(/\s+/g, ' ');
    const bodyText = (document.body?.innerText ?? '').slice(0, 20000).replace(/\s+/g, ' ');
    const expiredPattern = /세션[^.]{0,20}만료|로그인[^.]{0,20}만료|다시\s*로그인|재로그인|session\s+(has\s+)?expired|login\s+expired|please\s+log\s*in\s+again|sign\s*in\s+again/i;
    const requiredPattern = /로그인이\s*필요|로그인\s*후\s*(이용|사용)|로그인해\s*주세요|로그인이\s*필요한|please\s+log\s*in|log\s*in\s+required|sign\s*in\s+to\s+continue|authentication\s+required/i;
    const hasLoginCta = [...document.querySelectorAll('a, button')]
      .filter(visible)
      .some((el) => loginWords.test(textOf(el)) || /login|sign[-_ ]?in/i.test((el as HTMLAnchorElement).href ?? ''));

    return {
      url: location.href,
      visiblePasswordInputs: passwords.length,
      loginForms,
      hasUsernameInput,
      hasLoginSubmit,
      loginRequiredText: requiredPattern.test(prominent),
      loginRequiredHeading: requiredPattern.test(headings),
      sessionExpiredText: expiredPattern.test(prominent) || expiredPattern.test(bodyText),
      hasLoginCta,
    };
  }).catch(() => undefined);
  return obs ? classifyLoginScreen(obs) : undefined;
}
