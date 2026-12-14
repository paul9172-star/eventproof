import { Frame, Page } from 'playwright-core';
import { Step } from '../core/types';

/** 흔한 CMP의 수락 버튼 셀렉터. 휴리스틱보다 먼저 시도한다. */
export const KNOWN_CONSENT_SELECTORS = [
  '#onetrust-accept-btn-handler', // OneTrust
  '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll', // Cookiebot
  '#CybotCookiebotDialogBodyButtonAccept',
  '#didomi-notice-agree-button', // Didomi
  '.qc-cmp2-summary-buttons button[mode="primary"]', // Quantcast
  '#usercentrics-root [data-testid="uc-accept-all-button"]', // Usercentrics (shadow DOM은 텍스트 휴리스틱이 보완)
  '[data-testid="uc-accept-all-button"]',
  '.osano-cm-accept-all', // Osano
  '#iubenda-cs-accept-btn', // iubenda
  '.cc-allow', // Cookie Consent (Insites)
  '.cookie-accept', '.cookies-accept', '#cookie-accept', '#cookies-accept',
  '[data-testid="cookie-accept"]', '[data-testid="consent-accept"]',
  '[aria-label="Accept all cookies"]', '[aria-label="Accept cookies"]',
  '[aria-label="모든 쿠키 허용"]', '[aria-label="쿠키 모두 허용"]',
];

const MARK = 'data-eventproof-consent-target';

interface Candidate { score: number; label: string }

/**
 * 프레임 안에서 동의 수락 후보를 찾아 표식을 남긴다.
 * 거부/설정 버튼은 제외하고, 동의 문구 + 쿠키/개인정보 맥락이 겹칠 때만 채택한다.
 */
async function markCandidate(frame: Frame, customText?: string): Promise<Candidate | null> {
  return frame.evaluate(({ mark, customText }) => {
    const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
    const ACCEPT_STRONG = [
      '모두 동의', '전체 동의', '모두 허용', '전체 허용', '쿠키 모두 허용', '모든 쿠키 허용',
      'accept all', 'allow all', 'accept all cookies', 'allow all cookies', 'accept cookies',
    ];
    const ACCEPT = [
      '동의합니다', '동의', '쿠키 허용', '허용', '확인', '수락', '동의하고 계속', '동의 후 계속',
      'i agree', 'agree', 'accept', 'allow', 'got it', 'ok', 'okay', 'yes', 'continue',
    ];
    const REJECT = [
      '거부', '거절', '동의하지', '필수만', '필요한 쿠키만', '설정', '관리', '자세히', '선택',
      'reject', 'decline', 'deny', 'manage', 'settings', 'preferences', 'customize', 'customise',
      'only necessary', 'necessary only', 'learn more', 'more options', 'save choices',
    ];
    const CONTEXT = /cookie|consent|privacy|gdpr|ccpa|cmp|쿠키|동의|개인정보|프라이버시/i;

    const collect = (root: Document | ShadowRoot, out: Element[]) => {
      root.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"]').forEach((el) => out.push(el));
      root.querySelectorAll('*').forEach((el) => { if ((el as HTMLElement).shadowRoot) collect((el as HTMLElement).shadowRoot!, out); });
    };
    const els: Element[] = [];
    collect(document, els);

    let best: { el: Element; score: number; label: string } | null = null;
    for (const el of els) {
      const he = el as HTMLElement;
      const rect = he.getBoundingClientRect();
      const style = getComputedStyle(he);
      if (rect.width === 0 || rect.height === 0 || style.display === 'none' || style.visibility === 'hidden') continue;
      if ((el as HTMLButtonElement).disabled || he.getAttribute('aria-disabled') === 'true') continue;
      const label = norm(he.innerText || he.textContent || (el as HTMLInputElement).value || he.getAttribute('aria-label') || '');
      if (!label || label.length > 60) continue;
      if (REJECT.some((r) => label.includes(r))) continue;

      // 조상 맥락: id/class/텍스트에 쿠키·동의·개인정보 신호가 있는지
      let context = false;
      let node: Element | null = el;
      for (let depth = 0; node && depth < 6; depth++, node = node.parentElement) {
        const sig = `${node.id} ${typeof node.className === 'string' ? node.className : ''} ${node.getAttribute?.('role') ?? ''}`;
        if (CONTEXT.test(sig)) { context = true; break; }
        const t = norm((node as HTMLElement).innerText || '');
        if (t.length <= 600 && CONTEXT.test(t)) { context = true; break; }
      }

      let score = 0;
      if (customText) {
        if (!label.includes(norm(customText))) continue;
        score = 50 + (context ? 20 : 0);
      } else if (ACCEPT_STRONG.some((a) => label === a || label.startsWith(a))) {
        score = 40 + (context ? 20 : 0);
      } else if (ACCEPT.some((a) => label === a)) {
        if (!context) continue; // '확인/동의' 단독은 맥락 없이는 오탐 위험
        score = 30;
      } else if (ACCEPT.some((a) => label.includes(a)) && context) {
        score = 20;
      } else {
        continue;
      }
      if (!best || score > best.score) best = { el, score, label };
    }
    if (!best) return null;
    document.querySelectorAll(`[${mark}]`).forEach((e) => e.removeAttribute(mark));
    best.el.setAttribute(mark, '1');
    return { score: best.score, label: best.label };
  }, { mark: MARK, customText }).catch(() => null);
}

export interface ConsentResult { clicked: boolean; detail: string }

/**
 * CMP 동의 배너의 수락 버튼을 찾아 클릭한다.
 * selector 지정 시 그 셀렉터만, text 지정 시 그 문구를, 둘 다 없으면
 * 흔한 CMP 셀렉터 → 동의 문구 휴리스틱 순으로 찾는다.
 * 배너가 없으면 optional(기본 true)일 때 실패가 아니라 통과로 처리한다.
 */
export async function runConsentStep(page: Page, step: Step): Promise<ConsentResult> {
  const timeout = step.timeout_ms ?? 3000;
  const optional = step.optional ?? true;
  const deadline = Date.now() + timeout;

  const tryClick = async (): Promise<string | null> => {
    if (step.selector) {
      const loc = page.locator(step.selector).first();
      if (await loc.isVisible().catch(() => false)) {
        await loc.click({ timeout: Math.max(500, deadline - Date.now()) });
        return `selector ${step.selector}`;
      }
      return null;
    }
    // 1) 흔한 CMP 셀렉터
    for (const sel of KNOWN_CONSENT_SELECTORS) {
      const loc = page.locator(sel).first();
      if (await loc.isVisible().catch(() => false)) {
        await loc.click({ timeout: Math.max(500, deadline - Date.now()) }).catch(() => { throw new Error(`동의 버튼 클릭 실패: ${sel}`); });
        return sel;
      }
    }
    // 2) 동의 문구 휴리스틱 (모든 프레임, Shadow DOM 포함)
    for (const frame of page.frames()) {
      const cand = await markCandidate(frame, step.text);
      if (cand) {
        await frame.locator(`[${MARK}="1"]`).first().click({ timeout: Math.max(500, deadline - Date.now()) });
        return `"${cand.label}"`;
      }
    }
    return null;
  };

  for (;;) {
    const hit = await tryClick();
    if (hit) return { clicked: true, detail: `동의 수락 클릭: ${hit}` };
    if (Date.now() >= deadline) break;
    await page.waitForTimeout(Math.min(200, Math.max(0, deadline - Date.now())));
  }
  if (optional) return { clicked: false, detail: '동의 배너 없음 (optional이라 통과)' };
  throw new Error(step.selector
    ? `동의 버튼을 찾지 못했습니다: ${step.selector}`
    : '동의 배너의 수락 버튼을 찾지 못했습니다 (selector로 직접 지정해 보세요)');
}
