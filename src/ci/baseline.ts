import { Finding } from '../core/types';
import { maskText } from '../core/mask';

/**
 * 기준선(baseline) — "이미 알고 있는 결함" 목록.
 * PR에서는 기준선에 없는 신규 결함만 표시하고 실패 판정에 쓴다(명세 §4.9.2 원칙 1, §6.4).
 * 파일 형식(JSON):
 * {
 *   "version": 1,
 *   "generatedAt": "2026-12-14T00:00:00.000Z",
 *   "findings": [{ "fingerprint": "E200|checkout|purchase|...", "code": "E200",
 *                  "scenarioId": "checkout", "event": "purchase", "message": "..." }]
 * }
 * 갱신: `eventproof run --baseline eventproof-baseline.json --update-baseline`
 */
export interface BaselineEntry {
  fingerprint: string;
  code: string;
  scenarioId: string | null;
  event: string | null;
  message: string;
}

export interface Baseline {
  version: 1;
  generatedAt: string;
  findings: BaselineEntry[];
}

export interface BaselineDiff {
  /** 기준선에 없는 신규 결함 — 표시·실패 판정 대상 */
  newFindings: Finding[];
  /** 기준선에 이미 있던 결함 — 숨김 */
  knownFindings: Finding[];
  /** 기준선에는 있었지만 이번 실행에서 사라진 결함 수 (고쳐진 것) */
  resolvedCount: number;
}

/**
 * 결함 지문. 같은 결함이면 실행마다 같은 값이 나와야 하므로
 * 메시지 속 숫자·따옴표 값(금액, 횟수, 비율 등 실행마다 달라지는 부분)을 지운다.
 * 파라미터 이름처럼 작은따옴표로 감싼 식별자는 결함의 정체성이라 남긴다.
 */
export function fingerprint(f: Finding): string {
  const normalized = maskText(f.message)
    .replace(/"[^"]*"/g, '""')
    .replace(/\d[\d,.]*/g, '#')
    .replace(/\s+/g, ' ')
    .trim();
  return [f.code, maskText(f.scenarioId ?? '-'), maskText(f.event ?? '-'), normalized].join('|');
}

export function makeBaseline(findings: Finding[], now: Date = new Date()): Baseline {
  const seen = new Set<string>();
  const entries: BaselineEntry[] = [];
  for (const f of findings) {
    const fp = fingerprint(f);
    if (seen.has(fp)) continue;
    seen.add(fp);
    entries.push({ fingerprint: fp, code: f.code, scenarioId: f.scenarioId ? maskText(f.scenarioId) : null, event: f.event ? maskText(f.event) : null, message: maskText(f.message) });
  }
  entries.sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
  return { version: 1, generatedAt: now.toISOString(), findings: entries };
}

export function parseBaseline(text: string): Baseline {
  const raw = JSON.parse(text) as Partial<Baseline>;
  if (raw.version !== 1 || !Array.isArray(raw.findings)) {
    throw new Error('baseline 파일 형식이 아닙니다 (version: 1, findings: [...] 필요)');
  }
  for (const e of raw.findings) {
    if (!e || typeof e.fingerprint !== 'string') throw new Error('baseline 항목에 fingerprint가 없습니다');
  }
  return raw as Baseline;
}

export function diffBaseline(findings: Finding[], baseline: Baseline): BaselineDiff {
  const known = new Set(baseline.findings.map((e) => e.fingerprint));
  const newFindings: Finding[] = [];
  const knownFindings: Finding[] = [];
  const current = new Set<string>();
  for (const f of findings) {
    const fp = fingerprint(f);
    current.add(fp);
    (known.has(fp) ? knownFindings : newFindings).push(f);
  }
  const resolvedCount = baseline.findings.filter((e) => !current.has(e.fingerprint)).length;
  return { newFindings, knownFindings, resolvedCount };
}
