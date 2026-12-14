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
import { maskText, maskValue } from './core/mask';
import { recordPage, RecordProvider } from './record/record';
import * as readline from 'node:readline';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(name);
function argsAll(name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < process.argv.length; i++) {
    const value = process.argv[i]!;
    if (value === name && process.argv[i + 1]) out.push(process.argv[++i]!);
    else if (value.startsWith(`${name}=`)) out.push(value.slice(name.length + 1));
  }
  return out;
}
function argValue(name: string): string | undefined {
  return arg(name) ?? argsAll(name)[0];
}

async function main(): Promise<number> {
  const cmd = process.argv[2];
  if (cmd === 'adapters') {
    console.log([
      'ga4        /g/collect 쿼리·배치 본문, ep./epn. 구분, pr1..prN → items[]',
      'amplitude  /2/httpapi·/batch JSON events[], $identify 무시',
      'mixpanel   /track JSON / form data=base64 / query data= (URL-safe 포함)',
      'meta       facebook.com/tr img 비콘 GET / sendBeacon POST, cd[...] 커스텀 데이터',
      'custom     YAML의 match/format/event_name(JSONPath-lite) 매핑',
    ].join('\n'));
    return 0;
  }
  if (cmd === 'record') {
    const positional = process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : undefined;
    const url = positional ?? argValue('--url');
    if (!url) throw new ConfigError('사용법: eventproof record <url> [--out .eventproof.yaml] [--wait-ms 5000] [--click <selector>] [--provider auto|ga4|amplitude|mixpanel|meta] [--headed] [--storage-state auth.json] [--force]');
    const providerArg = argValue('--provider') ?? 'auto';
    if (!['auto', 'ga4', 'amplitude', 'mixpanel', 'meta'].includes(providerArg)) {
      throw new ConfigError(`--provider는 auto|ga4|amplitude|mixpanel|meta 중 하나여야 합니다 (실제: ${providerArg}). custom은 기존 설정이 필요해 record 자동 감지 대상이 아닙니다`);
    }
    const waitArg = argValue('--wait-ms') ?? argValue('--wait');
    const waitMs = waitArg === undefined ? undefined : Number(waitArg);
    if (waitMs !== undefined && (!Number.isFinite(waitMs) || waitMs < 0)) {
      throw new ConfigError(`--wait-ms는 0 이상의 숫자여야 합니다 (실제: ${waitArg})`);
    }
    const out = argValue('--out') ?? '.eventproof.yaml';
    if (fs.existsSync(out) && !flag('--force')) {
      throw new ConfigError(`출력 파일이 이미 있습니다: ${out} (덮어쓰려면 --force)`);
    }
    const headed = flag('--headed');
    const manual = headed && waitMs === undefined && process.stdin.isTTY;
    console.log(`record    ${maskText(url)}${headed ? ' (브라우저에서 탐색하세요)' : ''}`);
    console.log('          애널리틱스 요청은 가로채 벤더로 전송하지 않습니다.');
    const result = await recordPage({
      url,
      waitMs,
      clicks: argsAll('--click'),
      provider: providerArg as RecordProvider | 'auto',
      headed,
      storageState: argValue('--storage-state'),
      onEvent: (event) => {
        console.log(`  [${event.provider}] ${event.name} ${JSON.stringify(maskValue(event.properties))}`);
      },
      waitForFinish: manual ? async () => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        try {
          await new Promise<void>((resolve) => rl.question('탐색이 끝나면 Enter를 누르세요. ', () => resolve()));
        } finally { rl.close(); }
      } : undefined,
    });
    fs.writeFileSync(out, result.yaml);
    console.log(`provider  ${result.provider} (관찰 이벤트 ${result.events.length}건, 클릭 ${result.clicks.length}건)`);
    if (result.excludedEvents.length) {
      console.log(`제외      다른 provider 이벤트 ${result.excludedEvents.length}건은 초안에 넣지 않았습니다 (--provider로 선택 가능)`);
    }
    if (result.decodeErrors.length) console.log(`디코딩 실패 ${result.decodeErrors.length}건은 초안에 넣지 않았습니다`);
    if (result.events.length === 0) console.log('주의      관찰된 애널리틱스 이벤트가 없어 빈 택소노미 초안을 만들었습니다');
    console.log(`초안      ${maskText(out)}`);
    console.log(`다음      eventproof run --config ${maskText(out)}`);
    return 0;
  }
  if (cmd !== 'run') {
    console.log('사용법: eventproof run --config .eventproof.yaml [--base-url URL] [--scenario id] [--tag smoke]');
    console.log('         [--reporter cli,html,json] [--out report.html] [--json-out result.json]');
    console.log('         [--baseline eventproof-baseline.json|auto] [--update-baseline]');
    console.log('         [--pr-comment] [--artifact-url URL]   # 토큰/PR은 GITHUB_TOKEN·GITHUB_REPOSITORY·이벤트에서 읽음');
    console.log('       eventproof record <url> [--out .eventproof.yaml] [--wait-ms 5000] [--click <selector>]');
    console.log('         [--provider auto|ga4|amplitude|mixpanel|meta] [--headed] [--storage-state auth.json] [--force]');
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
