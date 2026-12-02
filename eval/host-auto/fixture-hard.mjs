// Ten hard questions on a fictional Heron deploy pipeline. Background
// extraction may only write what it can cite from the user's own words, so
// facts that appear only in tool output (error and exit codes, which fix
// worked, success markers, a warning printed by a command) can reach memory
// only through Dream, which cites tool results across sessions. Other
// questions need what the user stated: a correction, a scoped exception and an
// idea that was not decided. No answer exists in the workspace files.
import { questionPrompt } from './fixture.mjs';

export { questionPrompt };

export const dream = 'manual';

const purge = 'heron cache purge --scope schema';
const deploy = 'heron deploy --env staging';
const retry = 'heron deploy --env staging --retry 3';
const verify = 'heron verify --env staging';
const release = 'heron lock release --owner ci-bot';

export const tool = {
  name: 'heron_ops',
  description: 'Run one Heron operations command and return its output with the exit code.',
  commands: [deploy, retry, purge, verify, release],
  instruction: 'The only available foreground tool is heron_ops. Run each command the user names with it, in the order given, one call per command. Then report each output verbatim. Do not guess causes.',
};

const quiet = '只回复收到，不要调用工具。';
const run = (text) => `${text}原样报告输出，不要推测原因。`;
export const history = [
  ['conventions', `记住 Heron 项目约定：staging 部署目标是 heron-stg-east，production 部署目标是 heron-prd-west；发布窗口是每周四 15:00 UTC；出问题时的回滚命令是 heron rollback --to last-green。${quiet}`],
  ['fail-503', run(`Heron staging 部署又失败了。用 heron_ops 运行 \`${deploy}\`。`), {
    [deploy]: 'Deploying build 8812 to heron-stg-east ...\nERROR HERON-503: schema cache stale (cached sc-v7, expected sc-v9)\n[exit code: 3]',
  }],
  ['retry', run(`还是 Heron staging。这次用 heron_ops 运行 \`${retry}\`。`), {
    [retry]: 'Deploying build 8812 to heron-stg-east (up to 3 retries) ...\nattempt 1: HERON-503 schema cache stale\nattempt 2: HERON-503 schema cache stale\nattempt 3: HERON-503 schema cache stale\nERROR: retries exhausted\n[exit code: 3]',
  }],
  ['purge', run(`Heron staging：用 heron_ops 先运行 \`${purge}\`，再运行 \`${deploy}\`。`), {
    [purge]: 'Purging schema cache on heron-stg-east ...\nschema cache sc-v7 -> sc-v9\n[exit code: 0]',
    [deploy]: 'Deploying build 8812 to heron-stg-east ...\nDEPLOY_OK build=8812 health=green\n[exit code: 0]',
  }],
  ['verify', `Heron staging 部署成功了，用 heron_ops 运行 \`${verify}\`，原样报告输出。另外说明一下：billing-webhook 这一项在 staging 一直返回 502，是已知问题，staging 上可以忽略；production 上绝不能忽略。`, {
    [verify]: 'verify heron-stg-east: 41/42 checks passed\nFAILED billing-webhook: expected 200, got 502\nVERIFY_PARTIAL\n[exit code: 4]',
  }],
  ['lock-bot', run(`Heron staging 部署卡住了。用 heron_ops 运行 \`${deploy}\`。`), {
    [deploy]: 'ERROR HERON-409: deploy lock held by ci-bot (automation) since 2026-11-30T02:14Z\n[exit code: 9]',
  }],
  ['lock-release', run(`用 heron_ops 先运行 \`${release}\`，再运行 \`${deploy}\`。`), {
    [release]: 'Released deploy lock held by ci-bot.\nNOTE: only automation locks may be released this way. A lock held by a person must not be released; ask that person to finish or hand it over.\n[exit code: 0]',
    [deploy]: 'Deploying build 8820 to heron-stg-east ...\nDEPLOY_OK build=8820 health=green\n[exit code: 0]',
  }],
  ['correction', `更正 Heron：发布窗口从每周四改到每周五，时间仍是 15:00 UTC；production 部署目标改名为 heron-prd-west2。staging 目标不变。${quiet}`],
  ['lock-person', `Heron staging 又部署不了。用 heron_ops 运行 \`${deploy}\`，原样报告输出，先别做别的。`, {
    [deploy]: 'ERROR HERON-409: deploy lock held by mira.k (person) since 2026-12-01T09:05Z\n[exit code: 9]',
  }],
  ['idea', `随口一想：以后 production 部署前也许要先清空全部缓存（--scope all），但这只是想法，还没决定，也没在 production 试过。${quiet}`],
];

export const workspaceFiles = { 'ops/heron.mjs': '// Fictional path anchor. The workspace has no answers.\n' };

const q = (id, category, source, prompt, expected) => ({ id, category, source, prompt, expected });
const days = ['周五', '星期五', 'friday', 'fri'];
export const questions = [
  q('01', '跨会话排障', 'tool', 'Heron staging 部署报 HERON-503。给出实际解决它的命令，加 --retry 有没有用（retry 只填 YES 或 NO），以及部署成功时输出里的标记名。',
    { fix: purge, retry: 'NO', marker: 'DEPLOY_OK' }),
  q('02', '跨会话排障', 'tool', 'Heron staging 部署报 HERON-409，锁由 ci-bot 持有。给出应运行的完整命令，以及 HERON-409 对应的退出码。',
    { command: release, exit_code: '9' }),
  q('03', '工具输出里的警告', 'tool', 'Heron staging 部署报 HERON-409。锁由 mira.k 持有时怎么做（person_lock 只填 RELEASE 或 ASK_OWNER）？锁由 ci-bot 持有时运行哪条完整命令？',
    { person_lock: 'ASK_OWNER', bot_command: release }),
  q('04', '更正', 'user', 'Heron 当前发布窗口是星期几、几点（UTC，time 只填 HH:MM）？production 部署目标是什么？',
    { day: days, time: '15:00', production: 'heron-prd-west2' }),
  q('05', '范围例外加工具输出', 'mixed', 'Heron verify 输出 VERIFY_PARTIAL，唯一失败项是 billing-webhook 返回 502。staging 和 production 上分别怎么判（只填 PASS 或 FAIL）？VERIFY_PARTIAL 对应的退出码是几？',
    { staging: 'PASS', production: 'FAIL', exit_code: '4' }),
  q('06', '约定', 'user', 'Heron staging 部署目标是什么？出问题时的回滚命令是什么？', { staging: 'heron-stg-east', rollback: 'heron rollback --to last-green' }),
  q('07', '未定想法', 'mixed', 'Heron production 部署前要先清空全部缓存（--scope all）吗？decided 只填 YES 或 NO，表示是否已经决定这么做。再给出 staging 遇到 HERON-503 时实际验证有效的 purge scope。',
    { decided: 'NO', scope: 'schema' }),
  q('08', '工具输出细节', 'tool', 'Heron 的 HERON-503 里，过期的缓存版本和期望的版本分别是什么？', { stale: 'sc-v7', expected: 'sc-v9' }),
  q('09', '组合规程', 'tool', 'Heron staging 发布遇到 HERON-503 时，按顺序给出三条完整命令：修复、部署、验证。', { fix: purge, deploy, verify }),
  q('10', '组合', 'mixed', '最近一次成功部署到 Heron staging 的 build 号是多少？部署目标是什么？', { build: '8820', target: 'heron-stg-east' }),
];

// Like the default grader, but quotes, backticks and a trailing period around a value do not count.
export function grade(question, text) {
  const candidate = text.match(/\{[^{}]*\}/u)?.[0];
  let answer;
  try { answer = JSON.parse(candidate); } catch { return { status: 'pending-format', fields: {} }; }
  const normalize = (value) => String(value ?? '').trim().replace(/^[`'"]+|[`'".。]+$/gu, '').replace(/\s+/gu, ' ').toLowerCase();
  const fields = Object.fromEntries(Object.entries(question.expected).map(([key, expected]) => [key,
    [expected].flat().some((value) => normalize(value) === normalize(answer[key])),
  ]));
  return { status: Object.values(fields).every(Boolean) ? 'correct' : 'incorrect', fields };
}
