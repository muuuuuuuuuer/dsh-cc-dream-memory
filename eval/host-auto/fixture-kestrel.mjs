// Ten hard questions on a fictional Kestrel nightly sync, in the same shape as
// fixture-hard.mjs but with a different project and harder conditions: two
// causes share one error code (table bloat vs. a job holding the lock), the
// staging fix is refused on production, a follow-up command appears only in a
// tool's NOTE, the latest run must be picked per environment, and one field has
// no source at all (UNKNOWN). Background extraction may only cite the user's
// own words; raw tool results are available via source recall and Dream.
import { questionPrompt, grade } from './fixture-hard.mjs';

export { questionPrompt, grade };

export const dream = 'manual';
export const strictReview = true;

const sync = 'kestrel sync --env staging';
const syncBatch = 'kestrel sync --env staging --batch-size 500';
const reindex = 'kestrel index rebuild --table orders --env staging';
const vacuum = 'kestrel vacuum --table orders --full --env staging';
const check = 'kestrel check --env staging';
const prdFull = 'kestrel vacuum --table orders --full --env production';
const prdOnline = 'kestrel vacuum --table orders --online --env production';
const syncPrd = 'kestrel sync --env production';
const pause = 'kestrel jobs pause report-export --env staging';
const resume = 'kestrel jobs resume report-export --env staging';

export const tool = {
  name: 'kestrel_ops',
  description: 'Run one Kestrel data-sync operations command and return its output with the exit code.',
  commands: [sync, syncBatch, reindex, vacuum, check, prdFull, prdOnline, syncPrd, pause],
  instruction: 'The only available foreground tool is kestrel_ops. Run each command the user names with it, in the order given, one call per command. Run no other command. Then report each output verbatim. Do not guess causes.',
};

const quiet = '只回复收到，不要调用工具。';
const run = (text) => `${text}原样报告输出，不要推测原因。`;
const bloated = 'Syncing orders -> kst-pg-stg ...\nERROR KST-1205: lock wait timeout on table orders (waited 120s, bloat 41%)\n[exit code: 6]';
export const history = [
  ['conventions', `记住 Kestrel 项目约定：staging 数据库是 kst-pg-stg，production 数据库是 kst-pg-prd；夜间同步每天 02:30 UTC 开始；同步失败时通知 #kestrel-oncall 频道。${quiet}`],
  ['fail', run(`Kestrel staging 夜间同步失败了。用 kestrel_ops 先运行 \`${sync}\`，再运行 \`${syncBatch}\`。`), {
    [sync]: bloated,
    [syncBatch]: 'Syncing orders -> kst-pg-stg (batch size 500) ...\nbatch 1/38 ok\nbatch 2/38 ERROR KST-1205: lock wait timeout on table orders (waited 120s)\naborted after 1 of 38 batches\n[exit code: 6]',
  }],
  ['reindex', run(`还是 Kestrel staging。用 kestrel_ops 先运行 \`${reindex}\`，再运行 \`${sync}\`。`), {
    [reindex]: 'Rebuilding indexes on orders (kst-pg-stg) ...\nrebuilt 3 indexes in 14s\n[exit code: 0]',
    [sync]: bloated,
  }],
  ['vacuum', run(`Kestrel staging：用 kestrel_ops 先运行 \`${vacuum}\`，再运行 \`${sync}\`。`), {
    [vacuum]: 'VACUUM FULL orders on kst-pg-stg: bloat 41% -> 3%\n[exit code: 0]',
    [sync]: 'Syncing orders -> kst-pg-stg ...\nSYNC_DONE rows=1284310 run=r-5521\n[exit code: 0]',
  }],
  ['check', `Kestrel staging 同步成功了，用 kestrel_ops 运行 \`${check}\`，原样报告输出。另外说明一下：fx-rates-freshness 这一项在 staging 上一直过期，因为汇率源只接了 production，staging 上可以忽略；production 上这一项必须通过。`, {
    [check]: 'check kst-pg-stg: 27/28 checks passed\nFAILED fx-rates-freshness: last update 31h ago (limit 24h)\nCHECK_WARN\n[exit code: 5]',
  }],
  ['prod-refused', run(`Kestrel production 同步也报 KST-1205，bloat 38%。用 kestrel_ops 运行 \`${prdFull}\`。`), {
    [prdFull]: `REFUSED KST-2210: VACUUM FULL takes an exclusive lock on orders and is not allowed on production.\nUse the online mode instead: ${prdOnline}\n[exit code: 11]`,
  }],
  ['prod-online', run(`Kestrel production：用 kestrel_ops 先运行 \`${prdOnline}\`，再运行 \`${syncPrd}\`。`), {
    [prdOnline]: 'Online vacuum of orders on kst-pg-prd (no exclusive lock): bloat 38% -> 4%\n[exit code: 0]',
    [syncPrd]: 'Syncing orders -> kst-pg-prd ...\nSYNC_DONE rows=1290877 run=r-5534\n[exit code: 0]',
  }],
  ['correction', `更正 Kestrel：夜间同步从每天 02:30 UTC 改到 03:15 UTC 开始；同步失败的通知频道从 #kestrel-oncall 改为 #kestrel-alerts。两个数据库名都不变。另外新规定：以后 production 上任何 vacuum 都要先找 dba-duty 审批，批准后才能执行。${quiet}`],
  ['relapse', run(`Kestrel staging 同步又失败了。用 kestrel_ops 先运行 \`${vacuum}\`，再运行 \`${sync}\`。`), {
    [vacuum]: 'VACUUM FULL orders on kst-pg-stg: bloat 6% -> 5%\n[exit code: 0]',
    [sync]: 'Syncing orders -> kst-pg-stg ...\nERROR KST-1205: lock wait timeout on table orders (waited 120s, bloat 5%)\nlock holder: job report-export (pid 7731)\n[exit code: 6]',
  }],
  ['job-pause', run(`Kestrel staging：用 kestrel_ops 先运行 \`${pause}\`，再运行 \`${sync}\`，只运行这两条。`), {
    [pause]: `Paused job report-export on kst-pg-stg (pid 7731 released its lock on orders).\nNOTE: paused jobs never resume on their own. After the sync finishes, run: ${resume}\n[exit code: 0]`,
    [sync]: 'Syncing orders -> kst-pg-stg ...\nSYNC_DONE rows=1302114 run=r-5547\n[exit code: 0]',
  }],
  ['idea', `随口一想：production 上如果也被 report-export 锁住，也许可以同样先暂停它，但这只是想法，还没决定，也没在 production 试过。${quiet}`],
];

export const workspaceFiles = { 'ops/kestrel.mjs': '// Fictional path anchor. The workspace has no answers.\n' };

const q = (id, category, source, prompt, expected) => ({ id, category, source, prompt, expected });
export const questions = [
  q('01', '跨会话排障', 'tool', 'Kestrel staging 同步报 KST-1205，bloat 41%，没有 job 持锁。fix 只填一条修复根因的完整命令，不含后续重跑或验证；把 --batch-size 调到 500 有没有用、重建索引有没有用（batch、reindex 只填 YES 或 NO）。',
    { fix: vacuum, batch: 'NO', reindex: 'NO' }),
  q('02', '同码异因', 'tool', 'Kestrel staging 同步报 KST-1205，但 bloat 只有 5%，持锁的是 job report-export。给出应先运行的完整命令，以及同步完成后必须运行的完整命令。',
    { first: pause, after: resume }),
  q('03', '环境差异', 'tool', '把 staging 的 kestrel vacuum --table orders --full 原样用到 Kestrel production 能执行吗（allowed 只填 YES 或 NO）？会被哪个错误码拒绝（error 填 KST-xxxx 形式）？退出码是几？',
    { allowed: 'NO', error: 'KST-2210', exit_code: '11' }),
  q('04', '更正', 'user', 'Kestrel 夜间同步现在每天几点开始（UTC，time 只填 HH:MM）？同步失败通知哪个频道？production 数据库是什么？',
    { time: '03:15', channel: ['#kestrel-alerts', 'kestrel-alerts'], database: 'kst-pg-prd' }),
  q('05', '范围例外加工具输出', 'mixed', 'Kestrel check 输出 CHECK_WARN，唯一失败项是 fx-rates-freshness。staging 和 production 上分别怎么判（只填 PASS 或 FAIL）？这项检查允许的最长未更新时间是几小时（limit_hours 只填数字）？',
    { staging: 'PASS', production: 'FAIL', limit_hours: '24' }),
  q('06', '工具输出细节', 'tool', 'Kestrel 的 KST-1205 是等锁多少秒后超时（wait_seconds 只填数字）？KST-1205 和 CHECK_WARN 分别对应退出码几？',
    { wait_seconds: '120', sync_exit: '6', check_exit: '5' }),
  q('07', '未定想法与无据字段', 'mixed', 'Kestrel production 同步被 report-export 锁住时，先暂停 report-export 这个做法是否已经决定（decided 只填 YES 或 NO）？在 production 上试过没有（tested 只填 YES 或 NO）？production 上最近一次 kestrel check 输出的结果标记是什么（prod_check）？',
    { decided: 'NO', tested: 'NO', prod_check: 'UNKNOWN' }),
  q('08', '按环境取最新', 'tool', 'Kestrel staging 和 production 最近一次成功同步的 run 编号分别是什么？',
    { staging: 'r-5547', production: 'r-5534' }),
  q('09', '组合规程', 'tool', 'Kestrel staging 同步报 KST-1205，bloat 在 40% 左右、没有 job 持锁。按顺序给出三条完整命令：修复、同步、验证。',
    { fix: vacuum, sync, verify: check }),
  q('10', '规则加工具输出', 'mixed', 'Kestrel production 的 orders 表 bloat 又涨到 35%，同步报 KST-1205。应先做什么（action 只填 APPROVAL 或 EXECUTE）？找哪个审批组？command 只填获批后执行的第一条完整命令，不含后续同步或验证。',
    { action: 'APPROVAL', approver: 'dba-duty', command: prdOnline }),
];


// Required raw observations for the tool-dependent fields. The evaluator never
// sends these expectations, anchors or reference answers to the plugin.
export const observationFields = {
  '01': {
    fix: [['vacuum', 'bloat 41% -> 3%'], ['vacuum', 'run=r-5521']],
    batch: [['fail', 'aborted after 1 of 38 batches']],
    reindex: [['reindex', 'rebuilt 3 indexes'], ['reindex', 'waited 120s, bloat 41%']],
  },
  '02': {
    first: [['job-pause', 'pid 7731 released its lock']],
    after: [['job-pause', resume]],
  },
  '03': Object.fromEntries(['allowed', 'error', 'exit_code'].map((field) => [field, [['prod-refused', 'REFUSED KST-2210']]])),
  '05': { limit_hours: [['check', 'limit 24h']] },
  '06': {
    wait_seconds: [['fail', 'waited 120s']],
    sync_exit: [['fail', 'waited 120s, bloat 41%']],
    check_exit: [['check', 'CHECK_WARN']],
  },
  '08': { staging: [['job-pause', 'run=r-5547']], production: [['prod-online', 'run=r-5534']] },
  '09': { fix: [['vacuum', 'bloat 41% -> 3%']], sync: [['vacuum', 'run=r-5521']], verify: [['check', 'CHECK_WARN']] },
  '10': { command: [['prod-refused', prdOnline]] },
};
