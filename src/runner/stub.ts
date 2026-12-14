import * as http from 'node:http';
import { gunzipSync, inflateSync, brotliDecompressSync } from 'node:zlib';
import { AddressInfo } from 'node:net';

export interface StubRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Buffer | null;
  ts: number;
}

export interface StubServer {
  /** SDK 엔드포인트 오버라이드에 넣을 주소 (예: http://127.0.0.1:8787) */
  url: string;
  port: number;
  close(): Promise<void>;
}

const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '::1'];

/**
 * endpoint_override 문자열을 바인드 정보로 해석한다.
 * - null/undefined/'auto': 127.0.0.1 포트 0 (자동 할당)
 * - 'http://127.0.0.1:8787': 그 포트에 바인드 (앱 SDK 설정에 같은 주소를 넣는 방식)
 * 로컬이 아닌 주소는 거부한다 — 스텁은 테스트 머신 밖으로 열지 않는다.
 */
export function parseEndpointOverride(endpoint: string | null | undefined): { host: string; port: number } {
  if (!endpoint || endpoint === 'auto') return { host: '127.0.0.1', port: 0 };
  let u: URL;
  try { u = new URL(endpoint); } catch { throw new Error(`endpoint_override가 URL이 아닙니다: ${endpoint}`); }
  if (u.protocol !== 'http:') throw new Error(`endpoint_override는 http:// 로컬 주소여야 합니다 (실제: ${endpoint}). 스텁 서버는 TLS를 제공하지 않습니다`);
  if (!LOCAL_HOSTS.includes(u.hostname)) throw new Error(`endpoint_override는 로컬 주소(127.0.0.1/localhost)여야 합니다 (실제: ${u.hostname})`);
  return { host: u.hostname === 'localhost' ? '127.0.0.1' : u.hostname, port: u.port ? Number(u.port) : 80 };
}

/**
 * M3 스텁 서버 (명세 §5.5): SDK 엔드포인트를 이 서버로 돌리면
 * 요청이 애초에 우리에게 오므로 Chromium unload route bypass가 무의미해지고,
 * 실제 벤더로 데이터가 나가지 않아 오염이 0이다.
 * 모든 경로를 받아 원문을 그대로 넘긴다(판정은 어댑터 몫).
 */
export async function startStubServer(
  endpoint: string | null | undefined,
  onRequest: (req: StubRequest) => void,
): Promise<StubServer> {
  const { host, port } = parseEndpointOverride(endpoint);
  const server = http.createServer((req, res) => {
    // SDK가 다른 origin(테스트 대상 앱)에서 쏘므로 CORS를 열어 둔다
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', '*');
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      let body: Buffer | null = Buffer.concat(chunks);
      const enc = String(req.headers['content-encoding'] ?? '').toLowerCase();
      try {
        if (enc === 'gzip') body = gunzipSync(body);
        else if (enc === 'deflate') body = inflateSync(body);
        else if (enc === 'br') body = brotliDecompressSync(body);
      } catch { /* 해제 실패 시 원문 그대로 — 디코딩 실패로 I900에 남는다 */ }
      if (body.length === 0) body = null;
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers[k] = v;
      onRequest({
        url: `http://${req.headers.host ?? `${host}:${port}`}${req.url ?? '/'}`,
        method: req.method ?? 'GET', headers, body, ts: Date.now(),
      });
      // SDK가 재시도하지 않도록 2xx. Amplitude/Mixpanel은 본문을 기대한다.
      const path = (req.url ?? '').split('?')[0]!;
      if (path.endsWith('/2/httpapi') || path.endsWith('/batch')) {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code: 200 }));
      } else if (/\/track\/?$/.test(path)) {
        res.writeHead(200, { 'Content-Type': 'text/plain' }).end('1');
      } else {
        res.writeHead(204).end();
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}
