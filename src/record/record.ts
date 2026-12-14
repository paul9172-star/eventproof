import { chromium, Browser } from 'playwright-core';
import { stringify as stringifyYaml } from 'yaml';
import {
  Adapter, CapturedRequest, ConfigError, DecodeError, EventSpec, InfraError,
  NormalizedEvent, ProviderId, Rule, Step,
} from '../core/types';
import { validateStorageState } from '../core/spec';
import { maskPreview, maskUrl } from '../core/mask';
import { findChromium } from '../runner/runner';
import { ga4Adapter } from '../adapters/ga4';
import { amplitudeAdapter, metaAdapter, mixpanelAdapter } from '../adapters/others';

export type RecordProvider = Exclude<ProviderId, 'custom'>;

export interface RecordedClick {
  selector: string;
  ts: number;
}

export interface RecordOptions {
  url: string;
  /** 탐색 후 관찰 시간(ms). 기본 5000. 수동 종료 콜백이 있으면 CLI가 그쪽을 우선할 수 있다. */
  waitMs?: number;
  /** 비대화형 탐색용 클릭 셀렉터(순서대로 실행) */
  clicks?: string[];
  /** auto면 GA4/Amplitude/Mixpanel/Meta 중 가장 많이 관찰된 provider를 고른다. custom은 기존 설정이 필요해 record 대상이 아니다. */
  provider?: RecordProvider | 'auto';
  headed?: boolean;
  storageState?: string;
  viewport?: { width: number; height: number };
  locale?: string;
  timezone?: string;
  /** 이벤트가 캡처될 때마다 호출된다(CLI 실시간 덤프용). properties는 원본이므로 출력 시 마스킹해야 한다. */
  onEvent?: (event: NormalizedEvent) => void;
  /** headed 수동 탐색 종료 신호. 지정하면 waitMs 대신 이 Promise를 기다린다. */
  waitForFinish?: () => Promise<void>;
}

export interface RecordResult {
  url: string;
  baseUrl: string;
  path: string;
  provider: RecordProvider;
  /** 선택된 provider의 이벤트(택소노미 초안 근거) */
  events: NormalizedEvent[];
  /** 캡처된 모든 provider 이벤트 */
  allEvents: NormalizedEvent[];
  /** 다른 provider라 초안에서 제외된 이벤트 */
  excludedEvents: NormalizedEvent[];
  decodeErrors: DecodeError[];
  clicks: RecordedClick[];
  steps: Step[];
  yaml: string;
  durationMs: number;
}

const ADAPTERS: Adapter[] = [ga4Adapter, amplitudeAdapter, mixpanelAdapter, metaAdapter];

function adapterMatching(req: CapturedRequest): Adapter | undefined {
  return ADAPTERS.find((a) => a.matches(req));
}

function responseFor(provider: ProviderId): { status: number; contentType: string; body: string } {
  if (provider === 'amplitude') return { status: 200, contentType: 'application/json', body: '{"code":200}' };
  if (provider === 'mixpanel') return { status: 200, contentType: 'text/plain', body: '1' };
  return { status: 204, contentType: 'text/plain', body: '' };
}

function typeOf(value: unknown): Rule['type'] | undefined {
  if (Array.isArray(value)) return 'array';
  if (value === null || value === undefined) return undefined;
  const t = typeof value;
  return t === 'string' || t === 'number' || t === 'boolean' || t === 'object' ? t : undefined;
}

function inferRule(values: unknown[]): Rule {
  const present = values.filter((v) => v !== undefined && v !== null);
  const types = [...new Set(present.map(typeOf).filter(Boolean))];
  const rule: Rule = {};
  if (types.length === 1) rule.type = types[0];
  if (rule.type === 'string' && present.every((v) => String(v).length > 0)) rule.non_empty = true;
  if (rule.type === 'number' && present.every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)) rule.min = 0;
  if (rule.type === 'array') rule.min_items = Math.min(...present.map((v) => (v as unknown[]).length));
  return rule;
}

function inferEvents(events: NormalizedEvent[]): Record<string, EventSpec> {
  const grouped = new Map<string, NormalizedEvent[]>();
  for (const event of events) {
    const arr = grouped.get(event.name) ?? [];
    arr.push(event);
    grouped.set(event.name, arr);
  }
  const out: Record<string, EventSpec> = {};
  for (const [name, occurrences] of grouped) {
    const keys: string[] = [];
    for (const occurrence of occurrences) {
      for (const key of Object.keys(occurrence.properties)) if (!keys.includes(key)) keys.push(key);
    }
    const required: Record<string, Rule> = {};
    const optional: Record<string, Rule> = {};
    for (const key of keys) {
      const values = occurrences.map((e) => e.properties[key]);
      const rule = inferRule(values);
      // currency는 관찰값이 적어도 enum 초안이 유용하다. 그 외 문자열은 과적합을 피해 enum을 만들지 않는다.
      if (key === 'currency') {
        const currencies = [...new Set(values.filter((v): v is string => typeof v === 'string' && /^[A-Z]{3}$/.test(v)))];
        if (currencies.length > 0 && currencies.length <= 5) rule.enum = currencies;
      }
      if (values.every((v) => v !== undefined && v !== null)) required[key] = rule;
      else optional[key] = rule;
    }
    out[name] = {
      severity: 'warning',
      min_fires: 1,
      max_fires: occurrences.length,
      ...(Object.keys(required).length ? { required } : {}),
      ...(Object.keys(optional).length ? { optional } : {}),
    };
  }
  return out;
}

export interface RecordDraftInput {
  baseUrl: string;
  path: string;
  provider: RecordProvider;
  events: NormalizedEvent[];
  steps: Step[];
}

/** 관찰 이벤트에서 실행 가능한 택소노미/시나리오 YAML 초안을 만든다. */
export function buildRecordDraft(input: RecordDraftInput): string {
  const expectEvents: string[] = [];
  for (const event of input.events) if (!expectEvents.includes(event.name)) expectEvents.push(event.name);
  const measurementIds = input.provider === 'ga4'
    ? [...new Set(input.events.map((e) => e.meta.tid).filter((v): v is string => typeof v === 'string' && /^G-[A-Z0-9-]+$/i.test(v)))]
    : input.provider === 'meta'
      ? [...new Set(input.events.map((e) => e.meta.pixel_id).filter((v): v is string => typeof v === 'string' && /^\d+$/.test(v)))]
      : [];
  const draft: Record<string, unknown> = {
    version: 1,
    base_url: input.baseUrl,
    provider: input.provider,
    ...(measurementIds.length ? { measurement_ids: measurementIds } : {}),
    policy: { fail_on: 'error', undocumented: 'warn' },
    scenarios: [{
      id: 'recorded-flow',
      path: input.path,
      steps: input.steps,
      expect_events: expectEvents,
    }],
    events: inferEvents(input.events),
  };
  const header = [
    '# EventProof record가 관찰한 실제 패킷으로 만든 초안입니다.',
    '# required/optional·타입·max_fires는 1회 탐색 기준 추론이므로, 의도한 택소노미인지 검토 후 커밋하세요.',
    '# record 중 애널리틱스 요청은 가로채 벤더로 전송하지 않았습니다.',
    '',
  ].join('\n');
  return header + stringifyYaml(draft, { lineWidth: 120 });
}

function parseRecordUrl(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new ConfigError(`record 대상 URL이 올바르지 않습니다: ${raw}`); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError(`record 대상은 http/https URL이어야 합니다: ${raw}`);
  }
  return url;
}

/**
 * 페이지를 열어 애널리틱스 패킷을 캡처하고 YAML 초안을 만든다.
 * GA4/Amplitude/Mixpanel/Meta 요청은 route 인터셉트와 전송 후킹으로 가로채
 * 실제 벤더로 보내지 않는다. headed에서는 수동 클릭 셀렉터도 기록한다.
 */
export async function recordPage(options: RecordOptions): Promise<RecordResult> {
  const startedAt = Date.now();
  const target = parseRecordUrl(options.url);
  const waitMs = options.waitMs ?? 5000;
  if (!Number.isFinite(waitMs) || waitMs < 0) throw new ConfigError(`--wait-ms는 0 이상의 숫자여야 합니다 (실제: ${options.waitMs})`);
  if (options.storageState) validateStorageState(options.storageState);

  let browser: Browser;
  try {
    browser = await chromium.launch({
      executablePath: findChromium(),
      headless: !options.headed,
      args: ['--no-sandbox'],
    });
  } catch (e: any) {
    throw new InfraError(`브라우저 기동 실패: ${e.message}. 'npx playwright install chromium' 또는 EVENTPROOF_CHROMIUM 환경변수로 경로를 지정하세요`);
  }

  const allEvents: NormalizedEvent[] = [];
  const decodeErrors: DecodeError[] = [];
  const clicks: RecordedClick[] = [];
  let reqSeq = 0;
  let currentStep = -1;
  const unmatched = new Map<string, number>();
  const seenHookIds = new Set<string>();

  const capture = (req: CapturedRequest) => {
    const adapter = adapterMatching(req);
    if (!adapter) return;
    if (req.hookId) {
      if (seenHookIds.has(req.hookId)) return;
      seenHookIds.add(req.hookId);
    }
    // route와 hook은 같은 요청을 각각 본다. 반대쪽 복사본과 짝지어 한 번만 센다.
    // hook이 원본 전송 자체를 막은 언로드 비콘은 짝이 없어 그대로 남는다.
    const key = `${adapter.id}|${req.url}|${req.body?.toString('utf8') ?? ''}`;
    const opposite = `${req.source === 'hook' ? 'route' : 'hook'}|${key}`;
    if ((unmatched.get(opposite) ?? 0) > 0) {
      unmatched.set(opposite, unmatched.get(opposite)! - 1);
      return;
    }
    const mine = `${req.source}|${key}`;
    unmatched.set(mine, (unmatched.get(mine) ?? 0) + 1);
    setTimeout(() => unmatched.set(mine, Math.max(0, (unmatched.get(mine) ?? 1) - 1)), 1500).unref?.();

    const decoded = adapter.decode(req);
    if (decoded.length === 0) {
      const reason = adapter.decodeError?.(req);
      if (reason) decodeErrors.push({ requestId: req.id, url: maskUrl(req.url), reason, scenarioId: 'recorded-flow' });
      return;
    }
    decoded.forEach((d, i) => {
      const event: NormalizedEvent = {
        ...d,
        provider: adapter.id,
        requestId: req.id,
        eventIndex: i,
        ts: req.ts,
        scenarioId: 'recorded-flow',
        stepIndex: req.stepIndex,
        rawUrl: maskUrl(req.url),
        rawPreview: maskPreview(req.body?.toString('utf8') || new URL(req.url).search.slice(1)),
      };
      allEvents.push(event);
      options.onEvent?.(event);
    });
  };

  try {
    const context = await browser.newContext({
      viewport: options.viewport ?? { width: 1280, height: 800 },
      locale: options.locale ?? 'ko-KR',
      timezoneId: options.timezone ?? 'Asia/Seoul',
      ...(options.storageState ? { storageState: options.storageState } : {}),
    }).catch(() => {
      throw new ConfigError(`storage_state를 브라우저 컨텍스트에 적용하지 못했습니다: ${options.storageState}`);
    });
    const page = await context.newPage();

    await context.route('**/*', async (route) => {
      const request = route.request();
      const probe: CapturedRequest = {
        id: `req_${++reqSeq}`,
        url: request.url(),
        method: request.method(),
        headers: request.headers(),
        body: request.postDataBuffer(),
        ts: Date.now(),
        source: 'route',
        scenarioId: 'recorded-flow',
        stepIndex: currentStep,
      };
      const adapter = adapterMatching(probe);
      if (!adapter) {
        await route.continue().catch(() => {});
        return;
      }
      capture(probe);
      const response = responseFor(adapter.id);
      await route.fulfill({ status: response.status, contentType: response.contentType, body: response.body }).catch(() => {});
    });

    await page.exposeBinding('__eventproofRecordCapture', (_src, payload: { url: string; method: string; body: string; id?: string }) => {
      capture({
        id: `req_${++reqSeq}`,
        url: new URL(payload.url, target.origin).toString(),
        method: payload.method,
        headers: {},
        body: payload.body ? Buffer.from(payload.body) : null,
        ts: Date.now(),
        source: 'hook',
        hookId: payload.id,
        scenarioId: 'recorded-flow',
        stepIndex: currentStep,
      });
    }).catch(() => {});
    await page.exposeBinding('__eventproofRecordClick', (_src, payload: { selector: string }) => {
      if (!payload.selector) return;
      currentStep = clicks.length;
      clicks.push({ selector: payload.selector, ts: Date.now() });
    }).catch(() => {});

    await page.addInitScript(() => {
      const STASH_KEY = '__eventproof_record_beacon_stash';
      let seq = 0;
      let unloading = false;
      window.addEventListener('pagehide', () => { unloading = true; });
      window.addEventListener('beforeunload', () => { unloading = true; });

      const isAnalytics = (rawUrl: string): boolean => {
        try {
          const u = new URL(rawUrl, location.href);
          const local = ['127.0.0.1', 'localhost', '::1'].includes(u.hostname);
          if (u.pathname.endsWith('/g/collect')
            && (local || ['www.google-analytics.com', 'region1.google-analytics.com', 'analytics.google.com', 'stats.g.doubleclick.net'].includes(u.hostname))) return true;
          if ((u.pathname.endsWith('/2/httpapi') || u.pathname.endsWith('/batch'))
            && (local || ['api2.amplitude.com', 'api.eu.amplitude.com'].includes(u.hostname))) return true;
          if (/\/track\/?$/.test(u.pathname)
            && (local || ['api.mixpanel.com', 'api-eu.mixpanel.com', 'api-in.mixpanel.com', 'api-js.mixpanel.com'].includes(u.hostname))) return true;
          if (/^\/tr\/?$/.test(u.pathname)
            && (local || ['www.facebook.com', 'facebook.com', 'connect.facebook.net'].includes(u.hostname))) return true;
          return false;
        } catch { return false; }
      };
      const send = (url: string, method: string, body: string, id: string) => {
        try { (window as any).__eventproofRecordCapture({ url, method, body, id }); } catch { /* */ }
      };
      const copy = (url: string, method: string, body: string) => {
        const id = `rec_${Date.now()}_${++seq}_${Math.random().toString(36).slice(2, 8)}`;
        if (unloading) {
          try {
            const arr = JSON.parse(localStorage.getItem(STASH_KEY) || '[]');
            arr.push({ url, method, body, id });
            localStorage.setItem(STASH_KEY, JSON.stringify(arr.slice(-50)));
          } catch { /* */ }
        }
        send(url, method, body, id);
      };
      try {
        const raw = localStorage.getItem(STASH_KEY);
        if (raw) {
          localStorage.removeItem(STASH_KEY);
          const items = JSON.parse(raw) as { url: string; method: string; body: string; id: string }[];
          let tries = 0;
          const flush = () => {
            if (typeof (window as any).__eventproofRecordCapture === 'function') {
              for (const item of items) send(item.url, item.method, item.body, item.id);
            } else if (++tries < 40) setTimeout(flush, 50);
          };
          flush();
        }
      } catch { /* */ }

      // runner M2 hook과 같은 본문 읽기: Blob/FormData/Request 본문을 빈 값으로
      // 기록하면 본문 파라미터가 통째로 빠진다. Blob은 생성 시점 파트를 WeakMap에
      // 기록해 동기 조회하고(언로드 중 stash 가능), 나머지는 비동기로 읽는다.
      const blobText = new WeakMap<object, string>();
      const OrigBlob = window.Blob;
      const decodeBytes = (buf: ArrayBufferView | ArrayBuffer): string =>
        new TextDecoder().decode(buf as ArrayBuffer);
      const partText = (p: BlobPart): string | undefined => {
        if (typeof p === 'string') return p;
        if (p instanceof OrigBlob) return blobText.get(p);
        if (p instanceof ArrayBuffer || ArrayBuffer.isView(p)) {
          try { return decodeBytes(p as ArrayBuffer); } catch { return undefined; }
        }
        return undefined;
      };
      const PatchedBlob = function (parts?: BlobPart[], options?: BlobPropertyBag) {
        const blob = new OrigBlob(parts, options);
        try {
          const texts = (parts ?? []).map(partText);
          if (texts.every((t) => t !== undefined)) blobText.set(blob, texts.join(''));
        } catch { /* */ }
        return blob;
      } as unknown as typeof Blob;
      PatchedBlob.prototype = OrigBlob.prototype;
      window.Blob = PatchedBlob;

      // 다른 realm(iframe 등)에서 만든 객체도 잡히게 instanceof 대신 형태+생성자명으로 판별
      const ctorName = (v: any): string => v?.constructor?.name ?? '';
      const isBlobLike = (v: any): boolean =>
        !!v && typeof v === 'object' && typeof v.text === 'function'
        && typeof v.size === 'number' && typeof v.slice === 'function';
      const isFormDataLike = (v: any): boolean =>
        !!v && typeof v === 'object' && ctorName(v) === 'FormData' && typeof v.entries === 'function';
      const isParamsLike = (v: any): boolean =>
        !!v && typeof v === 'object' && ctorName(v) === 'URLSearchParams' && typeof v.toString === 'function';

      // 동기 조회: 언로드 중에도 stash할 수 있는 형태만. 못 읽으면 undefined.
      const readBodySync = (data: any): string | undefined => {
        if (data === null || data === undefined) return '';
        if (typeof data === 'string') return data;
        if (isParamsLike(data)) return data.toString();
        if (isBlobLike(data)) return blobText.get(data);
        if (isFormDataLike(data)) {
          const entries = [...data.entries()];
          if (entries.every(([, v]: [string, any]) => typeof v === 'string')) {
            return new URLSearchParams(entries).toString();
          }
          return undefined; // Blob/File 값은 비동기로 읽는다
        }
        if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
          try { return decodeBytes(data); } catch { return undefined; }
        }
        if (typeof Document !== 'undefined' && data instanceof Document) {
          try { return new XMLSerializer().serializeToString(data); } catch { return undefined; }
        }
        return undefined;
      };
      const readBodyAsync = async (data: any): Promise<string | undefined> => {
        const sync = readBodySync(data);
        if (sync !== undefined) return sync;
        if (isBlobLike(data)) return data.text();
        if (isFormDataLike(data)) {
          const pairs: [string, string][] = [];
          for (const [k, v] of data.entries()) {
            if (typeof v === 'string') pairs.push([k, v]);
            else if (isBlobLike(v)) pairs.push([k, `file:${v.name ?? 'blob'}:${await v.text()}`]);
            else pairs.push([k, String(v)]);
          }
          return new URLSearchParams(pairs).toString();
        }
        return undefined;
      };
      // record hook은 벤더 전송 자체를 막으므로 route 정본이 없다.
      // 끝내 못 읽은 본문도 빈 값으로 복사해 URL 쿼리의 이벤트는 남긴다.
      const copyBody = (url: string, method: string, data: any) => {
        const sync = readBodySync(data);
        if (sync !== undefined) { copy(url, method, sync); return; }
        readBodyAsync(data)
          .then((body) => copy(url, method, body ?? ''))
          .catch(() => copy(url, method, ''));
      };

      const origBeacon = navigator.sendBeacon?.bind(navigator);
      if (origBeacon) {
        navigator.sendBeacon = (url: string, data?: BodyInit | null) => {
          if (!isAnalytics(String(url))) return origBeacon(url, data);
          copyBody(String(url), 'POST', data);
          return true; // 벤더 전송 차단: 복사본만 기록한다
        };
      }
      const origFetch = window.fetch.bind(window);
      window.fetch = (input: any, init?: any) => {
        const url = typeof input === 'string' ? input : String(input?.url ?? input);
        if (url && isAnalytics(url)) {
          const method = init?.method ?? input?.method ?? 'GET';
          if (init && 'body' in init && init.body !== null && init.body !== undefined) {
            copyBody(url, method, init.body);
          } else if (input && typeof input === 'object' && typeof input.clone === 'function' && input.body) {
            // Request 객체 본문: 원본을 소모하지 않게 clone해서 읽는다.
            try {
              const cloned = input.clone();
              cloned.text()
                .then((body: string) => copy(url, method, body))
                .catch(() => copy(url, method, ''));
            } catch { copy(url, method, ''); }
          } else {
            copy(url, method, '');
          }
          return Promise.resolve(new Response('', { status: 204 }));
        }
        return origFetch(input, init);
      };

      const cssEscape = (value: string) => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(value) : value.replace(/[^a-zA-Z0-9_-]/g, '\\$&'));
      const selectorFor = (el: Element): string => {
        const testId = el.getAttribute('data-testid');
        if (testId) return `[data-testid="${testId.replace(/"/g, '\\"')}"]`;
        if (el.id) return `#${cssEscape(el.id)}`;
        const aria = el.getAttribute('aria-label');
        if (aria) return `${el.tagName.toLowerCase()}[aria-label="${aria.replace(/"/g, '\\"')}"]`;
        const name = el.getAttribute('name');
        if (name) return `${el.tagName.toLowerCase()}[name="${name.replace(/"/g, '\\"')}"]`;
        const parts: string[] = [];
        let cur: Element | null = el;
        while (cur && cur !== document.body && parts.length < 5) {
          const parent: Element | null = cur.parentElement;
          if (!parent) break;
          const siblings = [...parent.children].filter((child) => child.tagName === cur!.tagName);
          const part = cur.tagName.toLowerCase()
            + (siblings.length > 1 ? `:nth-of-type(${siblings.indexOf(cur) + 1})` : '');
          parts.unshift(part);
          cur = parent;
        }
        return parts.join(' > ');
      };
      document.addEventListener('click', (event) => {
        if ((window as any).__eventproofSuppressClickRecord) return;
        const el = event.target instanceof Element
          ? event.target.closest('button, a, [role="button"], input, select, textarea, label, [data-testid]') ?? event.target
          : null;
        if (!el) return;
        try { (window as any).__eventproofRecordClick({ selector: selectorFor(el) }); } catch { /* */ }
      }, true);
    }).catch(() => {});

    const harvestStash = async () => {
      const items = await page.evaluate(() => {
        try {
          const raw = localStorage.getItem('__eventproof_record_beacon_stash');
          if (!raw) return [];
          localStorage.removeItem('__eventproof_record_beacon_stash');
          return JSON.parse(raw) as { url: string; method: string; body: string; id: string }[];
        } catch { return []; }
      }).catch(() => []);
      for (const item of items) {
        capture({
          id: `req_${++reqSeq}`,
          url: new URL(item.url, target.origin).toString(),
          method: item.method,
          headers: {},
          body: item.body ? Buffer.from(item.body) : null,
          ts: Date.now(),
          source: 'hook',
          hookId: item.id,
          scenarioId: 'recorded-flow',
          stepIndex: currentStep,
        });
      }
    };

    try {
      const response = await page.goto(target.toString(), { timeout: 15000, waitUntil: 'domcontentloaded' }).catch((e: any) => {
        throw new InfraError(`대상 접속 실패 (${target.toString()}): ${e.message.split('\n')[0]}`);
      });
      if (response && response.status() >= 500) throw new InfraError(`대상 서버 ${response.status()} (${target.toString()})`);
      await page.waitForTimeout(300);

      for (const selector of options.clicks ?? []) {
        currentStep = clicks.length;
        clicks.push({ selector, ts: Date.now() });
        await page.evaluate(() => { (window as any).__eventproofSuppressClickRecord = true; }).catch(() => {});
        try {
          await page.click(selector, { timeout: 5000 });
        } catch (e: any) {
          throw new InfraError(`record 클릭 실패 (${selector}): ${e.message.split('\n')[0]}`);
        } finally {
          await page.evaluate(() => { (window as any).__eventproofSuppressClickRecord = false; }).catch(() => {});
        }
        await page.waitForTimeout(300);
        await harvestStash();
      }

      if (options.waitForFinish) await options.waitForFinish();
      else if (waitMs > 0) await page.waitForTimeout(waitMs);
      await page.waitForTimeout(300);
      await harvestStash();
    } finally {
      await context.close().catch(() => {});
    }
  } finally {
    await browser.close().catch(() => {});
  }

  const counts = new Map<RecordProvider, number>();
  for (const event of allEvents) counts.set(event.provider as RecordProvider, (counts.get(event.provider as RecordProvider) ?? 0) + 1);
  const provider: RecordProvider = options.provider && options.provider !== 'auto'
    ? options.provider
    : ([...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'ga4');
  const events = allEvents.filter((e) => e.provider === provider);
  const excludedEvents = allEvents.filter((e) => e.provider !== provider);
  const steps: Step[] = clicks.map((click) => ({ action: 'click', selector: click.selector }));
  const path = `${target.pathname}${target.search}${target.hash}` || '/';
  const yaml = buildRecordDraft({ baseUrl: target.origin, path, provider, events, steps });
  return {
    url: target.toString(),
    baseUrl: target.origin,
    path,
    provider,
    events,
    allEvents,
    excludedEvents,
    decodeErrors,
    clicks,
    steps,
    yaml,
    durationMs: Date.now() - startedAt,
  };
}
