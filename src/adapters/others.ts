import { Adapter, CapturedRequest, CustomConfig, DecodedEvent } from '../core/types';
import { bodyText, jsonPathLite, tryDecodeBase64 } from './decode';

function hostPath(req: CapturedRequest): { host: string; path: string } {
  try { const u = new URL(req.url); return { host: u.hostname, path: u.pathname }; }
  catch { return { host: '', path: '' }; }
}
const isLocal = (h: string) => h === '127.0.0.1' || h === 'localhost';

/* ---------------- Amplitude ---------------- */
const AMP_HOSTS = ['api2.amplitude.com', 'api.eu.amplitude.com'];
export const amplitudeAdapter: Adapter = {
  id: 'amplitude',
  matches(req) {
    const { host, path } = hostPath(req);
    return (AMP_HOSTS.includes(host) || isLocal(host)) && (path.endsWith('/2/httpapi') || path.endsWith('/batch'));
  },
  decode(req) {
    const parsed = parseJson(req);
    if (!parsed) return [];
    const events = Array.isArray(parsed.events) ? parsed.events : [];
    const out: DecodedEvent[] = [];
    for (const e of events) {
      if (!e?.event_type || String(e.event_type).startsWith('$')) continue; // $identify·$groupidentify 등 무시
      const properties: Record<string, unknown> = { ...(e.event_properties ?? {}) };
      // Revenue 객체 실측(2.55.0): event_type=revenue_amount, $productId/$quantity/
      // $price/$revenueType/$currency가 event_properties에 실리고 top-level
      // revenue는 없다(서버 계산). 택소노미 이름으로 정규화한다.
      const REVENUE_KEYS: Record<string, string> = {
        $productId: 'product_id', $quantity: 'quantity', $price: 'price',
        $revenueType: 'revenue_type', $currency: 'currency', $revenue: 'revenue',
        $receipt: 'receipt', $receiptSig: 'receipt_sig',
      };
      for (const [from, to] of Object.entries(REVENUE_KEYS)) {
        if (properties[from] !== undefined) { properties[to] = properties[from]; delete properties[from]; }
      }
      for (const k of ['price', 'quantity', 'revenue', 'currency']) if (e[k] !== undefined) properties[k] = e[k];
      if (properties.revenue === undefined
        && typeof properties.price === 'number' && typeof properties.quantity === 'number') {
        properties.revenue = properties.price * properties.quantity; // Amplitude 서버 계산과 동일
      }
      out.push({
        name: e.event_type, properties, fidelity: 'wire',
        meta: { insert_id: e.insert_id, user_id: e.user_id, device_id: e.device_id, time: e.time, session_id: e.session_id, user_properties: e.user_properties, groups: e.groups, group_properties: e.group_properties },
      });
    }
    return out;
  },
  decodeError(req) { return parseJson(req) ? null : 'Amplitude 본문 JSON 파싱 실패'; },
};

/* ---------------- Mixpanel ----------------
 * 실 SDK(mixpanel-browser 2.87.0, 2026-12-14 캡처) 기준:
 * - 엔드포인트는 api-js.mixpanel.com/track/ (trailing slash 포함)
 * - 본문은 form data=<URL인코딩된 JSON> 이 기본형이다 (base64 아님).
 *   구형/타 클라이언트의 data=base64, JSON body, query data= 도 함께 받는다.
 * - identify()는 /track 으로 $identify 이벤트를, people.set은 /engage/ 로 보낸다.
 *   $identify 등 $-예약 이벤트는 Amplitude $identify와 마찬가지로 판정에서 제외한다.
 *   단 autocapture의 $mp_* 이벤트는 디코딩해 판정으로 넘긴다. 기본 허용 목록에서
 *   W400을 면제할지, policy.allow_sdk_auto_events: false로 경고할지는 judge가 정한다.
 */
const MP_HOSTS = ['api.mixpanel.com', 'api-eu.mixpanel.com', 'api-in.mixpanel.com', 'api-js.mixpanel.com'];
export const mixpanelAdapter: Adapter = {
  id: 'mixpanel',
  matches(req) {
    const { host, path } = hostPath(req);
    return (MP_HOSTS.includes(host) || isLocal(host)) && /\/track\/?$/.test(path);
  },
  decode(req) {
    const payload = mixpanelPayload(req);
    if (!payload) return [];
    const arr = Array.isArray(payload.data) ? payload.data : [payload.data];
    const out: DecodedEvent[] = [];
    for (const e of arr) {
      if (!e?.event || (String(e.event).startsWith('$') && !String(e.event).startsWith('$mp_'))) continue; // $identify 등 예약 이벤트 무시($mp_* autocapture는 판정으로)
      const properties: Record<string, unknown> = {};
      const meta: Record<string, unknown> = { transport: payload.transport };
      for (const [k, v] of Object.entries(e.properties ?? {})) {
        if (k.startsWith('$') || k.startsWith('mp_') || k === 'token' || k === 'distinct_id' || k === 'time') meta[k] = v;
        else properties[k] = v;
      }
      out.push({ name: e.event, properties, meta, fidelity: 'wire' });
    }
    return out;
  },
  decodeError(req) { return mixpanelPayload(req) ? null : 'Mixpanel 페이로드 디코딩 실패(json/form data=/query data= 모두 실패)'; },
};

function parseDataParam(data: string | null): { data: any; kind: 'json' | 'base64' } | null {
  if (!data) return null;
  try { return { data: JSON.parse(data), kind: 'json' }; } catch { /* base64 시도 */ }
  const decoded = tryDecodeBase64(data);
  if (decoded) { try { return { data: JSON.parse(decoded), kind: 'base64' }; } catch { /* */ } }
  return null;
}

function mixpanelPayload(req: CapturedRequest): { data: any; transport: string } | null {
  const text = bodyText(req.body, req.headers).trim();
  // ① JSON body
  if (text.startsWith('[') || text.startsWith('{')) {
    try { return { data: JSON.parse(text), transport: 'json' }; } catch { /* fallthrough */ }
  }
  // ② form-encoded data=<JSON|base64> (현행 SDK 기본형은 JSON)
  if (text.includes('data=')) {
    const parsed = parseDataParam(new URLSearchParams(text).get('data'));
    if (parsed) return { data: parsed.data, transport: `form-${parsed.kind}` };
  }
  // ③ query data=<JSON|base64>
  try {
    const parsed = parseDataParam(new URL(req.url).searchParams.get('data'));
    if (parsed) return { data: parsed.data, transport: `query-${parsed.kind}` };
  } catch { /* */ }
  return null;
}

/* ---------------- Custom ---------------- */
export function makeCustomAdapter(cfg: CustomConfig): Adapter {
  const isRegex = cfg.match.startsWith('^');
  const re = isRegex ? new RegExp(cfg.match) : null;
  return {
    id: 'custom',
    matches(req) {
      if (cfg.method && req.method.toUpperCase() !== cfg.method.toUpperCase()) return false;
      return re ? re.test(req.url) : req.url.startsWith(cfg.match);
    },
    decode(req) {
      const docs = customDocs(req, cfg);
      if (!docs) return [];
      const out: DecodedEvent[] = [];
      for (const doc of docs) {
        const name = jsonPathLite(doc, cfg.event_name);
        if (typeof name !== 'string' || !name) continue;
        const propsRaw = cfg.properties ? jsonPathLite(doc, cfg.properties) : {};
        const properties: Record<string, unknown> = { ...(propsRaw as object), ...(cfg.const ?? {}) };
        for (const [from, to] of Object.entries(cfg.property_map ?? {})) {
          const v = jsonPathLite(doc, from.startsWith('$') ? from : `$.${from}`);
          if (v !== undefined) properties[to] = v;
        }
        out.push({ name, properties, meta: {}, fidelity: 'wire' });
      }
      return out;
    },
    decodeError(req) { return customDocs(req, cfg) ? null : 'custom 페이로드 디코딩 실패'; },
  };
}

function customDocs(req: CapturedRequest, cfg: CustomConfig): any[] | null {
  let text = bodyText(req.body, req.headers).trim();
  if (cfg.format === 'query') {
    try { text = JSON.stringify(Object.fromEntries(new URL(req.url).searchParams)); } catch { return null; }
  }
  if (cfg.format === 'form') {
    const params = new URLSearchParams(text);
    const data = params.get('data');
    const decoded = data ? tryDecodeBase64(data) : null;
    text = decoded ?? JSON.stringify(Object.fromEntries(params));
  }
  if (cfg.decode === 'base64' || cfg.decode === 'base64gzip') {
    const decoded = tryDecodeBase64(text);
    if (!decoded) return null;
    text = decoded;
  }
  try {
    if (cfg.format === 'ndjson') return text.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch { return null; }
}

function parseJson(req: CapturedRequest): any | null {
  try { return JSON.parse(bodyText(req.body, req.headers)); } catch { return null; }
}

/* ---------------- Meta Pixel ----------------
 * 실 SDK(fbevents.js 2.9.447, 2026-12-14 캡처) 기준:
 * - 엔드포인트는 www.facebook.com/tr/ (img 비콘 GET이 기본형)
 * - URL이 길어지면 sendBeacon POST(multipart/form-data, rqm=SB)로 전환되고,
 *   구형 formPOST(application/x-www-form-urlencoded)도 있을 수 있다.
 * - 이벤트 이름은 ev, 픽셀 ID는 id, 커스텀 데이터는 cd[key]=값.
 *   배열/객체는 JSON 문자열(cd[content_ids]=["sku_9"]), 숫자와 불리언은
 *   문자열로 실리므로 디코딩 시 타입을 복원한다. 문자열 금액("24,000원")은
 *   숫자로 파싱되지 않아 그대로 남아 E201 판정 근거가 된다.
 * - ud[key](고급 매칭 해시)·fbp/fbc/eid 등 식별자는 properties가 아닌 meta로.
 * signals/config 스크립트 요청은 /tr이 아니라 매칭되지 않는다.
 */
const META_HOSTS = ['www.facebook.com', 'facebook.com', 'connect.facebook.net'];
export const metaAdapter: Adapter = {
  id: 'meta',
  matches(req) {
    const { host, path } = hostPath(req);
    if (!/^\/tr\/?$/.test(path)) return false;
    if (META_HOSTS.includes(host)) return true;
    if (!isLocal(host)) return false;
    // 로컬 스텁 경유: /tr 경로만으로는 다른 앱 API와 겹칠 수 있어 ev+id를 요구한다
    const params = metaParams(req);
    return params.has('ev') && params.has('id');
  },
  decode(req) {
    const params = metaParams(req);
    const name = params.get('ev');
    if (!name) return [];
    const properties: Record<string, unknown> = {};
    const meta: Record<string, unknown> = { transport: metaTransport(req) };
    const userData: Record<string, unknown> = {};
    for (const [k, v] of params.entries()) {
      const cd = k.match(/^cd\[([^\]]+)\]$/);
      if (cd) { properties[cd[1]!] = metaValue(v); continue; }
      const ud = k.match(/^ud\[([^\]]+)\]$/);
      if (ud) { userData[ud[1]!] = v; continue; }
      if (k === 'id') meta.pixel_id = v;
      else if (['dl', 'rl', 'ts', 'v', 'r', 'ec', 'fbp', 'fbc', 'eid', 'rqm', 'noscript'].includes(k)) meta[k] = v;
    }
    if (Object.keys(userData).length) meta.user_data = userData;
    return [{ name, properties, meta, fidelity: 'wire' }];
  },
  decodeError(req) {
    return metaParams(req).has('ev') ? null : 'Meta Pixel 패킷에서 ev(이벤트 이름)를 찾지 못함';
  },
};

function metaTransport(req: CapturedRequest): string {
  if (req.method.toUpperCase() === 'GET') return 'img-beacon';
  const ct = (req.headers['content-type'] ?? '').toLowerCase();
  if (ct.includes('multipart/form-data') || bodyText(req.body, req.headers).startsWith('--')) return 'sendbeacon-multipart';
  return 'form-post';
}

/** 쿼리 + 본문(urlencoded/multipart)을 하나의 파라미터 맵으로 합친다 (본문 우선) */
function metaParams(req: CapturedRequest): URLSearchParams {
  const params = new URLSearchParams();
  try { for (const [k, v] of new URL(req.url).searchParams.entries()) params.set(k, v); } catch { /* */ }
  const text = bodyText(req.body, req.headers);
  if (!text) return params;
  const ct = (req.headers['content-type'] ?? '').toLowerCase();
  if (ct.includes('multipart/form-data') || text.startsWith('--')) {
    for (const [k, v] of parseMultipart(text)) params.set(k, v);
  } else if (text.includes('=')) {
    for (const [k, v] of new URLSearchParams(text).entries()) params.set(k, v);
  }
  return params;
}

function parseMultipart(text: string): [string, string][] {
  const out: [string, string][] = [];
  const re = /Content-Disposition:\s*form-data;\s*name="([^"]+)"\r?\n\r?\n([\s\S]*?)(?=\r?\n--)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) out.push([m[1]!, m[2]!]);
  return out;
}

/** cd 값 타입 복원: JSON 배열/객체, 숫자, 불리언. 그 외는 문자열 그대로 */
function metaValue(v: string): unknown {
  const t = v.trim();
  if ((t.startsWith('[') && t.endsWith(']')) || (t.startsWith('{') && t.endsWith('}'))) {
    try { return JSON.parse(t); } catch { return v; }
  }
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return v;
}
