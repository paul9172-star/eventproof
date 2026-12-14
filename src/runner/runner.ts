import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { chromium, Browser, Page } from 'playwright-core';
import {
  Adapter, BlockedStep, CapturedRequest, ConfigError, DecodeError, InfraError,
  NormalizedEvent, ReportConfig, Scenario, ScenarioRun, ScreenshotMode, Spec, StepResult,
} from '../core/types';
import { envRefName, validateStorageState } from '../core/spec';
import { maskPreview, maskUrl } from '../core/mask';
import { startStubServer, StubServer } from './stub';
import { detectSessionExpiry, hasAuthContext, intendsLoginScreen } from './session';
import { runConsentStep } from './consent';
import { ga4Adapter } from '../adapters/ga4';
import { amplitudeAdapter, makeCustomAdapter, metaAdapter, mixpanelAdapter } from '../adapters/others';

export function adapterFor(spec: Spec): Adapter {
  switch (spec.provider) {
    case 'ga4': return ga4Adapter;
    case 'amplitude': return amplitudeAdapter;
    case 'mixpanel': return mixpanelAdapter;
    case 'meta': return metaAdapter;
    case 'custom': return makeCustomAdapter(spec.custom!);
  }
}

export function findChromium(): string | undefined {
  if (process.env.EVENTPROOF_CHROMIUM) return process.env.EVENTPROOF_CHROMIUM;
  const roots = [
    path.join(os.homedir(), '.cache', 'ms-playwright'),
    path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
  ];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const dir of fs.readdirSync(root).sort().reverse()) {
      if (!dir.startsWith('chromium')) continue;
      const candidates = [
        path.join(root, dir, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
        path.join(root, dir, 'chrome-linux', 'chrome'),
        path.join(root, dir, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
      ];
      for (const c of candidates) if (fs.existsSync(c)) return c;
    }
  }
  return undefined; // playwright-core 기본 경로 시도
}

export interface RunOutput {
  runs: ScenarioRun[];
  events: NormalizedEvent[];
  decodeErrors: DecodeError[];
  requests: CapturedRequest[];
  /** capture.mode: stub일 때 스텁 서버 주소 (SDK 엔드포인트 오버라이드 값) */
  stubUrl?: string;
}

export { maskPreview } from '../core/mask';

/**
 * M1(route)·M2(hook) 복사본 짝짓기. 같은 요청의 반대쪽 복사본이 windowMs 안에 있으면
 * 중복(true)으로 보고 버린다. ts는 도착 시각이 아니라 페이지가 보낸 시각이어야 한다 —
 * 언로드 비콘의 stash 회수본은 다음 페이지에서 몇 초 뒤 도착하므로, 도착 시각으로
 * 비교하면 짝을 못 찾아 한 번의 발사가 2건(가짜 E300)으로 세어진다.
 * (진짜 더블파이어는 route+hook 쌍이 2세트 오므로 2건으로 남는다)
 */
export function createCopyPairer(windowMs = 1500) {
  const pending = new Map<string, number[]>();
  return (source: 'route' | 'hook', key: string, ts: number): boolean => {
    const opposite = pending.get(`${source === 'hook' ? 'route' : 'hook'}|${key}`);
    const i = opposite ? opposite.findIndex((t) => Math.abs(ts - t) <= windowMs) : -1;
    if (i >= 0) { opposite!.splice(i, 1); return true; }
    const mine = `${source}|${key}`;
    const list = pending.get(mine) ?? [];
    list.push(ts);
    pending.set(mine, list);
    return false;
  };
}

/**
 * M1(route)과 M2(hook) 복사본 짝짓기용 본문 정규화.
 * 같은 요청이라도 표기가 다를 수 있다: FormData는 route에서 multipart(boundary 포함),
 * hook에서는 urlencoded로 보이고, JSON은 키 순서·공백이 다를 수 있다.
 * 표기 차이로 짝이 어긋나면 한 번의 발사가 2건(가짜 E300)으로 세어진다.
 */
export function canonicalBodyKey(body: Buffer | null): string {
  if (!body || body.length === 0) return '';
  const text = body.toString('utf8');
  const trimmed = text.trim();
  // multipart/form-data: boundary·헤더를 버리고 필드 이름=값 목록으로
  if (trimmed.startsWith('--') && text.includes('Content-Disposition: form-data')) {
    const fields: string[] = [];
    for (const segment of text.split(/\r?\n--/)) {
      const splitAt = segment.search(/\r?\n\r?\n/);
      if (splitAt < 0) continue;
      const head = segment.slice(0, splitAt);
      const name = /Content-Disposition:\s*form-data;\s*name="([^"]+)"/.exec(head)?.[1];
      if (!name) continue;
      const filename = /;\s*filename="([^"]*)"/.exec(head)?.[1];
      const value = segment.slice(splitAt).replace(/^\r?\n\r?\n/, '').replace(/\r?\n$/, '');
      fields.push(`${name}=${filename !== undefined ? `file:${filename}:${value}` : value}`);
    }
    if (fields.length > 0) return `form:${fields.sort().join('&')}`;
  }
  // JSON: 키 순서·공백 차이 흡수
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const sortDeep = (v: unknown): unknown => {
        if (Array.isArray(v)) return v.map(sortDeep);
        if (v && typeof v === 'object') {
          return Object.fromEntries(Object.entries(v as Record<string, unknown>)
            .sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sortDeep(x)]));
        }
        return v;
      };
      return `json:${JSON.stringify(sortDeep(JSON.parse(trimmed)))}`;
    } catch { /* JSON이 아니면 아래로 */ }
  }
  // urlencoded (GA4 배치처럼 줄 단위일 수 있다): 파라미터 순서·인코딩 차이 흡수
  const lines = trimmed.split(/\r?\n/).filter(Boolean);
  if (lines.length > 0 && lines.every((l) => /^[^=\s&]+=[^&]*(&[^=\s&]+=[^&]*)*$/.test(l))) {
    return `form:${lines.map((l) => [...new URLSearchParams(l).entries()]
      .map(([k, v]) => `${k}=${v}`).sort().join('&')).join('\n')}`;
  }
  return text;
}

/** 종료 시 언로드 플러시용 예약 경로. route가 빈 HTML로 응답하므로 서버·앱 스크립트를 거치지 않는다 */
const UNLOAD_FLUSH_PATH = '/__eventproof_unload_flush';

export async function runAll(spec: Spec, opts: { scenarioIds?: string[]; tags?: string[]; screenshotDir?: string } = {}): Promise<RunOutput> {
  // parseSpec으로 직접 만든 spec도 파일 없음/형식 오류를 설정 오류로 잡는다 (내용은 노출하지 않음)
  if (spec.storage_state) validateStorageState(spec.storage_state);
  const reportConfig = normalizeReportConfig(spec.report);
  // login 자격증명은 env 참조만. 실행 전에 존재를 확인하고(설정 오류),
  // 값은 오류·리포트에 새지 않게 수집해 둔다 (parseSpec을 거치지 않은 spec도 방어).
  const loginSecrets: string[] = [];
  for (const sc of spec.scenarios) {
    for (const [j, st] of sc.steps.entries()) {
      if (st.action !== 'login') continue;
      for (const field of ['username', 'password'] as const) {
        const name = envRefName(st[field]);
        if (!name) throw new ConfigError(`시나리오 '${sc.id}' 스텝 ${j} login.${field}는 env:NAME 형태의 환경변수 참조여야 합니다 (평문 자격증명 금지)`);
        const value = process.env[name];
        if (value === undefined || value === '') {
          throw new ConfigError(`시나리오 '${sc.id}' 스텝 ${j} login: 환경변수 ${name}가 설정되지 않았습니다 (자격증명은 YAML이 아니라 환경변수/CI secret으로 주입하세요)`);
        }
        loginSecrets.push(value);
      }
    }
  }
  const scrubSecrets = (text: string): string => {
    let out = text;
    for (const secret of loginSecrets) if (secret) out = out.split(secret).join('***');
    return out;
  };
  // 사이트가 자격증명을 애널리틱스 패킷에 실어 보내도 산출물에 남지 않게 정확히 일치하는 부분만 지운다
  const scrubValue = (v: unknown): unknown => {
    if (typeof v === 'string') return scrubSecrets(v);
    if (Array.isArray(v)) return v.map(scrubValue);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrubValue(x)]));
    return v;
  };
  const adapter = adapterFor(spec);
  let browser: Browser;
  try {
    browser = await chromium.launch({ executablePath: findChromium(), args: ['--no-sandbox'] });
  } catch (e: any) {
    throw new InfraError(`브라우저 기동 실패: ${e.message}. 'npx playwright install chromium' 또는 EVENTPROOF_CHROMIUM 환경변수로 경로를 지정하세요`);
  }
  const runs: ScenarioRun[] = [];
  const events: NormalizedEvent[] = [];
  const decodeErrors: DecodeError[] = [];
  const requests: CapturedRequest[] = [];
  let reqSeq = 0;

  const scenarios = spec.scenarios.filter((s) =>
    !s.skip &&
    (!opts.scenarioIds?.length || opts.scenarioIds.includes(s.id)) &&
    (!opts.tags?.length || (s.tags ?? []).some((t) => opts.tags!.includes(t))));

  // M3 stub: SDK 엔드포인트를 로컬 스텁으로 돌리는 모드 (명세 §5.5).
  // 스텁 요청은 현재 시나리오의 capture로 위임한다. 시나리오 밖 요청은 버린다.
  let stub: StubServer | undefined;
  let activeCapture: ((req: CapturedRequest) => void) | null = null;
  let activeScenarioId = '';
  let activeStep = -1;
  if (spec.capture.mode === 'stub') {
    try {
      stub = await startStubServer(spec.endpoint_override, (r) => {
        activeCapture?.({
          id: `req_${++reqSeq}`, url: r.url, method: r.method, headers: r.headers,
          body: r.body, ts: r.ts, source: 'stub', scenarioId: activeScenarioId, stepIndex: activeStep,
        });
      });
    } catch (e: any) {
      await browser.close().catch(() => {});
      throw new InfraError(`M3 스텁 서버 기동 실패: ${e.message}`);
    }
  }
  const stubOrigin = stub ? new URL(stub.url).origin : null;

  try {
    for (const scenario of scenarios) {
      const run: ScenarioRun = { id: scenario.id, spec: scenario, startedAt: Date.now(), endedAt: 0, steps: [], blocked: [] };
      let context;
      try {
        context = await browser.newContext({
          viewport: spec.viewport, locale: spec.locale, timezoneId: spec.timezone,
          // 로그인 상태 주입. 파일 내용은 자격증명이므로 오류에도 포함하지 않는다
          ...(spec.storage_state ? { storageState: spec.storage_state } : {}),
        });
      } catch {
        throw new ConfigError(`storage_state를 브라우저 컨텍스트에 적용하지 못했습니다: ${spec.storage_state} (쿠키 도메인·만료 등 형식을 확인하세요)`);
      }
      const page = await context.newPage();
      let currentStep = -1;

      // M1(route)과 M2(hook)는 같은 요청을 각각 본다. 반대쪽 소스의 동일 요청과 짝지어 한 번만 센다.
      const isPairedCopy = createCopyPairer();
      const seenHookIds = new Set<string>();
      const capture = (req: CapturedRequest) => {
        if (requests.length >= spec.capture.max_events) return;
        // M3: 스텁으로 간 요청은 스텁(wire)이 정본이다. 같은 요청을 M1 route와
        // M2 hook도 보므로, 스텁 origin행 비-스텁 복사본은 버려 중복 계상을 막는다.
        if (stubOrigin && req.source !== 'stub') {
          try { if (new URL(req.url).origin === stubOrigin) return; } catch { /* */ }
        }
        if (req.hookId) {
          if (seenHookIds.has(req.hookId)) return; // 언로드 비콘 즉시본+stash 회수본 중복
          seenHookIds.add(req.hookId);
        }
        if (adapter.matches(req)) {
          const key = `${req.method.toUpperCase()}|${req.url}|${canonicalBodyKey(req.body)}`;
          if ((req.source === 'route' || req.source === 'hook') && isPairedCopy(req.source, key, req.ts)) return;
        }
        requests.push(req);
        if (!adapter.matches(req)) return;
        const decoded = adapter.decode(req);
        if (decoded.length === 0) {
          const reason = adapter.decodeError?.(req);
          if (reason) decodeErrors.push({ requestId: req.id, url: maskUrl(req.url), reason, scenarioId: scenario.id });
          return;
        }
        decoded.forEach((d, i) => {
          const properties = scrubValue({ ...d.properties }) as Record<string, unknown>;
          // property_aliases: revenue -> value 등 이름만 정규화
          for (const [canonical, aliases] of Object.entries(spec.property_aliases)) {
            if (!(canonical in properties)) {
              for (const a of aliases) if (a in properties) { properties[canonical] = properties[a]; delete properties[a]; break; }
            }
          }
          events.push({
            ...d, properties, provider: spec.provider, requestId: req.id, eventIndex: i,
            ts: req.ts, scenarioId: scenario.id, stepIndex: req.stepIndex,
            rawUrl: scrubSecrets(maskUrl(req.url)),
            rawPreview: scrubSecrets(maskPreview(req.body?.toString('utf8') || new URL(req.url).search.slice(1))),
          });
        });
      };

      activeCapture = capture;
      activeScenarioId = scenario.id;
      activeStep = -1;

      // M1 intercept: provider 요청은 가로채 204로 응답(실 벤더 오염 방지), 나머지는 통과.
      // 단 스텁 origin행은 통과시켜 M3가 받게 한다 (capture에서 중복 제거).
      await context.route('**/*', async (route) => {
        const r = route.request();
        // 언로드 플러시 빈 페이지: 같은 origin(localStorage stash 회수 가능)이되
        // 서버·앱 스크립트를 거치지 않아 page_view 같은 부작용 이벤트가 생기지 않는다.
        try {
          if (new URL(r.url()).pathname === UNLOAD_FLUSH_PATH) {
            await route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>eventproof</title>' }).catch(() => {});
            return;
          }
        } catch { /* */ }
        const probe: CapturedRequest = {
          id: `req_${++reqSeq}`, url: r.url(), method: r.method(),
          headers: r.headers(), body: r.postDataBuffer(), ts: Date.now(),
          source: 'route', scenarioId: scenario.id, stepIndex: currentStep,
        };
        let toStub = false;
        if (stubOrigin) { try { toStub = new URL(probe.url).origin === stubOrigin; } catch { /* */ } }
        if (toStub) {
          await route.continue().catch(() => {});
        } else if (adapter.matches(probe)) {
          capture(probe);
          await route.fulfill({ status: 204, body: '' }).catch(() => {});
        } else {
          await route.continue().catch(() => {});
        }
      });

      // M2 hook: sendBeacon/fetch 복사본을 Node로 전송.
      // 실측(2026-12-14): pagehide sendBeacon은 M1 route 인터셉트와 page.on('request')를
      // 모두 우회해 서버로 직행하고(route bypass), 언로드 중 binding 호출도 유실된다.
      // 그래서 언로드 시점 복사본은 localStorage에 동기 저장(stash)해 두고,
      // 다음 페이지 로드 시 init 스크립트가, 그래도 남으면 러너가 직접 회수한다.
      // 즉시본과 회수본이 둘 다 도착하면 hookId로 한 번만 센다.
      // M3: 앱이 읽을 수 있게 스텁 주소를 페이지에 노출한다.
      // 테스트 환경 SDK 설정이 이 값을 transport_url/serverUrl/api_host로 쓰면 된다.
      if (stub) {
        await page.addInitScript((url: string) => { (window as any).__EVENTPROOF_ENDPOINT__ = url; }, stub.url).catch(() => {});
      }
      await page.exposeBinding('__eventproofCapture', (_src, payload: { url: string; method: string; body: string; id?: string; t?: number }) => {
        const url = new URL(payload.url, spec.base_url).toString();
        capture({
          id: `req_${++reqSeq}`, url, method: payload.method, headers: {},
          body: payload.body ? Buffer.from(payload.body) : null, ts: payload.t ?? Date.now(),
          source: 'hook', hookId: payload.id, scenarioId: scenario.id, stepIndex: currentStep,
        });
      }).catch(() => {});
      await page.addInitScript(() => {
        const STASH_KEY = '__eventproof_beacon_stash';
        let seq = 0;
        let unloading = false;
        // init 스크립트가 페이지 스크립트보다 먼저 리스너를 등록하므로,
        // 페이지의 pagehide 핸들러가 비콘을 쏘기 전에 플래그가 선다.
        const markUnloading = () => { unloading = true; };
        window.addEventListener('pagehide', markUnloading);
        window.addEventListener('beforeunload', markUnloading);
        // t: 페이지가 보낸 시각. 회수본이 늦게 도착해도 route 복사본과 짝지을 수 있게 한다
        const send = (url: string, method: string, body: string, id: string, t: number) => {
          try { (window as any).__eventproofCapture({ url, method, body, id, t }); } catch { /* */ }
        };
        const stash = (url: string, method: string, body: string, id: string, t: number) => {
          try {
            const arr = JSON.parse(localStorage.getItem(STASH_KEY) || '[]');
            arr.push({ url, method, body, id, t });
            localStorage.setItem(STASH_KEY, JSON.stringify(arr.slice(-50)));
          } catch { /* 저장 불가 origin이면 즉시본에만 의존 */ }
        };
        const copy = (url: string, method: string, body: string) => {
          const t = Date.now();
          const id = `hk_${t}_${++seq}_${Math.random().toString(36).slice(2, 8)}`;
          if (unloading) stash(url, method, body, id, t); // 언로드 중 binding은 유실될 수 있다
          send(url, method, body, id, t);
        };
        // 이전 페이지가 stash한 언로드 비콘 회수 (binding 준비될 때까지 재시도)
        try {
          const raw = localStorage.getItem(STASH_KEY);
          if (raw) {
            localStorage.removeItem(STASH_KEY);
            const items = JSON.parse(raw) as { url: string; method: string; body: string; id: string; t?: number }[];
            let tries = 0;
            const flush = () => {
              if (typeof (window as any).__eventproofCapture === 'function') {
                for (const it of items) send(it.url, it.method, it.body, it.id, it.t ?? Date.now());
              } else if (++tries < 40) setTimeout(flush, 50);
            };
            flush();
          }
        } catch { /* */ }
        // gtag는 비콘 본문을 Blob으로 쏜다. Blob.text()는 비동기라 언로드 중 유실되므로,
        // Blob 생성 시점의 파트를 WeakMap에 기록해 동기 조회한다.
        // 본문을 빈 값으로 기록하면 M1(route) 복사본과 중복 제거 키가 어긋나
        // 한 번의 발사가 2건(가짜 E300)으로 세어지므로, 읽을 수 있는 본문은 전부 읽고
        // 끝내 못 읽으면 복사본 자체를 만들지 않는다(route가 정본).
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
          const b = new OrigBlob(parts, options);
          try {
            const texts = (parts ?? []).map(partText);
            if (texts.every((t) => t !== undefined)) blobText.set(b, texts.join(''));
          } catch { /* */ }
          return b;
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
              // route의 multipart 파일 파트와 짝이 맞도록 file:이름:내용 표기로 통일
              else if (isBlobLike(v)) pairs.push([k, `file:${v.name ?? 'blob'}:${await v.text()}`]);
              else pairs.push([k, String(v)]);
            }
            return new URLSearchParams(pairs).toString();
          }
          return undefined;
        };
        const analyticsUrl = (url: string): boolean =>
          url.includes('collect') || url.includes('track') || /\/tr\/?(\?|$)/.test(url);
        // 본문이 있거나 애널리틱스 URL이면 복사본을 만든다.
        // 비동기 읽기가 실패하면 빈 본문 복사본으로 가짜 중복을 만들지 않고 버린다.
        const copyBody = (url: string, method: string, data: any, always = false) => {
          const sync = readBodySync(data);
          if (sync !== undefined) {
            if (always || sync || analyticsUrl(url)) copy(url, method, sync);
            return;
          }
          if (data === null || data === undefined) return;
          readBodyAsync(data)
            .then((body) => { if (body !== undefined && (always || body || analyticsUrl(url))) copy(url, method, body); })
            .catch(() => { /* 못 읽은 본문은 복사하지 않는다 */ });
        };

        const origBeacon = navigator.sendBeacon?.bind(navigator);
        if (origBeacon) {
          navigator.sendBeacon = (url: string, data?: BodyInit | null) => {
            copyBody(String(url), 'POST', data, true);
            return origBeacon(url, data);
          };
        }
        const origFetch = window.fetch.bind(window);
        window.fetch = (input: any, init?: any) => {
          try {
            const url = typeof input === 'string' ? input : String(input?.url ?? input);
            const method = init?.method ?? input?.method ?? 'GET';
            if (init && 'body' in init && init.body !== null && init.body !== undefined) {
              copyBody(url, method, init.body);
            } else if (input && typeof input === 'object' && typeof input.clone === 'function' && input.body) {
              // Request 객체 본문: 원본을 소모하지 않게 clone해서 읽는다.
              // clone이 실패하면 복사본을 만들지 않는다(빈 본문 가짜 중복 방지).
              try {
                const cloned = input.clone();
                cloned.text()
                  .then((body: string) => { if (body || analyticsUrl(url)) copy(url, method, body); })
                  .catch(() => { /* */ });
              } catch { /* */ }
            } else if (analyticsUrl(url)) {
              copy(url, method, '');
            }
          } catch { /* */ }
          return origFetch(input, init);
        };
        // XMLHttpRequest: 일부 SDK(구형 클라이언트 등)는 fetch가 아니라 XHR로 쏜다.
        // 언로드 시점 XHR은 route를 우회할 수 있어 M2 복사본이 유일한 기록이 된다.
        const XHR = window.XMLHttpRequest;
        if (XHR) {
          const xhrMeta = new WeakMap<object, { method: string; url: string }>();
          const origOpen = XHR.prototype.open;
          const origSend = XHR.prototype.send;
          XHR.prototype.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: any[]) {
            try { xhrMeta.set(this, { method: String(method), url: String(url) }); } catch { /* */ }
            return (origOpen as any).call(this, method, url, ...rest);
          } as typeof XHR.prototype.open;
          XHR.prototype.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
            try {
              const meta = xhrMeta.get(this);
              if (meta) copyBody(meta.url, meta.method, body ?? null);
            } catch { /* */ }
            return origSend.call(this, body);
          };
        }
      }).catch(() => {});

      // init 스크립트 회수가 경합으로 놓친 stash를 러너가 직접 수확한다 (같은 origin 페이지에서만 가능)
      const harvestStash = async () => {
        const items = await page.evaluate(() => {
          try {
            const raw = localStorage.getItem('__eventproof_beacon_stash');
            if (!raw) return [];
            localStorage.removeItem('__eventproof_beacon_stash');
            return JSON.parse(raw) as { url: string; method: string; body: string; id: string; t?: number }[];
          } catch { return []; }
        }).catch(() => []);
        for (const it of items) {
          capture({
            id: `req_${++reqSeq}`, url: new URL(it.url, spec.base_url).toString(), method: it.method, headers: {},
            body: it.body ? Buffer.from(it.body) : null, ts: it.t ?? Date.now(),
            source: 'hook', hookId: it.id, scenarioId: scenario.id, stepIndex: currentStep,
          });
        }
      };

      // 종료 시 언로드 플러시: 컨텍스트를 그냥 닫으면 pagehide 비콘의 stash를
      // 회수할 다음 페이지가 없어 유실된다. 닫기 전에 같은 origin 빈 페이지로
      // 이동해 pagehide를 발생시키고, 빈 페이지에서 stash를 회수한 뒤 판정한다.
      // capture.unload_flush: false로 끌 수 있다. blocked/infra 시나리오는
      // 스마트 웨이트와 마찬가지로 생략한다(실패 상태의 이탈 이벤트로 판정을 흐리지 않음).
      const flushUnload = async () => {
        if (!spec.capture.unload_flush || run.blocked.length > 0 || run.infraError) return;
        let target: string;
        try {
          const cur = new URL(page.url());
          if (cur.protocol !== 'http:' && cur.protocol !== 'https:') return;
          if (cur.pathname === UNLOAD_FLUSH_PATH) return;
          target = cur.origin + UNLOAD_FLUSH_PATH;
        } catch { return; }
        const dismiss = (d: { dismiss: () => Promise<void> }) => { d.dismiss().catch(() => {}); };
        page.on('dialog', dismiss);
        run.unloadFlushed = true;
        try {
          await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 5000 }).catch(() => {});
          await page.waitForTimeout(200);
          await harvestStash();
        } finally {
          page.off('dialog', dismiss);
        }
      };

      try {
        const url = spec.base_url + scenario.path;
        const resp = await page.goto(url, { timeout: 15000, waitUntil: 'domcontentloaded' }).catch((e: any) => {
          throw new InfraError(`대상 접속 실패 (${url}): ${e.message.split('\n')[0]}`);
        });
        if (resp && resp.status() >= 500) throw new InfraError(`대상 서버 ${resp.status()} (${url})`);
        await page.waitForTimeout(300); // 페이지 로드 이벤트 수집

        for (let i = 0; i < scenario.steps.length; i++) {
          currentStep = i;
          activeStep = i;
          const step = scenario.steps[i]!;
          const result: StepResult = { index: i, action: step.action, selector: step.action === 'login' ? step.submit_selector : step.selector, status: 'ok', startedAt: Date.now(), endedAt: 0 };
          try {
            if (step.action === 'click' && step.selector) {
              const blocked = await detectBlocked(page, step.selector, opts.screenshotDir, scenario.id, i, reportConfig);
              if (blocked) {
                run.blocked.push(blocked);
                result.status = 'blocked';
                result.detail = `${blocked.covering}에 가려 클릭 불가 (약 ${blocked.coveragePct}%)`;
                result.endedAt = Date.now();
                run.steps.push(result);
                break; // 이후 스텝은 의미 없음
              }
              await page.click(step.selector, { timeout: step.timeout_ms ?? 5000 });
            } else if (step.action === 'fill' && step.selector) {
              await page.fill(step.selector, step.value ?? '', { timeout: step.timeout_ms ?? 5000 });
            } else if (step.action === 'press' && step.selector) {
              await page.press(step.selector, step.key ?? 'Enter');
            } else if (step.action === 'select' && step.selector) {
              await page.selectOption(step.selector, step.value ?? '');
            } else if (step.action === 'hover' && step.selector) {
              await page.hover(step.selector, { timeout: step.timeout_ms ?? 5000 });
            } else if (step.action === 'wait_for' && step.selector) {
              await page.waitForSelector(step.selector, { timeout: step.timeout_ms ?? 5000 });
            } else if (step.action === 'wait_ms') {
              await page.waitForTimeout(step.ms ?? 500);
            } else if (step.action === 'goto' && step.path) {
              await page.goto(spec.base_url + step.path, { waitUntil: 'domcontentloaded' });
            } else if (step.action === 'login') {
              const timeout = step.timeout_ms ?? 10000;
              const dest = step.url ?? step.path;
              if (dest) {
                const target = /^https?:\/\//.test(dest) ? dest : spec.base_url + (dest.startsWith('/') ? dest : `/${dest}`);
                await page.goto(target, { waitUntil: 'domcontentloaded', timeout });
              }
              const username = process.env[envRefName(step.username)!]!;
              const password = process.env[envRefName(step.password)!]!;
              await page.fill(step.username_selector!, username, { timeout });
              await page.fill(step.password_selector!, password, { timeout });
              await page.click(step.submit_selector!, { timeout });
              if (step.success_selector) {
                await page.waitForSelector(step.success_selector, { timeout });
              } else {
                await page.waitForLoadState('domcontentloaded', { timeout }).catch(() => {});
              }
            } else if (step.action === 'consent') {
              const consent = await runConsentStep(page, step);
              result.detail = consent.detail;
              if (!consent.clicked) result.status = 'skipped';
            } else if (step.action === 'assert_text' && step.selector) {
              const text = await page.textContent(step.selector, { timeout: step.timeout_ms ?? 5000 });
              if (!text?.includes(step.text ?? '')) throw new Error(`assert_text 실패: '${step.text}' 없음 (실제: '${text?.slice(0, 80)}')`);
            }
          } catch (e: any) {
            if (step.optional) { result.status = 'skipped'; result.detail = scrubSecrets(e.message.split('\n')[0]); }
            else {
              result.status = 'infra_error';
              result.detail = scrubSecrets(e.message.split('\n')[0]);
              run.infraError = scrubSecrets(`스텝 ${i}(${step.action} ${result.selector ?? ''}) 실패: ${result.detail}`);
              result.endedAt = Date.now();
              run.steps.push(result);
              break;
            }
          }
          result.endedAt = Date.now();
          run.steps.push(result);
          await page.waitForTimeout(150);
        }
        await harvestStash(); // 언로드 비콘 stash 회수 (init 스크립트 회수 경합 대비)
        // 스마트 웨이트: SDK 배치 지연(gtag 후속 이벤트 등)으로 늦게 오는 기대 이벤트를
        // 수동 wait_ms 스텝 없이 기다린다. 상한은
        // scenario.smart_wait_ms ?? capture.flush_timeout_ms(기본 8000ms)이고,
        // 상한에 닿으면 기존 판정 그대로 진행한다. blocked/infra면 기다려도 오지 않으므로 생략.
        // 기대 이벤트가 다 와도 바로 끝내지 않는다: 중복(E300)·옛 이름(W400) 같은
        // 후속 배치 이벤트가 수 초 뒤에 올 수 있어, 스텝 종료 후 settle 구간
        // (capture.settle_ms, 기본은 provider 배치 주기 기준)까지는 관찰한다.
        const smartWaitMs = scenario.smart_wait_ms ?? spec.capture.flush_timeout_ms;
        if (smartWaitMs > 0 && scenario.expect_events.length > 0 && run.blocked.length === 0 && !run.infraError) {
          const stepsEndedAt = Date.now();
          const deadline = stepsEndedAt + smartWaitMs;
          const settleMs = spec.capture.settle_ms
            ?? (spec.provider === 'ga4' || spec.provider === 'mixpanel' ? 6500 : spec.provider === 'amplitude' ? 2000 : 400);
          const QUIET_MS = 400;
          while (Date.now() < deadline) {
            const mine = events.filter((e) => e.scenarioId === scenario.id);
            const satisfied = scenario.expect_events.every((exp) =>
              mine.filter((e) => e.name === exp.name).length >= (spec.events[exp.name]?.min_fires ?? 1));
            const lastEventAt = mine.reduce((m, e) => Math.max(m, e.ts), 0);
            if (satisfied && Date.now() - stepsEndedAt >= settleMs && Date.now() - lastEventAt >= QUIET_MS) break;
            // 기대 이벤트가 언로드 비콘뿐이면 상한까지 기다려도 오지 않는다.
            // 알려진 SDK 배치 주기(settle)를 넘기고 조용하면 플러시로 넘어간다.
            // custom은 배치 주기를 모르므로 상한까지 기다리는 기존 동작 유지.
            if (!satisfied && spec.capture.unload_flush && spec.provider !== 'custom'
              && Date.now() - stepsEndedAt >= settleMs && Date.now() - lastEventAt >= QUIET_MS) break;
            await page.waitForTimeout(Math.min(100, Math.max(0, deadline - Date.now())));
            await harvestStash();
          }
        }
        await page.waitForTimeout(200);
        await harvestStash();
        // 세션 만료 감지: storage_state/login 맥락에서 기대 이벤트가 아직 없고
        // 현재 페이지가 로그인 화면으로 떨어졌으면 정황을 남긴다.
        // 종료 플러시가 URL을 바꾸기 전에 관찰해야 하고, 원래 로그인 화면을
        // 검사하는 시나리오(intendsLoginScreen)는 오탐 방지를 위해 제외한다.
        // 언로드 비콘으로 뒤늦게 이벤트가 오면 judge가 E100 자체를 내지 않는다.
        if (
          hasAuthContext(spec, scenario) &&
          !intendsLoginScreen(scenario) &&
          run.blocked.length === 0 &&
          !run.infraError &&
          scenario.expect_events.some((exp) =>
            events.filter((e) => e.scenarioId === scenario.id && e.name === exp.name).length <
            (spec.events[exp.name]?.min_fires ?? 1))
        ) {
          run.sessionExpirySuspect = await detectSessionExpiry(page);
        }
        await flushUnload(); // 종료 pagehide 비콘 발생·회수 (컨텍스트 닫기 전)
      } catch (e: any) {
        run.infraError = e instanceof InfraError ? e.message : `실행 실패: ${e.message.split('\n')[0]}`;
      } finally {
        run.endedAt = Date.now();
        activeCapture = null;
        await context.close().catch(() => {});
      }
      runs.push(run);
    }
  } finally {
    await stub?.close().catch(() => {});
    await browser.close().catch(() => {});
  }
  return { runs, events, decodeErrors, requests, stubUrl: stub?.url };
}

const SCREENSHOT_MASK_MARK = 'data-eventproof-screenshot-mask';
const SCREENSHOT_INPUT_MASK_CSS = `
input, textarea, select, [contenteditable]:not([contenteditable="false"]) {
  filter: blur(12px) !important;
  color: transparent !important;
  caret-color: transparent !important;
  text-shadow: none !important;
}
input::placeholder, textarea::placeholder { color: transparent !important; }
`;
// blur-text: 입력 칸 가림에 더해 모든 글자를 흐리게 한다. 요소의 위치·모양(가린 배너 등)은
// 남지만 이름·주소 같은 일반 글자는 읽을 수 없다. 이미지·영상·캔버스 속 글자도 함께 흐린다.
const SCREENSHOT_BLUR_TEXT_CSS = `${SCREENSHOT_INPUT_MASK_CSS}
* {
  color: transparent !important;
  caret-color: transparent !important;
  text-shadow: 0 0 6px rgba(0,0,0,.5) !important;
}
img, video, canvas, svg, picture { filter: blur(6px) !important; }
::placeholder { color: transparent !important; text-shadow: none !important; }
`;

export function normalizeReportConfig(report: ReportConfig | undefined): ReportConfig {
  const screenshot = report?.screenshot ?? 'blur-text';
  if (!['blur-text', 'inputs', 'off'].includes(screenshot)) {
    throw new ConfigError(`report.screenshot는 blur-text|inputs|off 중 하나여야 합니다 (실제: ${screenshot})`);
  }
  const mask = report?.screenshot_mask ?? [];
  if (!Array.isArray(mask) || mask.some((m) => typeof m !== 'string' || !m.trim())) {
    throw new ConfigError('report.screenshot_mask는 비어 있지 않은 선택자 문자열 배열이어야 합니다');
  }
  return { screenshot, screenshot_mask: mask };
}

/**
 * 스크린샷 촬영 직전에 모든 프레임·Shadow DOM의 입력 필드 값을 블러/투명 처리한다.
 * filter/color만 바꾸므로 레이아웃과 가려짐 판정에는 영향이 없고, 반환된 함수로 원복한다.
 * 어느 프레임에서든 주입에 실패하면 개인정보가 남을 수 있어 예외를 던진다(호출자는 촬영을 생략).
 */
export async function applyScreenshotMask(page: Page, mode: Exclude<ScreenshotMode, 'off'> = 'blur-text'): Promise<() => Promise<void>> {
  const css = mode === 'blur-text' ? SCREENSHOT_BLUR_TEXT_CSS : SCREENSHOT_INPUT_MASK_CSS;
  const frames = page.frames();
  const runInFrames = async (remove: boolean) => {
    const results = await Promise.allSettled(frames.map((frame) => frame.evaluate(({ css, mark, remove: rm }) => {
      const roots: (Document | ShadowRoot)[] = [document];
      const walk = (root: Document | ShadowRoot) => {
        root.querySelectorAll('*').forEach((el) => {
          if (el.shadowRoot) { roots.push(el.shadowRoot); walk(el.shadowRoot); }
        });
      };
      walk(document);
      for (const root of roots) {
        root.querySelectorAll(`style[${mark}]`).forEach((s) => s.remove());
        if (!rm) {
          const style = document.createElement('style');
          style.setAttribute(mark, '');
          style.textContent = css;
          (root instanceof Document ? (root.head ?? root.documentElement) : root).appendChild(style);
        }
      }
      // 스타일이 실제 페인트에 반영된 뒤 촬영하도록 두 프레임 기다린다
      return new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    }, { css, mark: SCREENSHOT_MASK_MARK, remove })));
    return results;
  };
  const applied = await runInFrames(false);
  if (applied.some((r) => r.status === 'rejected')) {
    await runInFrames(true).catch(() => {});
    throw new Error('스크린샷 마스킹 주입 실패');
  }
  return async () => { await runInFrames(true).catch(() => {}); };
}

/** 입력 칸만 가리는 기존 동작 (report.screenshot: inputs). */
export async function applyScreenshotInputMask(page: Page): Promise<() => Promise<void>> {
  return applyScreenshotMask(page, 'inputs');
}

/** 클릭 전 가려짐 검사: 중심점 elementFromPoint + 9점 샘플로 가려진 비율 추정. force 클릭은 하지 않는다. */
async function detectBlocked(page: Page, selector: string, screenshotDir: string | undefined, scenarioId: string, stepIndex: number, report: ReportConfig = { screenshot: 'blur-text', screenshot_mask: [] }): Promise<BlockedStep | null> {
  const el = await page.$(selector);
  if (!el) return null; // 미출현은 click 타임아웃 → INFRA로 처리
  await el.scrollIntoViewIfNeeded().catch(() => {});
  const info = await page.evaluate((sel) => {
    const target = document.querySelector(sel) as HTMLElement | null;
    if (!target) return null;
    const r = target.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return null;
    const describe = (e: Element) => {
      const cls = (e as HTMLElement).className && typeof (e as HTMLElement).className === 'string'
        ? '.' + (e as HTMLElement).className.trim().split(/\s+/).join('.') : '';
      const id = e.id ? `#${e.id}` : '';
      return `${e.tagName.toLowerCase()}${id}${cls}`;
    };
    let blockedPts = 0;
    let covering = '';
    const total = 9;
    for (let ix = 0; ix < 3; ix++) for (let iy = 0; iy < 3; iy++) {
      const x = r.left + (r.width * (ix + 0.5)) / 3;
      const y = r.top + (r.height * (iy + 0.5)) / 3;
      const top = document.elementFromPoint(x, y);
      if (top && top !== target && !target.contains(top)) { blockedPts++; covering = describe(top); }
    }
    const center = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const centerBlocked = !!center && center !== target && !target.contains(center);
    return { centerBlocked, covering: centerBlocked ? describe(center!) : covering, pct: Math.round((blockedPts / total) * 100) };
  }, selector).catch(() => null);
  if (!info?.centerBlocked) return null;

  let screenshotPath: string | undefined;
  let screenshotDataUrl: string | undefined;
  let restoreMask: (() => Promise<void>) | undefined;
  try {
    if (report.screenshot === 'off') throw new Error('스크린샷 촬영 꺼짐 (report.screenshot: off)');
    restoreMask = await applyScreenshotMask(page, report.screenshot);
    // screenshot_mask 선택자는 Playwright mask로 덮는다. 선택자가 잘못됐으면 촬영이
    // 실패해 스크린샷 자체가 생략된다 (fail-closed).
    const mask = report.screenshot_mask.map((sel) => page.locator(sel));
    const buf = await page.screenshot({ type: 'png', ...(mask.length ? { mask } : {}) });
    screenshotDataUrl = `data:image/png;base64,${buf.toString('base64')}`;
    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      screenshotPath = path.join(screenshotDir, `${scenarioId}-step${stepIndex}-blocked.png`);
      fs.writeFileSync(screenshotPath, buf);
    }
  } catch { /* 스크린샷/마스킹 실패가 판정을 막지 않는다 (마스킹 실패 시 촬영 생략) */ }
  finally { await restoreMask?.().catch(() => {}); }
  return { stepIndex, selector, covering: info.covering, coveragePct: Math.max(info.pct, 1), screenshotPath, screenshotDataUrl };
}
