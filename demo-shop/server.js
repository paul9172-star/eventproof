// demo-shop 정적 서버 (의존성 0). 사용: node demo-shop/server.js [port]
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const port = Number(process.argv[2] ?? process.env.PORT ?? 4173);
const html = fs.readFileSync(path.join(__dirname, 'index.html'));
const gtagHtml = fs.readFileSync(path.join(__dirname, 'gtag.html'));
const lateCopyHtml = fs.readFileSync(path.join(__dirname, 'late-copy.html'));

// 실제 공식 gtag.js는 저장소에 커밋하지 않는다(용량·라이선스·버전 고정 방지).
// /gtag.js 요청 시점에 공식 CDN에서 받아 메모리에만 캐시해 로컬로 서빙한다.
// 오프라인/CI에서는 EVENTPROOF_GTAG_FILE=<로컬 파일>로 대체할 수 있다.
let gtagCache = null;
async function loadGtag() {
  if (gtagCache) return gtagCache;
  if (process.env.EVENTPROOF_GTAG_FILE) {
    gtagCache = fs.readFileSync(process.env.EVENTPROOF_GTAG_FILE);
    return gtagCache;
  }
  const res = await fetch('https://www.googletagmanager.com/gtag/js?id=G-FAKE000000');
  if (!res.ok) throw new Error(`gtag.js 다운로드 실패: HTTP ${res.status}`);
  gtagCache = Buffer.from(await res.arrayBuffer());
  return gtagCache;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/g/collect') { // 스텁 수집 엔드포인트 (EventProof가 가로채는 게 기본)
    req.resume();
    req.on('end', () => { res.writeHead(204).end(); });
    return;
  }
  if (url.pathname === '/gtag.js') {
    try {
      const js = await loadGtag();
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
      res.end(js);
    } catch (e) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`gtag.js를 가져오지 못했습니다: ${e.message}\n오프라인이면 EVENTPROOF_GTAG_FILE에 로컬 gtag.js 경로를 지정하세요.`);
    }
    return;
  }
  if (url.pathname === '/late-landing') {
    // 늦은 복사본 재현용: 응답을 2.2초 늦춰 이전 페이지의 stash 회수가
    // route 복사본보다 확실히 늦게 일어나게 한다.
    await new Promise((r) => setTimeout(r, 2200));
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html lang="ko"><body><p data-testid="late-landed">도착</p></body></html>');
    return;
  }
  const body = url.pathname === '/late-copy' ? lateCopyHtml
    : url.pathname.startsWith('/gtag-') ? gtagHtml : html;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(body);
});
server.listen(port, '127.0.0.1', () => console.log(`demo-shop http://127.0.0.1:${port}`));
