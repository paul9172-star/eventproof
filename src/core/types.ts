export type ProviderId = 'ga4' | 'amplitude' | 'mixpanel' | 'meta' | 'custom';
export type Severity = 'error' | 'warning' | 'info';

export type FindingCode =
  | 'E010' // CLICK_BLOCKED — 다른 요소에 가려 클릭 불가 (실행/UI 차단, 데이터 결함 아님)
  | 'E100' | 'E200' | 'E201' | 'E202' | 'E203' | 'E204' | 'E205'
  | 'E300' | 'E301' | 'E500'
  | 'W400' | 'W401' | 'W402' | 'W403'
  | 'I900' | 'I910';

export interface CapturedRequest {
  id: string;
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Buffer | null;
  ts: number;
  source: 'route' | 'hook' | 'stub';
  /** M2 후킹 복사본의 고유 ID. 언로드 비콘은 즉시 전송본과 stash 회수본이 둘 다 올 수 있어 이걸로 중복 제거한다 */
  hookId?: string;
  scenarioId: string;
  stepIndex: number;
}

export interface DecodedEvent {
  name: string;
  properties: Record<string, unknown>;
  meta: Record<string, unknown>;
  fidelity: 'wire' | 'transport';
  /** GA4 ep.* 로 나간(문자열 선언) 파라미터 이름. epn.*(숫자 선언)과 구분한다(명세 §4.7.3). */
  stringParams?: string[];
}

export interface Adapter {
  readonly id: ProviderId;
  matches(req: CapturedRequest): boolean;
  decode(req: CapturedRequest): DecodedEvent[];
  decodeError?(req: CapturedRequest): string | null;
}

export interface NormalizedEvent extends DecodedEvent {
  provider: ProviderId;
  requestId: string;
  eventIndex: number;
  ts: number;
  scenarioId: string;
  stepIndex: number;
  rawUrl: string;
  rawPreview: string;
}

export interface Rule {
  type?: 'string' | 'number' | 'boolean' | 'array' | 'object';
  non_empty?: boolean;
  enum?: (string | number)[];
  regex?: string;
  min?: number;
  max?: number;
  min_items?: number;
  max_items?: number;
}

export interface EventSpec {
  severity?: Severity;
  max_fires?: number;
  min_fires?: number;
  deprecated?: boolean;
  required?: Record<string, Rule>;
  optional?: Record<string, Rule>;
}

export interface Step {
  action: 'click' | 'fill' | 'press' | 'select' | 'hover' | 'wait_for' | 'wait_ms' | 'goto' | 'assert_text' | 'login' | 'consent';
  selector?: string;
  value?: string;
  key?: string;
  text?: string;
  path?: string;
  ms?: number;
  timeout_ms?: number;
  optional?: boolean;
  // login 전용. username/password는 env:NAME 참조만 허용한다 (평문은 설정 오류).
  url?: string;
  username?: string;
  password?: string;
  username_selector?: string;
  password_selector?: string;
  submit_selector?: string;
  success_selector?: string;
  // consent 전용. selector/text가 없으면 흔한 CMP 셀렉터·동의 문구 휴리스틱으로 찾는다.
  // 배너가 없으면 기본적으로 실패가 아니라 통과한다(optional: false면 실패).
}

export interface ExpectEvent { name: string; within_ms: number }

export interface Scenario {
  id: string;
  path: string;
  steps: Step[];
  expect_events: ExpectEvent[];
  forbid_events: string[];
  /** 스마트 웨이트 상한(ms). 미지정 시 capture.flush_timeout_ms. 0이면 대기 없음 */
  smart_wait_ms?: number;
  skip?: boolean;
  tags?: string[];
}

export type ScreenshotMode = 'blur-text' | 'inputs' | 'off';

export interface ReportConfig {
  /** E010 스크린샷 개인정보 처리. 기본 blur-text(모든 글자 흐리기), inputs(입력 칸만), off(촬영 안 함) */
  screenshot: ScreenshotMode;
  /** 추가로 덮을 요소 선택자 목록 (Playwright screenshot mask) */
  screenshot_mask: string[];
}

export interface CustomConfig {
  match: string;
  method?: string;
  format?: 'json' | 'ndjson' | 'form' | 'query';
  decode?: 'none' | 'base64' | 'base64gzip' | 'gzip';
  event_name: string;
  properties?: string;
  property_map?: Record<string, string>;
  const?: Record<string, unknown>;
}

export interface Spec {
  version: 1;
  base_url: string;
  provider: ProviderId;
  viewport: { width: number; height: number };
  locale: string;
  timezone: string;
  measurement_ids?: string[];
  endpoint_override?: string | null;
  /** Playwright storage_state 파일 경로 (loadSpec에서 설정 파일 기준 절대경로로 해석). 자격증명이므로 내용을 로그·리포트에 남기지 않는다 */
  storage_state?: string;
  capture: {
    mode: 'intercept' | 'hook' | 'stub'; flush_timeout_ms: number; settle_ms?: number;
    /** 시나리오 종료 시 빈 페이지로 이동해 pagehide 비콘을 발생·회수한다 (기본 true). false면 끈다 */
    unload_flush: boolean;
    ignore: string[]; dedupe_identical: boolean; max_events: number;
  };
  policy: {
    fail_on: 'error' | 'warning' | 'never'; undocumented: 'off' | 'warn' | 'error';
    /** SDK 자동 이벤트를 W400 미등록 경고에서 제외한다 (기본 true) */
    allow_sdk_auto_events: boolean;
    coverage: { min: number }; numeric_lenient: boolean; retry_infra: number;
  };
  property_aliases: Record<string, string[]>;
  report: ReportConfig;
  custom?: CustomConfig;
  scenarios: Scenario[];
  events: Record<string, EventSpec>;
}

export interface BlockedStep {
  stepIndex: number;
  selector: string;
  covering: string;        // 가린 요소 설명 (예: div.cookie-banner)
  coveragePct: number;     // 대상 요소 중 가려진 비율(추정)
  screenshotPath?: string;
  screenshotDataUrl?: string;
}

export interface StepResult {
  index: number;
  action: string;
  selector?: string;
  status: 'ok' | 'blocked' | 'infra_error' | 'skipped';
  detail?: string;
  startedAt: number;
  endedAt: number;
}

/** 기대 이벤트 누락 시점에 로그인 화면으로 떨어진 정황. 본문 원문 없이 신호 이름만 남긴다. */
export interface SessionExpirySuspect {
  /** 마스킹된 현재 URL */
  url: string;
  signals: string[];
}

export interface ScenarioRun {
  id: string;
  spec: Scenario;
  startedAt: number;
  endedAt: number;
  steps: StepResult[];
  blocked: BlockedStep[];
  infraError?: string;
  screenshotPath?: string;
  /** storage_state/login 맥락에서 기대 이벤트가 누락되고 로그인 화면 신호가 겹친 경우 */
  sessionExpirySuspect?: SessionExpirySuspect;
  /** 종료 플러시(빈 페이지 이동으로 pagehide 비콘 회수)를 실제로 수행했는지 */
  unloadFlushed?: boolean;
}

export interface Finding {
  id: string;
  code: FindingCode;
  severity: Severity;
  category: 'DATA' | 'INFRA' | 'CONFIG';
  scenarioId: string | null;
  event: string | null;
  message: string;
  expected?: unknown;
  actual?: unknown;
  hint?: string;
  evidence?: {
    requestId?: string;
    url?: string;
    bodyPreview?: string;
    screenshotPath?: string;
    screenshotDataUrl?: string;
    covering?: string;
    selector?: string;
  };
}

export interface Coverage { covered: number; total: number; ratio: number; missing: string[]; coveredNames: string[] }

export interface DecodeError { requestId: string; url: string; reason: string; scenarioId: string }

export class ConfigError extends Error {}
export class InfraError extends Error {}
