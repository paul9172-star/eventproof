import {
  Coverage, DecodeError, EventSpec, Finding, FindingCode, NormalizedEvent,
  ProviderId, Rule, ScenarioRun, Severity, Spec,
} from './types';
import { maskPreview, maskUrl } from './mask';

const DEFAULT_SEVERITY: Record<FindingCode, Severity> = {
  E010: 'error', E100: 'error', E200: 'error', E201: 'error', E202: 'error',
  E203: 'error', E204: 'error', E205: 'error', E300: 'error', E301: 'error',
  E500: 'error', W400: 'warning', W401: 'warning', W402: 'error', W403: 'warning',
  I900: 'info', I910: 'info',
};

/**
 * GA4가 items[]를 이커머스 파라미터로 취급하는 권장 이벤트.
 * 이 목록 밖의 이벤트에 items를 넘기면 gtag가 패킷에서 버릴 수 있다.
 */
export const GA4_ECOMMERCE_EVENTS = new Set([
  'view_item_list',
  'select_item',
  'view_item',
  'add_to_wishlist',
  'add_to_cart',
  'remove_from_cart',
  'view_cart',
  'begin_checkout',
  'add_shipping_info',
  'add_payment_info',
  'purchase',
  'refund',
  'view_promotion',
  'select_promotion',
]);

/**
 * SDK가 설정만으로 자동 발사하는 이벤트. 택소노미에 없어도 기본적으로
 * W400 미등록 경고를 내지 않는다(policy.allow_sdk_auto_events: false로 끔).
 * 택소노미에 명시하면 일반 이벤트와 똑같이 스키마·횟수·deprecated 판정을 받는다.
 */
export const SDK_AUTO_EVENTS: Record<ProviderId, ReadonlySet<string>> = {
  ga4: new Set([
    // 자동 수집 + 향상된 측정 + GTM 기본 이벤트
    'first_visit', 'session_start', 'user_engagement', 'page_view', 'scroll',
    'click', 'view_search_results', 'video_start', 'video_progress', 'video_complete',
    'file_download', 'form_start', 'form_submit',
    'gtm.js', 'gtm.dom', 'gtm.load',
  ]),
  amplitude: new Set([
    // Browser SDK 2 autocapture. 버전에 따라 접두사·세션 이벤트 표기가 달라 함께 허용한다.
    '[Amplitude] Attribution', '[Amplitude] Page Viewed', '[Amplitude] Form Started',
    '[Amplitude] Form Submitted', '[Amplitude] File Downloaded', '[Amplitude] Element Clicked',
    '[Amplitude] Element Changed', '[Amplitude] Rage Click', '[Amplitude] Dead Click',
    '[Amplitude] Error Click', '[Amplitude] Thrashed Cursor', '[Amplitude] Network Request',
    '[Amplitude] Web Vitals', '[Amplitude] Start Session', '[Amplitude] End Session',
    'Page viewed', 'Session Started', 'Session Ended', 'Form started', 'Form submitted',
    'File downloaded', 'Element clicked', 'Element changed',
    'session_start', 'session_end',
  ]),
  mixpanel: new Set([
    // JavaScript SDK autocapture의 raw event name
    '$mp_web_page_view', '$mp_click', '$mp_dead_click', '$mp_rage_click',
    '$mp_input_change', '$mp_scroll', '$mp_page_leave', '$mp_form_submit',
    '$mp_page_view', '$mp_element_clicked', '$mp_page_scroll',
  ]),
  // Meta Pixel 자동 이벤트(Microdata 등 자동 수집)는 config 의존이라 기본 허용 목록을 두지 않는다.
  // PageView 등 표준 이벤트도 명시 발사가 원칙이라 택소노미 판정을 그대로 받는다.
  meta: new Set(),
  custom: new Set(),
};

export function isSdkAutoEvent(event: Pick<NormalizedEvent, 'provider' | 'name' | 'properties'>): boolean {
  // GA4 향상된 측정의 click은 outbound=true인 외부 링크 클릭만 자동 이벤트다.
  // 같은 이름의 수동 click까지 숨기지 않는다.
  if (event.provider === 'ga4' && event.name === 'click') {
    const outbound = event.properties.outbound;
    return outbound === true || outbound === 'true' || outbound === 1 || outbound === '1';
  }
  if (SDK_AUTO_EVENTS[event.provider].has(event.name)) return true;
  // 벤더가 예약한 자동 수집 네임스페이스는 SDK 버전이 늘어도 같은 성격이다.
  if (event.provider === 'amplitude') return event.name.startsWith('[Amplitude] ');
  if (event.provider === 'mixpanel') return event.name.startsWith('$mp_');
  return false;
}

const GTAG_ITEMS_DROPPED_HINT = 'gtag가 비이커머스 이벤트의 items를 버렸을 가능성(view_cart 등 이커머스 이벤트명 확인)';

let seq = 0;
function mk(code: FindingCode, partial: Partial<Finding> & { message: string }): Finding {
  return {
    id: `f_${(++seq).toString(36)}${Date.now().toString(36).slice(-3)}`,
    code, severity: DEFAULT_SEVERITY[code],
    category: code === 'E010' ? 'INFRA' : 'DATA',
    scenarioId: null, event: null, ...partial,
  };
}

export interface JudgeResult { findings: Finding[]; coverage: Coverage; needsReview: boolean }

export function judge(spec: Spec, runs: ScenarioRun[], events: NormalizedEvent[], decodeErrors: DecodeError[]): JudgeResult {
  seq = 0;
  const findings: Finding[] = [];
  const byScenario = new Map<string, NormalizedEvent[]>();
  for (const e of events) {
    const arr = byScenario.get(e.scenarioId) ?? [];
    arr.push(e); byScenario.set(e.scenarioId, arr);
  }

  for (const run of runs) {
    const window = byScenario.get(run.id) ?? [];

    // E010 CLICK_BLOCKED — 실행/UI 차단. 데이터 결함(E100)으로 뭉뚱그리지 않는다.
    for (const b of run.blocked) {
      findings.push(mk('E010', {
        scenarioId: run.id,
        message: `다른 요소에 가려 클릭 불가: '${b.selector}'의 약 ${b.coveragePct}%를 ${b.covering}이(가) 덮고 있어 클릭이 닿지 않았습니다`,
        expected: '클릭이 대상 요소에 도달',
        actual: { selector: b.selector, covering: b.covering, coveragePct: b.coveragePct },
        hint: '트래킹 코드 누락이 아닙니다. 가리는 요소의 position/z-index/높이를 먼저 확인하세요. 실제 사용자도 같은 화면에서 클릭할 수 없습니다.',
        evidence: { selector: b.selector, covering: b.covering, screenshotPath: b.screenshotPath, screenshotDataUrl: b.screenshotDataUrl },
      }));
    }
    const blockedExplainsMissing = run.blocked.length > 0;

    for (const exp of run.spec.expect_events) {
      const evSpec = spec.events[exp.name] ?? {};
      const hits = window.filter((e) => e.name === exp.name && e.ts <= run.endedAt + exp.within_ms);
      if (hits.length === 0) {
        if (blockedExplainsMissing) continue; // 원인은 E010으로 이미 보고됨
        if (run.infraError) continue;          // 인프라 실패는 MISSING으로 오보하지 않음
        const de = decodeErrors.filter((d) => d.scenarioId === run.id);
        // 세션 만료 구분: storage_state/login 맥락에서 로그인 화면으로 떨어진 정황이
        // 있을 때만 붙인다. 코드·exit는 E100 그대로이고 원인 후보만 구분해 보여준다.
        const manualLoginAttempt =
          run.spec.steps.some((s) => s.action === 'fill' && /password|passwd|pwd/i.test(s.selector ?? '')) &&
          run.spec.steps.some((s) => s.action === 'click' && /login|sign[-_ ]?in|submit/i.test(s.selector ?? ''));
        const authContext = Boolean(spec.storage_state) || manualLoginAttempt || run.spec.steps.some((s) => s.action === 'login');
        const sessionSuspect = authContext ? run.sessionExpirySuspect : undefined;
        const hints: string[] = [];
        if (sessionSuspect) {
          hints.push('트래킹 코드보다 먼저 storage_state 재발급 또는 로그인 성공 여부를 확인하세요. 만료된 세션으로 로그인 화면에 떨어지면 회원 전용 이벤트가 발사되지 않습니다.');
        }
        if (de.length) {
          hints.push(`단, 해석하지 못한 패킷 ${de.length}건이 있어 이 판정은 신뢰할 수 없습니다(needs_review). 어댑터 형식부터 확인하세요.`);
        }
        if (hints.length === 0) {
          hints.push('클릭은 도달했고 요청이 없습니다 → SDK 초기화 또는 이벤트 호출부를 확인하세요.');
        }
        findings.push(mk('E100', {
          scenarioId: run.id, event: exp.name, severity: evSpec.severity ?? 'error',
          message: `이벤트 '${exp.name}'이(가) 발사되지 않았습니다 (시나리오 종료 후 ${exp.within_ms}ms 내 관측 0건)${sessionSuspect ? ` — 세션 만료 의심 (로그인 화면으로 떨어짐: ${sessionSuspect.signals.join(', ')})` : ''}`,
          expected: `${exp.name} 1회 이상`,
          actual: sessionSuspect
            ? { observed: 0, sessionExpirySuspected: true, signals: sessionSuspect.signals, url: sessionSuspect.url }
            : '관측 0건',
          hint: hints.join(' '),
          ...(sessionSuspect ? { evidence: { url: maskUrl(sessionSuspect.url) } } : {}),
        }));
        continue;
      }
      for (const hit of hits) findings.push(...checkSchema(spec, run.id, exp.name, evSpec, hit));
      findings.push(...checkFires(run.id, exp.name, evSpec, hits));
    }

    for (const name of run.spec.forbid_events) {
      const hits = window.filter((e) => e.name === name);
      if (hits.length) findings.push(mk('W402', {
        scenarioId: run.id, event: name,
        message: `금지된 이벤트 '${name}'이(가) ${hits.length}회 발사됐습니다 (옛 이름이 함께 나가는 형태)`,
        hint: '리네임 후 옛 호출을 지우지 않았는지 확인하세요.',
        evidence: evidenceOf(hits[0]!),
      }));
    }
  }

  // 미등록 / deprecated (전 시나리오 합산, 이름당 1건)
  if (spec.policy.undocumented !== 'off') {
    const counts = new Map<string, NormalizedEvent[]>();
    for (const e of events) {
      const key = `${e.provider}\0${e.name}`;
      const a = counts.get(key) ?? []; a.push(e); counts.set(key, a);
    }
    for (const hits of counts.values()) {
      const name = hits[0]!.name;
      const evSpec = spec.events[name];
      if (!evSpec) {
        if (spec.policy.allow_sdk_auto_events && hits.every(isSdkAutoEvent)) continue;
        findings.push(mk('W400', {
          scenarioId: hits[0]!.scenarioId, event: name,
          severity: spec.policy.undocumented === 'error' ? 'error' : 'warning',
          message: `택소노미에 없는 이벤트 '${name}'이(가) ${hits.length}회 발사됐습니다`,
          hint: '의도한 이벤트면 택소노미에 등록하고, 옛 이름이면 호출을 삭제하세요.',
          evidence: evidenceOf(hits[0]!),
        }));
      } else if (evSpec.deprecated) {
        findings.push(mk('W401', {
          scenarioId: hits[0]!.scenarioId, event: name,
          message: `삭제 예정(deprecated) 이벤트 '${name}'이(가) 아직 ${hits.length}회 발사됩니다`,
          evidence: evidenceOf(hits[0]!),
        }));
      }
    }
  }

  // measurement id
  if (spec.measurement_ids?.length) {
    for (const e of events) {
      const tid = (e.meta.tid ?? e.meta.pixel_id) as string | undefined;
      if (tid && !spec.measurement_ids.includes(tid)) {
        findings.push(mk('E500', {
          scenarioId: e.scenarioId, event: e.name,
          message: `측정 ID 불일치: '${tid}'로 나갔습니다 (허용: ${spec.measurement_ids.join(', ')})`,
          hint: '스테이징 측정 ID가 운영으로 새는 형태인지 확인하세요.',
          evidence: evidenceOf(e),
        }));
        break;
      }
    }
  }

  for (const de of decodeErrors) {
    findings.push(mk('I900', {
      scenarioId: de.scenarioId,
      message: `패킷을 해석하지 못했습니다: ${de.reason}`,
      evidence: { requestId: de.requestId, url: maskUrl(de.url) },
    }));
  }

  const coverage = computeCoverage(spec, events);
  if (spec.policy.coverage.min > 0 && coverage.ratio < spec.policy.coverage.min) {
    findings.push(mk('W403', {
      message: `커버리지 ${(coverage.ratio * 100).toFixed(1)}% < 하한 ${(spec.policy.coverage.min * 100).toFixed(0)}% (미도달: ${coverage.missing.join(', ')})`,
      hint: '시나리오를 추가하거나, 필요 없는 이벤트를 택소노미에서 지우세요.',
    }));
  }

  return { findings: dedupe(findings), coverage, needsReview: decodeErrors.length > 0 };
}

function evidenceOf(e: NormalizedEvent) {
  return { requestId: e.requestId, url: maskUrl(e.rawUrl), bodyPreview: maskPreview(e.rawPreview) };
}

function checkFires(scenarioId: string, name: string, evSpec: EventSpec, hits: NormalizedEvent[]): Finding[] {
  const out: Finding[] = [];
  const max = evSpec.max_fires ?? 1;
  const min = evSpec.min_fires ?? 1;
  if (hits.length > max) {
    out.push(mk('E300', {
      scenarioId, event: name, severity: evSpec.severity ?? 'error',
      message: `'${name}'이(가) ${hits.length}회 발사됐습니다 (허용 ${max}회) — 클릭 1회에 중복 발사 형태`,
      actual: hits.map((h) => new Date(h.ts).toISOString()),
      hint: 'useEffect 의존성, StrictMode(dev 빌드), GTM 트리거 중복, 이벤트 버블링 이중 바인딩을 확인하세요. Amplitude는 insert_id로 서버 중복 제거를 할 수 있으나 다른 목적지는 아닙니다.',
      evidence: evidenceOf(hits[0]!),
    }));
  }
  if (hits.length < min) {
    out.push(mk('E301', {
      scenarioId, event: name, severity: evSpec.severity ?? 'error',
      message: `'${name}' 발사 ${hits.length}회 < 기대 최소 ${min}회`,
    }));
  }
  return out;
}

export function checkSchema(spec: Spec, scenarioId: string, name: string, evSpec: EventSpec, hit: NormalizedEvent): Finding[] {
  const out: Finding[] = [];
  const sev = evSpec.severity ?? 'error';
  const check = (prop: string, rule: Rule, required: boolean) => {
    const present = prop in hit.properties && hit.properties[prop] !== undefined && hit.properties[prop] !== null;
    if (!present) {
      if (required) {
        const gtagItemsDropped = prop === 'items'
          && hit.provider === 'ga4'
          && !GA4_ECOMMERCE_EVENTS.has(name);
        out.push(mk('E200', {
          scenarioId, event: name, severity: sev,
          message: `필수 파라미터 '${prop}'이(가) 패킷에 없습니다${gtagItemsDropped ? ` — ${GTAG_ITEMS_DROPPED_HINT}` : ''}`,
          expected: describeRule(rule), actual: { present: false },
          hint: gtagItemsDropped
            ? `${GTAG_ITEMS_DROPPED_HINT}. 호출부에 items를 넘겼다면 이벤트명을 GA4 이커머스 권장 이벤트로 바꾸거나, 택소노미에서 items 필수 조건을 조정하세요.`
            : '같은 payload의 다른 값이 정상이면 객체 스프레드에서 빠졌을 가능성이 큽니다. 비동기 값이 아직 undefined인 시점에 발사됐는지도 확인하세요.',
          evidence: evidenceOf(hit),
        }));
      }
      return;
    }
    const v = hit.properties[prop];
    const isStringParam = hit.stringParams?.includes(prop) ?? false;

    if (rule.type) {
      const actualType = Array.isArray(v) ? 'array' : typeof v;
      if (actualType !== rule.type) {
        // 숫자 문자열: GA4 ep.(문자열 선언)는 무조건 E201, JSON 문자열은 lenient면 I910
        if (rule.type === 'number' && typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v.replace(/,/g, ''))) && !isStringParam && spec.policy.numeric_lenient) {
          out.push(mk('I910', {
            scenarioId, event: name,
            message: `'${prop}'이(가) 숫자 문자열("${v}")로 전송됐습니다 — 통과 처리했으나 SDK 타입 확인 권장`,
            evidence: evidenceOf(hit),
          }));
        } else {
          out.push(mk('E201', {
            scenarioId, event: name, severity: sev,
            message: `'${prop}' 타입 불일치: 기대 ${rule.type} ≠ 실제 ${actualType}(${JSON.stringify(v)})${isStringParam ? ` — ep.${prop}(문자열 파라미터)로 나갔습니다` : ''}`,
            expected: describeRule(rule), actual: v,
            hint: rule.type === 'number'
              ? '숫자를 문자열로 넘겼습니다. SDK 호출부에서 Number() 변환 또는 금액 포맷터(formatKrw 등) 제거를 확인하세요.'
              : 'SDK 호출부의 값 타입을 확인하세요.',
            evidence: evidenceOf(hit),
          }));
          return;
        }
      }
    }
    if (rule.non_empty && (v === '' || (Array.isArray(v) && v.length === 0))) {
      out.push(mk('E202', { scenarioId, event: name, severity: sev, message: `'${prop}'이(가) 빈 값입니다`, expected: describeRule(rule), actual: v, evidence: evidenceOf(hit) }));
    }
    if (rule.enum && !rule.enum.includes(v as any)) {
      out.push(mk('E203', { scenarioId, event: name, severity: sev, message: `'${prop}'=${JSON.stringify(v)}는 허용값 [${rule.enum.join(', ')}]에 없습니다`, expected: describeRule(rule), actual: v, hint: '대소문자·표기 흔들림인지 확인하세요.', evidence: evidenceOf(hit) }));
    }
    if (rule.regex && typeof v === 'string' && !new RegExp(`^(?:${rule.regex})$`).test(v)) {
      out.push(mk('E204', { scenarioId, event: name, severity: sev, message: `'${prop}'=${JSON.stringify(v)}가 형식 ${rule.regex}와 다릅니다`, expected: describeRule(rule), actual: v, evidence: evidenceOf(hit) }));
    }
    if (typeof v === 'number') {
      if (rule.min !== undefined && v < rule.min) out.push(mk('E205', { scenarioId, event: name, severity: sev, message: `'${prop}'=${v} < min ${rule.min}`, expected: describeRule(rule), actual: v, evidence: evidenceOf(hit) }));
      if (rule.max !== undefined && v > rule.max) out.push(mk('E205', { scenarioId, event: name, severity: sev, message: `'${prop}'=${v} > max ${rule.max}`, expected: describeRule(rule), actual: v, evidence: evidenceOf(hit) }));
    }
    if (Array.isArray(v)) {
      if (rule.min_items !== undefined && v.length < rule.min_items) out.push(mk('E205', { scenarioId, event: name, severity: sev, message: `'${prop}' 항목 ${v.length}개 < min_items ${rule.min_items}`, expected: describeRule(rule), actual: v.length, evidence: evidenceOf(hit) }));
      if (rule.max_items !== undefined && v.length > rule.max_items) out.push(mk('E205', { scenarioId, event: name, severity: sev, message: `'${prop}' 항목 ${v.length}개 > max_items ${rule.max_items}`, expected: describeRule(rule), actual: v.length, evidence: evidenceOf(hit) }));
    }
  };
  for (const [prop, rule] of Object.entries(evSpec.required ?? {})) check(prop, rule, true);
  for (const [prop, rule] of Object.entries(evSpec.optional ?? {})) check(prop, rule, false);
  return out;
}

function describeRule(r: Rule): string {
  const parts: string[] = [];
  if (r.type) parts.push(r.type);
  if (r.non_empty) parts.push('non_empty');
  if (r.enum) parts.push(`enum[${r.enum.join(', ')}]`);
  if (r.regex) parts.push(`regex ${r.regex}`);
  if (r.min !== undefined) parts.push(`min ${r.min}`);
  if (r.max !== undefined) parts.push(`max ${r.max}`);
  if (r.min_items !== undefined) parts.push(`min_items ${r.min_items}`);
  if (r.max_items !== undefined) parts.push(`max_items ${r.max_items}`);
  return parts.join(', ') || '(규칙 없음)';
}

export function computeCoverage(spec: Spec, events: NormalizedEvent[]): Coverage {
  const names = Object.keys(spec.events).filter((n) => !spec.events[n]?.deprecated);
  const seen = new Set(events.map((e) => e.name));
  const coveredNames = names.filter((n) => seen.has(n));
  const missing = names.filter((n) => !seen.has(n));
  return { covered: coveredNames.length, total: names.length, ratio: names.length ? coveredNames.length / names.length : 1, missing, coveredNames };
}

function dedupe(findings: Finding[]): Finding[] {
  const seen = new Set<string>();
  return findings.filter((f) => {
    const k = `${f.code}|${f.scenarioId}|${f.event}|${f.message}`;
    if (seen.has(k)) return false;
    seen.add(k); return true;
  });
}

/** exit code: 0 통과 / 1 데이터 결함 / 2 설정 / 3 인프라(E010 포함, 데이터 결함 아님) */
export function exitCodeFor(spec: Spec, findings: Finding[], runs: ScenarioRun[]): number {
  const data = findings.filter((f) => f.category === 'DATA');
  const fail = spec.policy.fail_on === 'error'
    ? data.some((f) => f.severity === 'error')
    : spec.policy.fail_on === 'warning'
      ? data.some((f) => f.severity === 'error' || f.severity === 'warning')
      : false;
  if (fail) return 1;
  if (findings.some((f) => f.code === 'E010') || runs.some((r) => r.infraError)) return 3;
  return 0;
}
