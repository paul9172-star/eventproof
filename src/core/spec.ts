import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { ConfigError, ReportConfig, Scenario, ScreenshotMode, Spec, Step } from './types';

const PROVIDERS = ['ga4', 'amplitude', 'mixpanel', 'meta', 'custom'];
const ACTIONS = ['click', 'fill', 'press', 'select', 'hover', 'wait_for', 'wait_ms', 'goto', 'assert_text', 'login', 'consent'];
const ENV_REF = /^env:([A-Za-z_][A-Za-z0-9_]*)$/;
const CONSENT_KEYS = ['action', 'selector', 'text', 'timeout_ms', 'optional'];
const SCREENSHOT_MODES: ScreenshotMode[] = ['blur-text', 'inputs', 'off'];
const REPORT_KEYS = ['screenshot', 'screenshot_mask'];
const LOGIN_KEYS = ['action', 'url', 'path', 'username', 'password', 'username_selector', 'password_selector', 'submit_selector', 'success_selector', 'timeout_ms', 'optional'];

/** login 자격증명 env 참조 검증. 평문 값은 오류 메시지에도 포함하지 않는다. */
export function envRefName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return value.match(ENV_REF)?.[1] ?? null;
}

function validateLoginStep(st: any, where: string): void {
  for (const k of Object.keys(st)) {
    if (!LOGIN_KEYS.includes(k)) throw new ConfigError(`${where}: login 스텝에 알 수 없는 키 '${k}'가 있습니다 (자격증명은 username/password에 env:NAME 참조로만 적으세요)`);
  }
  for (const field of ['username', 'password'] as const) {
    if (!envRefName(st[field])) {
      throw new ConfigError(`${where}.${field}는 env:NAME 형태의 환경변수 참조여야 합니다 (YAML 평문 자격증명은 허용하지 않습니다. 예: ${field}: env:EVENTPROOF_${field.toUpperCase()})`);
    }
  }
  for (const field of ['username_selector', 'password_selector', 'submit_selector'] as const) {
    if (typeof st[field] !== 'string' || !st[field].trim()) throw new ConfigError(`${where}.${field}가 필요합니다`);
  }
  for (const field of ['url', 'path', 'success_selector'] as const) {
    if (st[field] !== undefined && (typeof st[field] !== 'string' || !st[field].trim())) {
      throw new ConfigError(`${where}.${field}는 비어 있지 않은 문자열이어야 합니다`);
    }
  }
  if (st.url && st.path) throw new ConfigError(`${where}: login url과 path는 하나만 적으세요`);
}

function validateConsentStep(st: any, where: string): void {
  for (const k of Object.keys(st)) {
    if (!CONSENT_KEYS.includes(k)) throw new ConfigError(`${where}: consent 스텝에 알 수 없는 키 '${k}'가 있습니다 (selector/text/timeout_ms/optional만 사용하세요)`);
  }
  for (const field of ['selector', 'text'] as const) {
    if (st[field] !== undefined && (typeof st[field] !== 'string' || !st[field].trim())) {
      throw new ConfigError(`${where}.${field}는 비어 있지 않은 문자열이어야 합니다`);
    }
  }
  if (st.timeout_ms !== undefined && (typeof st.timeout_ms !== 'number' || !Number.isFinite(st.timeout_ms) || st.timeout_ms < 0)) {
    throw new ConfigError(`${where}.timeout_ms는 0 이상의 숫자여야 합니다 (실제: ${st.timeout_ms})`);
  }
  if (st.optional !== undefined && typeof st.optional !== 'boolean') {
    throw new ConfigError(`${where}.optional은 true|false여야 합니다 (실제: ${st.optional})`);
  }
}

function parseReport(raw: any): ReportConfig {
  if (raw === undefined) return { screenshot: 'blur-text', screenshot_mask: [] };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigError('report는 객체여야 합니다 (예: report: { screenshot: blur-text })');
  for (const k of Object.keys(raw)) {
    if (!REPORT_KEYS.includes(k)) throw new ConfigError(`report에 알 수 없는 키 '${k}'가 있습니다 (${REPORT_KEYS.join('/')}만 사용하세요)`);
  }
  const screenshot = raw.screenshot ?? 'blur-text';
  if (!SCREENSHOT_MODES.includes(screenshot)) {
    throw new ConfigError(`report.screenshot는 ${SCREENSHOT_MODES.join('|')} 중 하나여야 합니다 (실제: ${screenshot})`);
  }
  const mask = raw.screenshot_mask ?? [];
  if (!Array.isArray(mask) || mask.some((m: any) => typeof m !== 'string' || !m.trim())) {
    throw new ConfigError('report.screenshot_mask는 비어 있지 않은 선택자 문자열 배열이어야 합니다');
  }
  return { screenshot, screenshot_mask: mask };
}

export function parseSpec(text: string): Spec {
  let raw: any;
  try { raw = parseYaml(text); } catch (e: any) { throw new ConfigError(`YAML 파싱 실패: ${e.message}`); }
  if (!raw || typeof raw !== 'object') throw new ConfigError('설정 파일이 비어 있습니다');
  if (raw.version !== 1) throw new ConfigError(`version은 1이어야 합니다 (실제: ${raw.version})`);
  if (!raw.base_url) throw new ConfigError('base_url이 필요합니다');
  if (!PROVIDERS.includes(raw.provider)) throw new ConfigError(`provider는 ${PROVIDERS.join('|')} 중 하나여야 합니다 (실제: ${raw.provider})`);
  if (!raw.events || typeof raw.events !== 'object') throw new ConfigError('events(택소노미)가 필요합니다');
  if (!Array.isArray(raw.scenarios) || raw.scenarios.length === 0) throw new ConfigError('scenarios가 1개 이상 필요합니다');
  if (raw.provider === 'custom' && !raw.custom?.match) throw new ConfigError('provider: custom에는 custom.match가 필요합니다');
  const captureMode = raw.capture?.mode ?? 'intercept';
  if (!['intercept', 'hook', 'stub'].includes(captureMode)) throw new ConfigError(`capture.mode는 intercept|hook|stub 중 하나여야 합니다 (실제: ${captureMode})`);
  if (raw.storage_state !== undefined && (typeof raw.storage_state !== 'string' || !raw.storage_state.trim())) {
    throw new ConfigError('storage_state는 Playwright storage_state JSON 파일 경로(문자열)여야 합니다');
  }
  if (raw.endpoint_override && raw.endpoint_override !== 'auto') {
    let u: URL;
    try { u = new URL(raw.endpoint_override); } catch { throw new ConfigError(`endpoint_override가 URL이 아닙니다: ${raw.endpoint_override}`); }
    if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost', '::1'].includes(u.hostname)) {
      throw new ConfigError(`endpoint_override는 http://127.0.0.1:<port> 형태의 로컬 주소여야 합니다 (실제: ${raw.endpoint_override})`);
    }
  }

  const report = parseReport(raw.report);
  const scenarios: Scenario[] = raw.scenarios.map((s: any, i: number) => {
    if (!s.id) throw new ConfigError(`scenarios[${i}].id가 필요합니다`);
    const steps: Step[] = (s.steps ?? []).map((st: any, j: number) => {
      if (!ACTIONS.includes(st.action)) throw new ConfigError(`scenarios[${i}].steps[${j}].action '${st.action}'은 지원하지 않습니다 (${ACTIONS.join('|')})`);
      if (st.action === 'login') validateLoginStep(st, `scenarios[${i}].steps[${j}]`);
      if (st.action === 'consent') validateConsentStep(st, `scenarios[${i}].steps[${j}]`);
      return st as Step;
    });
    const expect = (s.expect_events ?? []).map((e: any) =>
      typeof e === 'string' ? { name: e, within_ms: 2000 } : { name: e.name, within_ms: e.within_ms ?? 2000 });
    for (const e of expect) {
      if (!(e.name in raw.events)) throw new ConfigError(`시나리오 '${s.id}'의 expect_events '${e.name}'이 택소노미(events)에 없습니다. 오타를 확인하세요`);
    }
    if (s.smart_wait_ms !== undefined && (typeof s.smart_wait_ms !== 'number' || !Number.isFinite(s.smart_wait_ms) || s.smart_wait_ms < 0)) {
      throw new ConfigError(`시나리오 '${s.id}'의 smart_wait_ms는 0 이상의 숫자여야 합니다 (실제: ${s.smart_wait_ms})`);
    }
    return {
      id: s.id, path: s.path ?? '/', steps, expect_events: expect,
      forbid_events: s.forbid_events ?? [], skip: s.skip ?? false, tags: s.tags ?? [],
      smart_wait_ms: s.smart_wait_ms,
    };
  });
  const ids = scenarios.map((s) => s.id);
  if (new Set(ids).size !== ids.length) throw new ConfigError('시나리오 id가 중복됐습니다');

  const flushTimeout = raw.capture?.flush_timeout_ms ?? 8000;
  if (typeof flushTimeout !== 'number' || !Number.isFinite(flushTimeout) || flushTimeout < 0) {
    throw new ConfigError(`capture.flush_timeout_ms는 0 이상의 숫자여야 합니다 (실제: ${flushTimeout})`);
  }
  const settleMs = raw.capture?.settle_ms;
  if (settleMs !== undefined && (typeof settleMs !== 'number' || !Number.isFinite(settleMs) || settleMs < 0)) {
    throw new ConfigError(`capture.settle_ms는 0 이상의 숫자여야 합니다 (실제: ${settleMs})`);
  }
  const unloadFlush = raw.capture?.unload_flush ?? true;
  if (typeof unloadFlush !== 'boolean') {
    throw new ConfigError(`capture.unload_flush는 true|false여야 합니다 (실제: ${unloadFlush})`);
  }
  const allowSdkAutoEvents = raw.policy?.allow_sdk_auto_events ?? true;
  if (typeof allowSdkAutoEvents !== 'boolean') {
    throw new ConfigError(`policy.allow_sdk_auto_events는 true|false여야 합니다 (실제: ${allowSdkAutoEvents})`);
  }
  const vp = raw.viewport ?? {};
  return {
    version: 1,
    base_url: String(raw.base_url).replace(/\/$/, ''),
    provider: raw.provider,
    viewport: { width: vp.width ?? 1280, height: vp.height ?? 800 },
    locale: raw.locale ?? 'ko-KR',
    timezone: raw.timezone ?? 'Asia/Seoul',
    measurement_ids: raw.measurement_ids,
    endpoint_override: raw.endpoint_override ?? null,
    storage_state: raw.storage_state ?? undefined,
    capture: {
      mode: raw.capture?.mode ?? 'intercept',
      flush_timeout_ms: flushTimeout,
      settle_ms: settleMs,
      unload_flush: unloadFlush,
      ignore: raw.capture?.ignore ?? ['**/googletagmanager.com/**'],
      dedupe_identical: raw.capture?.dedupe_identical ?? false,
      max_events: raw.capture?.max_events ?? 500,
    },
    policy: {
      fail_on: raw.policy?.fail_on ?? 'error',
      undocumented: raw.policy?.undocumented ?? 'warn',
      allow_sdk_auto_events: allowSdkAutoEvents,
      coverage: { min: raw.policy?.coverage?.min ?? 0 },
      numeric_lenient: raw.policy?.numeric_lenient ?? true,
      retry_infra: raw.policy?.retry_infra ?? 1,
    },
    property_aliases: raw.property_aliases ?? {},
    report,
    custom: raw.custom,
    scenarios,
    events: raw.events,
  };
}

/**
 * storage_state 파일 검증. 파일은 세션 쿠키 등 자격증명을 담으므로
 * 오류 메시지·로그에 파일 내용을 절대 포함하지 않는다 (경로와 사유만).
 */
export function validateStorageState(file: string): void {
  if (!fs.existsSync(file)) {
    throw new ConfigError(`storage_state 파일을 찾을 수 없습니다: ${file} (Playwright context.storageState()로 저장한 JSON 경로를 확인하세요)`);
  }
  let parsed: any;
  try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw new ConfigError(`storage_state 파일이 올바른 JSON이 아닙니다: ${file}`); }
  const badCookies = parsed?.cookies !== undefined && !Array.isArray(parsed.cookies);
  const badOrigins = parsed?.origins !== undefined && !Array.isArray(parsed.origins);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || badCookies || badOrigins
    || (parsed.cookies === undefined && parsed.origins === undefined)) {
    throw new ConfigError(`storage_state 형식이 올바르지 않습니다: ${file} (cookies/origins 배열을 가진 Playwright storage_state JSON이어야 합니다)`);
  }
}

export function loadSpec(file: string): Spec {
  if (!fs.existsSync(file)) throw new ConfigError(`설정 파일을 찾을 수 없습니다: ${file}`);
  const spec = parseSpec(fs.readFileSync(file, 'utf8'));
  if (spec.storage_state) {
    // 상대경로는 CWD가 아니라 설정 파일이 있는 디렉터리 기준으로 해석한다
    spec.storage_state = path.resolve(path.dirname(path.resolve(file)), spec.storage_state);
    validateStorageState(spec.storage_state);
  }
  return spec;
}
