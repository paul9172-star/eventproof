import { Adapter, CapturedRequest, DecodedEvent } from '../core/types';
import { bodyText } from './decode';

// stats.g.doubleclick.net: 광고 연동 시 GA4 collect가 이 호스트로도 나간다
// (2026-12-14 외부 실전 측정에서 Kubernetes·Duolingo·프로그래머스에서 관찰).
// en 없는 config/ads hit 형태가 많으며, 그 경우 decode는 []·decodeError는 null이다.
const HOSTS = ['www.google-analytics.com', 'region1.google-analytics.com', 'analytics.google.com', 'stats.g.doubleclick.net'];

/**
 * GA4 g/collect 디코더.
 * - 쿼리스트링 1건, 또는 POST 본문에 이벤트 1줄씩(배치)
 * - ep.* = 문자열 파라미터, epn.* = 숫자 파라미터(wire는 문자열, 파싱해 number)
 * - pr1..prN = items 전개, cu = currency, en 없음 = config hit(버림)
 * 로컬 스텁(endpoint_override) 경유 시 host가 달라도 path가 /g/collect면 매칭한다.
 */
export const ga4Adapter: Adapter = {
  id: 'ga4',
  matches(req) {
    try {
      const u = new URL(req.url);
      return u.pathname.endsWith('/g/collect') && (HOSTS.includes(u.hostname) || isLocal(u.hostname));
    } catch { return false; }
  },
  decode(req) {
    const u = new URL(req.url);
    const lines: URLSearchParams[] = [];
    const body = bodyText(req.body, req.headers).trim();
    if (body) {
      for (const line of body.split(/\r?\n/)) if (line.trim()) lines.push(new URLSearchParams(line.trim()));
    }
    if (lines.length === 0) {
      lines.push(u.searchParams);
    } else if (lines.length === 1 && u.searchParams.has('en') && !lines[0]!.has('en')) {
      // 단일 이벤트: 쿼리(en·tid 등)와 본문(ep./epn.)이 한 이벤트를 이룬다
      const merged = new URLSearchParams(u.searchParams);
      for (const [k, v] of lines[0]!.entries()) merged.set(k, v);
      lines[0] = merged;
    }
    const out: DecodedEvent[] = [];
    for (const p of lines) {
      const ev = decodeOne(p, u.searchParams);
      if (ev) out.push(ev);
    }
    return out;
  },
  decodeError(req) {
    const u = new URL(req.url);
    const body = bodyText(req.body, req.headers).trim();
    if (!u.searchParams.has('en') && !body.includes('en=')) return null; // config hit
    return this.decode(req).length === 0 ? 'GA4 페이로드에서 en(이벤트 이름)을 찾지 못함' : null;
  },
};

function isLocal(h: string) { return h === '127.0.0.1' || h === 'localhost' || h === '::1'; }

function decodeOne(p: URLSearchParams, query: URLSearchParams): DecodedEvent | null {
  const name = p.get('en');
  if (!name) return null;
  const properties: Record<string, unknown> = {};
  const stringParams: string[] = [];
  const meta: Record<string, unknown> = {};
  const items: Record<string, unknown>[] = [];

  for (const [k, v] of p.entries()) {
    if (k.startsWith('epn.')) {
      const n = Number(v);
      properties[k.slice(4)] = Number.isNaN(n) ? v : n;
    } else if (k.startsWith('ep.')) {
      properties[k.slice(3)] = v;
      stringParams.push(k.slice(3));
    } else if (k.startsWith('upn.')) {
      (meta.user_properties as any) = { ...(meta.user_properties as object), [k.slice(4)]: Number(v) };
    } else if (k.startsWith('up.')) {
      (meta.user_properties as any) = { ...(meta.user_properties as object), [k.slice(3)]: v };
    } else if (/^pr\d+$/.test(k)) {
      items[Number(k.slice(2)) - 1] = decodeItem(v);
    } else if (k === 'cu') {
      properties.currency = v;
    }
  }
  if (items.length) properties.items = items.filter(Boolean);
  for (const k of ['tid', 'cid', 'sid', '_p', '_s', 'dl', 'dt', 'uid']) {
    const v = p.get(k) ?? query.get(k);
    if (v != null) meta[k] = v;
  }
  return { name, properties, meta, fidelity: 'wire', stringParams };
}

const ITEM_KEYS: Record<string, string> = {
  id: 'id', nm: 'name', pr: 'price', qt: 'quantity', br: 'brand', ca: 'category', va: 'variant', cp: 'coupon', ds: 'discount', lp: 'list_position',
};

function decodeItem(s: string): Record<string, unknown> {
  const item: Record<string, unknown> = {};
  for (const part of s.split('~')) {
    const prefix = part.slice(0, 2);
    const key = ITEM_KEYS[prefix];
    if (!key) continue;
    const raw = part.slice(2);
    item[key] = key === 'price' || key === 'quantity' || key === 'discount' || key === 'list_position'
      ? (Number.isNaN(Number(raw)) ? raw : Number(raw)) : raw;
  }
  return item;
}
