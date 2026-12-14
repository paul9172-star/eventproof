#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadSpec } from './core/spec';
import { exitCodeFor, judge } from './core/judge';
import { ConfigError, InfraError } from './core/types';
import { runAll } from './runner/runner';
import { renderCli, renderHtml, renderJson } from './report/report';
import { diffBaseline, makeBaseline, parseBaseline } from './ci/baseline';
import { renderPrComment } from './ci/pr-comment';
import { prNumberFromEnv, upsertPrComment } from './ci/github';
import { maskText } from './core/mask';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(name);

async function main(): Promise<number> {
  const cmd = process.argv[2];
  if (cmd === 'adapters') {
    console.log([
      'ga4        /g/collect 쿼리·배치 본문, ep./epn. 구분, pr1..prN → items[]',
      'amplitude  /2/httpapi·/batch JSON events[], $identify 무시',
      'mixpanel   /track JSON / form data=base64 / query data= (URL-safe 포함)',
      'custom     YAML의 match/format/event_name(JSONPath-lite) 매핑',
    ].join('\n'));
    return 0;
  }
  if (cmd !== 'run') {
    console.log('사용법: eventproof run --config .eventproof.yaml [--base-url URL] [--scenario id] [--tag smoke]');
    console.log('         [--reporter cli,html,json] [--out report.html] [--json-out result.json]');
    console.log('         [--baseline eventproof-baseline.json|auto] [--update-baseline]');
    console.log('         [--pr-comment] [--artifact-url URL]   # 토큰/PR은 GITHUB_TOKEN·GITHUB_REPOSITORY·이벤트에서 읽음');
    console.log('       eventproof adapters');
    return cmd ? 2 : 0;
  }
  const configFile = arg('--config') ?? '.eventproof.yaml';
  const spec = loadSpec(configFile);
  if (arg('--fail-on')) spec.policy.fail_on = arg('--fail-on') as any;
  if (arg('--base-url')) spec.base_url = arg('--base-url')!.replace(/\/$/, '');
  const reporters = (arg('--reporter') ?? 'cli').split(',');
  const startedAt = Date.now();
  const { runs, events, decodeErrors, stubUrl } = await runAll(spec, {
    scenarioIds: arg('--scenario')?.split(','),
    tags: arg('--tag')?.split(','),
    screenshotDir: path.join(process.cwd(), 'eventproof-artifacts'),
  });
  if (stubUrl) console.log(`M3 스텁   ${stubUrl} (SDK 엔드포인트 오버라이드 주소)`);
  const judged = judge(spec, runs, events, decodeErrors);

  // 기준선 diff: 기존 결함은 숨기고 신규만 표시·실패 판정 (명세 §6.4-3)
  const baselineArg = arg('--baseline');
  const baselinePath = baselineArg === 'auto' ? 'eventproof-baseline.json' : baselineArg;
  let findings = judged.findings;
  let knownCount = 0;
  let resolvedCount = 0;
  if (flag('--update-baseline')) {
    const out = baselinePath ?? 'eventproof-baseline.json';
    fs.writeFileSync(out, JSON.stringify(makeBaseline(judged.findings), null, 2) + '\n');
    console.log(`기준선    ${maskText(out)} (${judged.findings.length}건 기록)`);
  } else if (baselinePath && fs.existsSync(baselinePath)) {
    let baseline;
    try {
      baseline = parseBaseline(fs.readFileSync(baselinePath, 'utf8'));
    } catch (e) {
      throw new ConfigError(`baseline 읽기 실패(${baselinePath}): ${(e as Error).message}`);
    }
    const diff = diffBaseline(judged.findings, baseline);
    findings = diff.newFindings;
    knownCount = diff.knownFindings.length;
    resolvedCount = diff.resolvedCount;
  } else if (baselinePath && baselineArg !== 'auto') {
    console.log(`기준선    ${maskText(baselinePath)} 없음 — 전체 결함을 신규로 취급합니다 (--update-baseline으로 생성)`);
  }

  const exitCode = exitCodeFor(spec, findings, runs);
  const data = {
    spec, runs, events, findings, coverage: judged.coverage,
    startedAt, durationMs: Date.now() - startedAt, exitCode,
    baseline: baselinePath ? { known: knownCount, resolved: resolvedCount } : undefined,
  };
  if (reporters.includes('cli')) {
    console.log(renderCli(data));
    if (knownCount || resolvedCount) console.log(`기준선    기존 결함 ${knownCount}건 숨김 · 고쳐진 결함 ${resolvedCount}건`);
  }
  if (reporters.includes('html')) {
    const out = arg('--out') ?? 'eventproof-report.html';
    fs.writeFileSync(out, renderHtml(data));
    console.log(`리포트    ${maskText(out)}`);
  }
  if (reporters.includes('json')) {
    const out = arg('--json-out') ?? 'eventproof-result.json';
    fs.writeFileSync(out, renderJson(data));
    console.log(`JSON      ${maskText(out)}`);
  }
  if (flag('--pr-comment')) {
    const failedScenarioCount = runs.filter(
      (r) => r.infraError || findings.some((f) => f.scenarioId === r.id && f.severity !== 'info'),
    ).length;
    const body = renderPrComment({
      findings, knownCount, resolvedCount,
      scenarioCount: runs.length, failedScenarioCount,
      coverage: judged.coverage, durationMs: data.durationMs, exitCode,
      failOn: spec.policy.fail_on, artifactUrl: arg('--artifact-url'), configPath: configFile,
    });
    const result = await upsertPrComment({
      token: process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN,
      repository: process.env.GITHUB_REPOSITORY,
      prNumber: prNumberFromEnv(process.env, (p) => fs.readFileSync(p, 'utf8')),
      body,
      apiUrl: process.env.GITHUB_API_URL,
    });
    // 코멘트 실패(포크 PR 등)는 실행을 실패로 만들지 않는다 (명세 §6.4-6)
    console.log(result.status === 'skipped'
      ? `PR 코멘트 스킵: ${maskText(result.reason)}`
      : `PR 코멘트 ${result.status === 'created' ? '생성' : '갱신'} (#${result.commentId ?? '?'})`);
  }
  return exitCode;
}

main().then((code) => { process.exitCode = code; }).catch((e) => {
  if (e instanceof ConfigError) { console.error(`설정 오류(exit 2): ${maskText(e.message)}`); process.exitCode = 2; }
  else if (e instanceof InfraError) { console.error(`인프라 실패(exit 3): ${maskText(e.message)}`); process.exitCode = 3; }
  else { console.error(maskText(e instanceof Error ? e.stack ?? e.message : e)); process.exitCode = 3; }
});
