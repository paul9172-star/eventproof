import { Coverage, Finding, NormalizedEvent, ScenarioRun, Spec } from '../core/types';
import { maskText, maskUrl, maskValue } from '../core/mask';

const show = (v: unknown): string => typeof v === 'string' ? maskText(v) : JSON.stringify(maskValue(v));

export interface ReportData {
  spec: Spec;
  runs: ScenarioRun[];
  events: NormalizedEvent[];
  findings: Finding[];
  coverage: Coverage;
  startedAt: number;
  durationMs: number;
  exitCode: number;
  /** baseline 적용 시 숨긴 기존 결함/고쳐진 결함 수 */
  baseline?: { known: number; resolved: number };
}

const ICON = { error: '❌', warning: '⚠️', info: 'ℹ️' } as const;

export function renderCli(d: ReportData): string {
  const lines: string[] = [];
  lines.push(`◆ EventProof  ${d.spec.provider} · ${maskUrl(d.spec.base_url)} · ${(d.durationMs / 1000).toFixed(1)}s`);
  lines.push('');
  lines.push('시나리오');
  for (const run of d.runs) {
    const fs_ = d.findings.filter((f) => f.scenarioId === run.id && f.severity !== 'info');
    const dur = ((run.endedAt - run.startedAt) / 1000).toFixed(1);
    if (run.infraError) lines.push(`  🔧 ${maskText(run.id)}  (${dur}s)  인프라 실패: ${maskText(run.infraError)}`);
    else if (fs_.length) lines.push(`  ❌ ${maskText(run.id)}  (${dur}s)  결함 ${fs_.length} (${fs_.map((f) => f.code).join(', ')})`);
    else lines.push(`  ✅ ${maskText(run.id)}  (${dur}s)`);
  }
  lines.push('');
  const shown = d.findings;
  lines.push(`결함 ${shown.filter((f) => f.severity !== 'info').length}건 (info ${shown.filter((f) => f.severity === 'info').length}건)`);
  for (const f of shown) {
    lines.push(`  ${ICON[f.severity]} ${f.code}  ${maskText(f.event ?? '')}${f.scenarioId ? `  ·  ${maskText(f.scenarioId)}` : ''}${f.code === 'E010' ? '  [실행/UI 차단 — 데이터 결함 아님]' : ''}`);
    lines.push(`     사실: ${maskText(f.message)}`);
    if (f.expected !== undefined) lines.push(`     기대: ${show(f.expected)}`);
    if (f.evidence?.url) lines.push(`     URL: ${maskUrl(f.evidence.url)}`);
    if (f.evidence?.bodyPreview) lines.push(`     패킷: ${maskText(f.evidence.bodyPreview).slice(0, 160)}`);
    if (f.evidence?.screenshotPath) lines.push(`     스크린샷: ${maskText(f.evidence.screenshotPath)}`);
    if (f.hint) lines.push(`     다음: ${maskText(f.hint)}`);
  }
  lines.push('');
  lines.push(`커버리지  ${d.coverage.covered}/${d.coverage.total} (${(d.coverage.ratio * 100).toFixed(1)}%)${d.coverage.missing.length ? `   미도달: ${d.coverage.missing.map((m) => maskText(m)).join(', ')}` : ''}`);
  lines.push(`exit ${d.exitCode}  (0 통과 · 1 데이터 결함 · 2 설정 오류 · 3 인프라/UI 차단)`);
  return lines.join('\n');
}

export function renderJson(d: ReportData): string {
  return JSON.stringify({
    schemaVersion: 1,
    run: { startedAt: new Date(d.startedAt).toISOString(), durationMs: d.durationMs, provider: d.spec.provider, baseUrl: maskUrl(d.spec.base_url), exitCode: d.exitCode },
    summary: {
      scenarios: d.runs.length,
      findings: {
        error: d.findings.filter((f) => f.severity === 'error').length,
        warning: d.findings.filter((f) => f.severity === 'warning').length,
        info: d.findings.filter((f) => f.severity === 'info').length,
      },
      coverage: maskValue(d.coverage),
      baseline: d.baseline ?? null,
    },
    scenarios: d.runs.map((r) => ({
      id: maskText(r.id), durationMs: r.endedAt - r.startedAt, infraError: r.infraError ? maskText(r.infraError) : null,
      steps: maskValue(r.steps), blocked: r.blocked.map(({ screenshotDataUrl, ...b }) => maskValue(b)),
      events: d.events.filter((e) => e.scenarioId === r.id).map((e) => ({ name: maskText(e.name), ts: e.ts, properties: maskValue(e.properties), requestId: e.requestId, eventIndex: e.eventIndex })),
    })),
    findings: d.findings.map(({ evidence, ...f }) => maskValue({ ...f, evidence: evidence ? { ...evidence, screenshotDataUrl: undefined } : undefined })),
  }, null, 2);
}

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function renderHtml(d: ReportData): string {
  const findingRows = d.findings.map((f) => `
    <article class="finding sev-${f.severity}" id="${f.id}">
      <h3>${ICON[f.severity]} <code>${f.code}</code> ${esc(maskText(f.event ?? ''))} <span class="muted">${esc(maskText(f.scenarioId ?? ''))}${f.code === 'E010' ? ' · 실행/UI 차단 (데이터 결함 아님)' : ''}</span></h3>
      <p><b>사실</b> ${esc(maskText(f.message))}</p>
      ${f.expected !== undefined ? `<p><b>기대</b> ${esc(show(f.expected))}</p>` : ''}
      ${f.hint ? `<p><b>다음</b> ${esc(maskText(f.hint))}</p>` : ''}
      ${f.evidence?.url ? `<pre>${esc(maskUrl(f.evidence.url))}</pre>` : ''}
      ${f.evidence?.bodyPreview ? `<pre>${esc(maskText(f.evidence.bodyPreview))}</pre>` : ''}
      ${f.evidence?.screenshotDataUrl ? `<img alt="클릭 차단 시점 스크린샷" src="${f.evidence.screenshotDataUrl}">` : ''}
    </article>`).join('\n');

  const timelines = d.runs.map((r) => {
    const evs = d.events.filter((e) => e.scenarioId === r.id);
    const items = [
      ...r.steps.map((s) => ({ ts: s.startedAt, label: maskText(`스텝 ${s.index}: ${s.action} ${s.selector ?? ''} [${s.status}]${s.detail ? ` ${s.detail}` : ''}`), cls: 'step' })),
      ...evs.map((e) => ({ ts: e.ts, label: `이벤트 ${maskText(e.name)} ${JSON.stringify(maskValue(e.properties)).slice(0, 120)}`, cls: 'event' })),
    ].sort((a, b) => a.ts - b.ts);
    return `<section><h2>${esc(maskText(r.id))}</h2>${r.infraError ? `<p class="infra">🔧 인프라 실패: ${esc(maskText(r.infraError))}</p>` : ''}
      <ol class="timeline">${items.map((i) => `<li class="${i.cls}"><time>${new Date(i.ts).toISOString().slice(11, 23)}</time> ${esc(i.label)}</li>`).join('')}</ol></section>`;
  }).join('\n');

  return `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>EventProof 리포트</title>
<style>
body{font-family:system-ui,-apple-system,'Apple SD Gothic Neo',sans-serif;max-width:960px;margin:24px auto;padding:0 16px;color:#191f28;line-height:1.55}
code{background:#f2f4f6;padding:1px 6px;border-radius:4px}
.muted{color:#6b7684;font-weight:400;font-size:.9em}
.finding{border:1px solid #e5e8eb;border-left:4px solid #f04452;border-radius:8px;padding:12px 16px;margin:12px 0}
.sev-warning{border-left-color:#fe9800}.sev-info{border-left-color:#3182f6}
.finding img{max-width:100%;border:1px solid #e5e8eb;border-radius:8px}
pre{background:#191f28;color:#e5e8eb;padding:10px 12px;border-radius:8px;overflow-x:auto;font-size:12px}
.timeline{list-style:none;padding:0}.timeline li{padding:4px 0;border-bottom:1px dashed #e5e8eb;font-size:14px}
.timeline time{color:#6b7684;font-variant-numeric:tabular-nums;margin-right:8px}
.timeline .event{color:#1b64da}
@media print{body{margin:0}.finding{break-inside:avoid}}
</style></head><body>
<h1>◆ EventProof 리포트</h1>
<p>${esc(d.spec.provider)} · ${esc(maskUrl(d.spec.base_url))} · ${(d.durationMs / 1000).toFixed(1)}s · exit ${d.exitCode}<br>
결함 ${d.findings.filter((f) => f.severity === 'error').length} error / ${d.findings.filter((f) => f.severity === 'warning').length} warning ·
커버리지 ${d.coverage.covered}/${d.coverage.total} (${(d.coverage.ratio * 100).toFixed(1)}%)${d.coverage.missing.length ? ` · 미도달: ${esc(d.coverage.missing.map((m) => maskText(m)).join(', '))}` : ''}</p>
<h2>결함</h2>
${findingRows || '<p>✅ 결함 없음</p>'}
<h2>시나리오 타임라인</h2>
${timelines}
<script type="application/json" id="eventproof-result">${renderJson(d).replace(/</g, '\\u003c')}</script>
</body></html>`;
}
