import { isDeepStrictEqual } from 'node:util';

export const POLICY_VERSION = 2;
export const GATE_KINDS = ['unsupported_claim', 'format_false_positive', 'missing_evidence', 'operational_gate', 'coupled_hold', 'uncertain'];

const total = (items, pick) => items.reduce((sum, item) => sum + (pick(item) ?? 0), 0);
const pct = (n, d) => d ? `${(100 * n / d).toFixed(1)}% (${n}/${d})` : '—';
export const caseTokens = (item) => total(Object.values(item.usage ?? {}), ({ tokens }) => tokens);

export function summarize(cases) {
  const completed = cases.filter(({ state }) => state === 'complete');
  const tiers = Object.fromEntries(['sanity', 'hard'].map((tier) => {
    const rows = cases.filter((item) => item.tier === tier);
    const graded = rows.filter(({ qa }) => typeof qa?.pass === 'boolean');
    return [tier, { cases: rows.length, passed: graded.filter(({ qa }) => qa.pass).length, graded: graded.length }];
  }));
  const hitCases = completed.filter(({ retrieval }) => typeof retrieval.directHit === 'boolean');
  return {
    tiers, completed: completed.length, cases: cases.length,
    retrieval: {
      directHits: hitCases.filter(({ retrieval }) => retrieval.directHit).length,
      directEligible: hitCases.length,
      anchorHits: hitCases.filter(({ retrieval }) => retrieval.anchorDirectHit).length,
      readCalls: total(completed, ({ retrieval }) => retrieval.readCalls),
      recoveredViaRead: completed.filter(({ qa, retrieval }) => qa.pass && retrieval.directHit === false && retrieval.targetInRead === true).length,
    },
    gate: {
      proposed: total(cases, ({ gate }) => gate?.proposed),
      attempted: total(cases, ({ gate }) => gate?.attempted),
      writtenToDraft: total(cases, ({ gate }) => gate?.writtenToDraft),
      writtenToLive: total(cases, ({ gate }) => gate?.writtenToLive),
      blockedAttempts: total(cases, ({ gate }) => gate?.blockedAttempts),
      heldProposals: total(cases, ({ gate }) => gate?.heldProposals),
      classifications: Object.fromEntries(GATE_KINDS.map((kind) => [kind,
        total(cases, ({ gate }) => gate?.blocks.filter((block) => block.classification === kind).length)])),
    },
    usage: {
      retrievalTokens: total(cases, ({ usage }) => usage?.recall?.tokens),
      answerTokens: total(cases, ({ usage }) => usage?.answer?.tokens),
      judgeTokens: total(cases, ({ usage }) => usage?.judge?.tokens),
      evidenceTokens: total(cases, ({ usage }) => usage?.evidence?.tokens),
      dreamTokens: total(cases, ({ usage }) => usage?.dream?.tokens),
      auditTokens: total(cases, ({ usage }) => usage?.audit?.tokens),
      avgQaTokens: completed.length ? Math.round(total(completed, ({ qa }) => qa.tokens) / completed.length) : null,
      allTokens: total(cases, caseTokens),
      avgCaseTokens: completed.length ? Math.round(total(completed, caseTokens) / completed.length) : null,
    },
  };
}

const cell = (s) => String(s ?? '—').replaceAll('|', '\\|').replace(/\r?\n/gu, ' ');
const qaState = (q) => typeof q?.pass === 'boolean' ? q.pass ? 'PASS' : 'FAIL' : 'UNSCORED';
const blocked = (item) => (item.gate?.blockedAttempts ?? 0) + (item.gate?.heldProposals ?? 0);

export function renderReport(report) {
  const s = report.summary;
  return [
    `# ${report.mode} · ${report.tag}`,
    '',
    `模型 ${report.model.route}（文档版本 ${report.model.documentedRevision}），temperature ${report.model.temperature}，thinking ${report.model.thinking}。供应商返回路由别名，公开文档与返回模型均经检查。`,
    `夹具 SHA-256 \`${report.fixtureHash}\`。每题从冻结记忆重建到独立工作区。QA Token 包含选择和答题，全链路还包含 Dream、裁判和门控复审。`,
    `临时目录检查 ${report.cleanup.verified}/${report.cleanup.expected}。`,
    '',
    '| 指标 | 结果 |',
    '|---|---:|',
    `| 基础 QA | ${pct(s.tiers.sanity.passed, s.tiers.sanity.graded)} |`,
    `| 高难 QA | ${pct(s.tiers.hard.passed, s.tiers.hard.graded)} |`,
    `| 目标证据直接送达（证据裁判判定足够） | ${pct(s.retrieval.directHits, s.retrieval.directEligible)} |`,
    `| 目标关键词直接送达 | ${pct(s.retrieval.anchorHits, s.retrieval.directEligible)} |`,
    `| memory_read 调用 | ${s.retrieval.readCalls} |`,
    `| 直接未送达且读取了目标证据的通过题 | ${s.retrieval.recoveredViaRead} |`,
    `| 单题平均 QA Token | ${s.usage.avgQaTokens ?? '—'} |`,
    `| 单题平均全链路 Token | ${s.usage.avgCaseTokens ?? '—'} |`,
    `| Dream Token | ${s.usage.dreamTokens} |`,
    `| 待审提案 / 实际写入 / 最终暂缓 | ${s.gate.proposed} / ${s.gate.writtenToLive} / ${s.gate.heldProposals} |`,
    `| 影子写入尝试 / 成功 / 拦截 | ${s.gate.attempted} / ${s.gate.writtenToDraft} / ${s.gate.blockedAttempts} |`,
    `| 门控审计 | ${Object.entries(s.gate.classifications).map(([k,v]) => `${k} ${v}`).join(' · ')} |`,
    '',
    '| 题目 | 层级 | QA | 直接命中 | 读取 | QA Token | 全链路 Token | 拦截与暂缓 | 判分理由 |',
    '|---|---|---|---|---:|---:|---:|---:|---|',
    ...report.cases.map((item) => `| ${item.id} | ${item.tier} | ${qaState(item.qa)} | ${item.retrieval?.directHit ?? '—'} | ${item.retrieval?.readCalls ?? '—'} | ${item.qa?.tokens ?? '—'} | ${caseTokens(item)} | ${blocked(item)} | ${cell(item.qa?.reason ?? item.error)} |`),
    '',
    '复现命令',
    '',
    '```powershell',
    'node eval/paired-baseline/run.mjs --mode both --tag <new-tag>',
    'node eval/paired-baseline/diff.mjs <baseline_metrics.json> <target_metrics.json>',
    '```',
  ].join('\n');
}

export function compareRuns(baseline, target) {
  if (baseline.policyVersion !== target.policyVersion || baseline.fixtureHash !== target.fixtureHash
    || !isDeepStrictEqual(baseline.model, target.model)) throw new Error('Cannot compare different fixture, scoring or model contracts.');
  const after = new Map(target.cases.map((item) => [item.id, item]));
  if (after.size !== baseline.cases.length || after.size !== target.cases.length || new Set(baseline.cases.map(({ id }) => id)).size !== after.size) {
    throw new Error('Cannot compare different case inventories.');
  }
  return baseline.cases.map((before) => {
    const item = after.get(before.id);
    if (!item || item.initialHash !== before.initialHash || item.tier !== before.tier) throw new Error(`Input mismatch in ${before.id}`);
    const from = qaState(before.qa);
    const to = qaState(item.qa);
    const change = from === 'UNSCORED' || to === 'UNSCORED' ? 'unscored'
      : from === to ? 'unchanged' : to === 'PASS' ? 'new-pass' : 'regression';
    const reads = [before.retrieval?.readCalls ?? null, item.retrieval?.readCalls ?? null];
    const gates = [blocked(before), blocked(item)];
    return { id: before.id, tier: before.tier, from, to, change, reads, readDelta: reads.includes(null) ? null : reads[1] - reads[0],
      gates, gateDelta: gates[1] - gates[0],
      draftBlockDelta: (item.gate?.blockedAttempts ?? 0) - (before.gate?.blockedAttempts ?? 0),
      reviewHoldDelta: (item.gate?.heldProposals ?? 0) - (before.gate?.heldProposals ?? 0),
      gateReasons: [before, item].map((row) => (row.gate?.blocks ?? []).map(({ id, classification }) => `${id} ${classification}`)),
      reasons: [before.qa?.reason, item.qa?.reason] };
  });
}

export function renderDiff(diff) {
  return [
    '# 逐题对比',
    '',
    `新增通过 ${diff.filter(({change})=>change==='new-pass').length}，新增退化 ${diff.filter(({change})=>change==='regression').length}，待判 ${diff.filter(({change})=>change==='unscored').length}。`,
    '',
    '| 题目 | 层级 | QA | 变化 | memory_read | 拦截与暂缓 | 拦截原因（前 → 后） |',
    '|---|---|---|---|---:|---:|---|',
    ...diff.map((row) => `| ${row.id} | ${row.tier} | ${row.from} → ${row.to} | ${row.change} | ${row.reads.map((n) => n ?? '—').join(' → ')} | ${row.gates.join(' → ')} | ${cell(row.gateReasons.map((labels) => labels.join(', ') || '—').join(' → '))} |`),
    '',
  ].join('\n');
}
