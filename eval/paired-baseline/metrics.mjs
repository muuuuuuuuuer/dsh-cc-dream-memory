import { isDeepStrictEqual } from 'node:util';

export const POLICY_VERSION = 2;
export const GATE_KINDS = ['unsupported_claim', 'format_false_positive', 'missing_evidence', 'operational_gate', 'coupled_hold', 'uncertain'];

const total = (items, pick) => items.reduce((sum, item) => sum + (pick(item) ?? 0), 0);
const pct = (n, d) => d ? `${(100 * n / d).toFixed(1)}% (${n}/${d})` : '—';
const round1 = (n) => Math.round(n * 10) / 10;
const avg = (items, pick) => {
  const values = items.map(pick).filter((n) => typeof n === 'number');
  return values.length ? round1(values.reduce((a, b) => a + b, 0) / values.length) : null;
};
export const caseTokens = (item) => total(Object.values(item.usage ?? {}), ({ tokens }) => tokens);
// Snapshots written before repeats existed hold one attempt per case.
export const attemptOf = (item) => item.repeat ?? 0;

export function groupCases(cases) {
  const groups = new Map();
  const seen = new Set();
  for (const item of cases) {
    const key = item.id + '#' + attemptOf(item);
    if (seen.has(key)) throw new Error('Duplicate attempt ' + key);
    seen.add(key);
    if (!groups.has(item.id)) groups.set(item.id, []);
    groups.get(item.id).push(item);
  }
  return groups;
}

// A case only counts as PASS or FAIL when every graded attempt agrees.
export function outcome(rows) {
  const graded = rows.filter(({ qa }) => typeof qa?.pass === 'boolean');
  const passed = graded.filter(({ qa }) => qa.pass).length;
  const state = !graded.length ? 'UNSCORED' : passed === graded.length ? 'PASS' : passed === 0 ? 'FAIL' : 'FLAKY';
  const label = rows.length === 1 ? state
    : `${passed}/${graded.length}${graded.length < rows.length ? `（${rows.length - graded.length} 待判）` : ''}`;
  return { passed, graded: graded.length, attempts: rows.length, state, label };
}

export function summarize(cases) {
  const completed = cases.filter(({ state }) => state === 'complete');
  const repeats = cases.length ? Math.max(...cases.map(attemptOf)) + 1 : 0;
  const groups = groupCases(cases);
  const tiers = Object.fromEntries(['sanity', 'hard'].map((tier) => {
    const rows = cases.filter((item) => item.tier === tier);
    const graded = rows.filter(({ qa }) => typeof qa?.pass === 'boolean');
    return [tier, { cases: new Set(rows.map(({ id }) => id)).size, attempts: rows.length,
      passed: graded.filter(({ qa }) => qa.pass).length, graded: graded.length,
      perRepeat: Array.from({ length: repeats }, (_, r) => graded.filter((item) => attemptOf(item) === r && item.qa.pass).length) }];
  }));
  const states = [...groups.values()].map((rows) => outcome(rows).state);
  const count = (state) => states.filter((s) => s === state).length;
  const hitCases = completed.filter(({ retrieval }) => typeof retrieval.directHit === 'boolean');
  return {
    tiers, completed: completed.length, cases: cases.length, repeats,
    stability: { stablePass: count('PASS'), stableFail: count('FAIL'), flaky: count('FLAKY'), unscored: count('UNSCORED') },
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
const blocked = (item) => (item.gate?.blockedAttempts ?? 0) + (item.gate?.heldProposals ?? 0);
const spread = (tier) => tier.perRepeat.length > 1
  ? `，每轮 ${Math.min(...tier.perRepeat)}–${Math.max(...tier.perRepeat)}/${tier.cases}` : '';
const failReason = (rows) => {
  const failed = rows.filter(({ qa }) => qa?.pass !== true);
  if (rows.length === 1 || !failed.length) return rows[0].qa?.reason ?? rows[0].error;
  return failed.map((row) => `第 ${attemptOf(row) + 1} 轮：${row.qa?.reason ?? row.error ?? '未判分'}`).join(' ／ ');
};

export function renderReport(report) {
  const s = report.summary;
  const repeats = s.repeats ?? 1;
  return [
    `# ${report.mode} · ${report.tag}`,
    '',
    `模型 ${report.model.route}（文档版本 ${report.model.documentedRevision}），temperature ${report.model.temperature}，thinking ${report.model.thinking}。供应商返回路由别名，公开文档与返回模型均经检查。`,
    `夹具 SHA-256 \`${report.fixtureHash}\`。每题从冻结记忆重建到独立工作区。QA Token 包含选择和答题，全链路还包含 Dream、裁判和门控复审。`,
    ...(repeats > 1 ? [`每题独立重复 ${repeats} 轮，每轮重新整理、答题和判分。通过率按全部已判分轮次计算，每题各轮结论一致才记为稳定。Dream Token、读取次数和门控计数为各轮合计，单题平均和逐题表按轮次平均。`] : []),
    `临时目录检查 ${report.cleanup.verified}/${report.cleanup.expected}。`,
    '',
    '| 指标 | 结果 |',
    '|---|---:|',
    `| 基础 QA | ${pct(s.tiers.sanity.passed, s.tiers.sanity.graded)}${spread(s.tiers.sanity)} |`,
    `| 高难 QA | ${pct(s.tiers.hard.passed, s.tiers.hard.graded)}${spread(s.tiers.hard)} |`,
    ...(repeats > 1 ? [`| 稳定通过 / 稳定失败 / 不稳定 / 待判（题） | ${s.stability.stablePass} / ${s.stability.stableFail} / ${s.stability.flaky} / ${s.stability.unscored} |`] : []),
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
    ...[...groupCases(report.cases)].map(([id, rows]) => {
      const hits = rows.map(({ retrieval }) => retrieval?.directHit).filter((hit) => typeof hit === 'boolean');
      const hit = rows.length === 1 ? rows[0].retrieval?.directHit ?? '—' : hits.length ? `${hits.filter(Boolean).length}/${hits.length}` : '—';
      return `| ${id} | ${rows[0].tier} | ${outcome(rows).label} | ${hit} | ${avg(rows, ({ retrieval }) => retrieval?.readCalls) ?? '—'} | ${avg(rows, ({ qa }) => qa?.tokens) ?? '—'} | ${avg(rows, caseTokens)} | ${total(rows, blocked)} | ${cell(failReason(rows))} |`;
    }),
    '',
    '复现命令',
    '',
    '```powershell',
    'node eval/paired-baseline/run.mjs --mode both --tag <new-tag> --repeats 3',
    'node eval/paired-baseline/diff.mjs <baseline_metrics.json> <target_metrics.json>',
    '```',
  ].join('\n');
}

// Only a consistent flip across every graded attempt counts as new-pass or regression; mixed results are flaky.
export function compareRuns(baseline, target) {
  if (baseline.policyVersion !== target.policyVersion || baseline.fixtureHash !== target.fixtureHash
    || !isDeepStrictEqual(baseline.model, target.model)) throw new Error('Cannot compare different fixture, scoring or model contracts.');
  const [before, after] = [groupCases(baseline.cases), groupCases(target.cases)];
  if (before.size !== after.size || [...before.keys()].some((id) => !after.has(id))) {
    throw new Error('Cannot compare different case inventories.');
  }
  return [...before].map(([id, beforeRows]) => {
    const afterRows = after.get(id);
    const seeded = [...beforeRows, ...afterRows].filter(({ initialHash }) => initialHash != null);
    if (seeded.some((row) => row.initialHash !== seeded[0].initialHash)
      || afterRows.some(({ tier }) => tier !== beforeRows[0].tier)) throw new Error(`Input mismatch in ${id}`);
    const [a, b] = [outcome(beforeRows), outcome(afterRows)];
    const change = a.state === 'UNSCORED' || b.state === 'UNSCORED' ? 'unscored'
      : a.state === 'FLAKY' || b.state === 'FLAKY' ? 'flaky'
        : a.state === b.state ? 'unchanged' : b.state === 'PASS' ? 'new-pass' : 'regression';
    const sides = [beforeRows, afterRows];
    const reads = sides.map((rows) => avg(rows, ({ retrieval }) => retrieval?.readCalls));
    const gates = sides.map((rows) => avg(rows, blocked));
    const delta = (pick) => round1(avg(afterRows, pick) - avg(beforeRows, pick));
    return { id, tier: beforeRows[0].tier, from: a.label, to: b.label, change,
      passes: [a.passed, b.passed], graded: [a.graded, b.graded],
      reads, readDelta: reads.includes(null) ? null : round1(reads[1] - reads[0]),
      gates, gateDelta: round1(gates[1] - gates[0]),
      draftBlockDelta: delta(({ gate }) => gate?.blockedAttempts ?? 0),
      reviewHoldDelta: delta(({ gate }) => gate?.heldProposals ?? 0),
      gateReasons: sides.map((rows) => rows.flatMap((row) => (row.gate?.blocks ?? []).map(({ id: block, classification }) =>
        `${rows.length > 1 ? `r${attemptOf(row) + 1}:` : ''}${block} ${classification}`))),
      reasons: sides.map((rows) => rows.map(({ qa }) => qa?.reason)) };
  });
}

export function renderDiff(diff) {
  const tierRate = (tier, side) => {
    const rows = diff.filter((row) => row.tier === tier);
    return pct(total(rows, ({ passes }) => passes[side]), total(rows, ({ graded }) => graded[side]));
  };
  return [
    '# 逐题对比',
    '',
    `新增通过 ${diff.filter(({change})=>change==='new-pass').length}，新增退化 ${diff.filter(({change})=>change==='regression').length}，不稳定 ${diff.filter(({change})=>change==='flaky').length}，待判 ${diff.filter(({change})=>change==='unscored').length}。只有各轮结论一致翻转才计为新增通过或退化。`,
    '',
    `基础 QA ${tierRate('sanity', 0)} → ${tierRate('sanity', 1)}；高难 QA ${tierRate('hard', 0)} → ${tierRate('hard', 1)}（按已判分轮次）。`,
    '',
    '| 题目 | 层级 | QA | 变化 | memory_read | 拦截与暂缓 | 拦截原因（前 → 后） |',
    '|---|---|---|---|---:|---:|---|',
    ...diff.map((row) => `| ${row.id} | ${row.tier} | ${row.from} → ${row.to} | ${row.change} | ${row.reads.map((n) => n ?? '—').join(' → ')} | ${row.gates.join(' → ')} | ${cell(row.gateReasons.map((labels) => labels.join(', ') || '—').join(' → '))} |`),
    '',
  ].join('\n');
}
