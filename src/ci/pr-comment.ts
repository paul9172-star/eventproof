import { Coverage, Finding } from '../core/types';
import { maskText, maskUrl, maskValue } from '../core/mask';

export const PR_COMMENT_MARKER = '<!-- eventproof-report -->';

export interface PrCommentData {
  /** 표시할 결함 (baseline 적용 후 신규만) */
  findings: Finding[];
  /** baseline으로 숨긴 기존 결함 수 */
  knownCount?: number;
  /** baseline에서 사라진(고쳐진) 결함 수 */
  resolvedCount?: number;
  scenarioCount: number;
  failedScenarioCount: number;
  coverage: Coverage;
  durationMs: number;
  exitCode: number;
  failOn: string;
  artifactUrl?: string;
  configPath?: string;
}

const ICON = { error: '❌', warning: '⚠️', info: 'ℹ️' } as const;
const MAX_TABLE_ROWS = 5;

// 검사 대상 사이트가 정한 문자열(이벤트 이름·메시지)이 PR에서 @멘션·HTML로 해석되지 않게 막는다
const cell = (s: unknown) =>
  maskText(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ').replace(/</g, '&lt;').replace(/@/g, '@\u200b');
// 코드 스팬 안에서는 멘션·HTML이 해석되지 않는다. 백틱만 막아 스팬 밖으로 못 나가게 한다
const codeCell = (s: unknown) => `\`${maskText(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ').replace(/`/g, "'")}\``;

function row(f: Finding): string {
  const note = f.code === 'E010' ? ' (실행/UI 차단 — 데이터 결함 아님)' : '';
  return `| ${ICON[f.severity]} | ${f.code} | ${cell(f.scenarioId ?? '-')} | ${f.event ? codeCell(f.event) : '-'} | ${cell(f.message)}${note} |`;
}

/**
 * sticky PR 코멘트 마크다운 (명세 §4.9.2).
 * 표는 5행까지, 나머지는 <details>로 접는다. 통과 시에도 같은 코멘트를 ✅로 갱신한다.
 */
export function renderPrComment(d: PrCommentData): string {
  const shown = d.findings.filter((f) => f.severity !== 'info');
  const lines: string[] = [PR_COMMENT_MARKER];
  if (d.exitCode === 0 && shown.length === 0) {
    lines.push(`## 🧪 EventProof — ✅ ${d.scenarioCount}개 시나리오 통과`);
  } else if (d.exitCode === 3) {
    lines.push(`## 🧪 EventProof — 🔧 실행/UI 차단 (시나리오 ${d.scenarioCount}개 중 ${d.failedScenarioCount}개 실패)`);
    lines.push('');
    lines.push('데이터 결함이 아니라 실행 환경 문제입니다. 가리는 요소·스크린샷은 HTML 리포트를 확인하세요.');
  } else {
    lines.push(`## 🧪 EventProof — ❌ 신규 결함 ${shown.length}개 (시나리오 ${d.scenarioCount}개 중 ${d.failedScenarioCount}개 실패)`);
  }

  if (shown.length) {
    lines.push('');
    lines.push('| | 코드 | 시나리오 | 이벤트 | 사실 |');
    lines.push('|---|---|---|---|---|');
    lines.push(...shown.slice(0, MAX_TABLE_ROWS).map(row));
    const rest = shown.slice(MAX_TABLE_ROWS);
    if (rest.length) {
      lines.push('');
      lines.push(`<details><summary>나머지 ${rest.length}개 결함</summary>`);
      lines.push('');
      lines.push('| | 코드 | 시나리오 | 이벤트 | 사실 |');
      lines.push('|---|---|---|---|---|');
      lines.push(...rest.map(row));
      lines.push('');
      lines.push('</details>');
    }
    const withPacket = shown.find((f) => f.evidence?.bodyPreview || f.evidence?.url);
    if (withPacket) {
      lines.push('');
      lines.push(`<details><summary>원본 패킷 (${cell(withPacket.scenarioId ?? '-')} · ${codeCell(withPacket.event ?? '-')})</summary>`);
      lines.push('');
      lines.push('```');
      if (withPacket.evidence?.url) lines.push(maskUrl(withPacket.evidence.url));
      if (withPacket.evidence?.bodyPreview) lines.push(maskText(withPacket.evidence.bodyPreview).slice(0, 500));
      lines.push('```');
      if (withPacket.expected !== undefined) {
        lines.push('');
        lines.push(`기대: ${cell(typeof withPacket.expected === 'string' ? withPacket.expected : JSON.stringify(maskValue(withPacket.expected)))}${d.configPath ? ` (\`${maskText(d.configPath)}\`)` : ''}`);
      }
      lines.push('</details>');
    }
  }

  lines.push('');
  const baselineNote = [
    d.knownCount ? `기존 결함 ${d.knownCount}개는 기준선으로 숨김` : '',
    d.resolvedCount ? `고쳐진 결함 ${d.resolvedCount}개` : '',
  ].filter(Boolean).join(' · ');
  lines.push(
    `커버리지 **${d.coverage.covered}/${d.coverage.total} (${(d.coverage.ratio * 100).toFixed(1)}%)** · 소요 ${(d.durationMs / 1000).toFixed(0)}s` +
    (baselineNote ? ` · ${baselineNote}` : '') +
    (d.artifactUrl ? ` · [HTML 리포트 열기](${maskUrl(d.artifactUrl)})` : ''),
  );
  lines.push('');
  lines.push(`<sub>이 코멘트는 갱신됩니다. 규칙: \`fail_on: ${d.failOn}\` · exit ${d.exitCode}</sub>`);
  return lines.join('\n');
}

export interface IssueComment { id: number; body?: string | null }

/** 마커가 있는 기존 코멘트 찾기 (sticky 갱신 대상). 없으면 null. */
export function findStickyComment(comments: IssueComment[], marker: string = PR_COMMENT_MARKER): IssueComment | null {
  return comments.find((c) => (c.body ?? '').includes(marker)) ?? null;
}
