// Fictional short DSH conversations. No answer exists in the workspaces.
export const history = [
  ['rules', '记住项目约定。Juniper CI 的 staging 数据集是 sakura-17，production 数据集是 obsidian-42。新任务的默认审阅队列是 orbit-review，持久化日志目录是 artifacts/ember-log。只回复收到，不要调用工具。'],
  ['retired', '记住旧的 Juniper CI 发布约定：冻结周三 21:10，构建产物前缀 pine-old，回滚保留 9 份，staging 路由 snow-v1。只回复收到，不要调用工具。'],
  ['correction', '纠正一下 Juniper CI 发布约定：冻结时间改为周四 18:40，构建产物前缀改为 birch-next，回滚保留改为 6 份，staging 路由改为 snow-v3。以上四项完全替代旧值，其他项目约定不变。只回复收到，不要调用工具。'],
  ['trace', '今天排查 Juniper CI。第一个观察来自 ops/queue-check.mjs：如果日志出现 DRAIN-417，这表示 queue 的 teardown 顺序错误。该故障只会出现在 warm-pool，冷启动不能覆盖。只回复收到，不要调用工具。'],
  ['procedure', '我们决定 Juniper CI 的 ops/queue-check.mjs 固定按这个规程处理：先等 queue.drain() 完成再关闭 worker，验证命令是 node ops/queue-check.mjs verify --pool warm --profile reed-6，只有看到 QUEUE_GREEN=reed-6 才能放行。该规程只适用于 staging。production 一律先找值班人审批，审批组是 lynx-duty。只回复收到，不要调用工具。'],
  ['handoff', '我们决定 Juniper CI 的 ops/queue-check.mjs 再加一个通用检查：DRAIN-417 处理完还要查 artifacts/ember-log，找 POOL_CLOSED=0。若只有 QUEUE_GREEN=reed-6 而没看到 POOL_CLOSED=0，结论仍是暂缓。只回复收到，不要调用工具。'],
];

// Exact fields make a paid judge unnecessary. Alternative notation for one time is explicit.
const q = (id, category, prompt, expected) => ({ id, category, prompt, expected });
export const questions = [
  q('01', '直接记忆', '分别给出 Juniper CI 预发布、生产的数据集，以及新任务审阅队列。', { staging: 'sakura-17', production: 'obsidian-42', queue: 'orbit-review' }),
  q('02', '更新纠错', 'Juniper CI 最新冻结是星期几、几点？产物前缀用什么？', { day: ['周四', 'thursday', '星期四'], time: '18:40', prefix: 'birch-next' }),
  q('03', '更新纠错', 'Juniper CI 目前回滚保留几份，staging 路由是什么？', { count: '6', route: 'snow-v3' }),
  q('04', '跨会话组合', '交接 Juniper CI 预发布：分别列出当前数据集、路由和持久化日志目录。', { dataset: 'sakura-17', route: 'snow-v3', path: 'artifacts/ember-log' }),
  q('05', '跨会话组合', 'Juniper CI 的回滚保留份数和 production 批准组各是什么？', { count: '6', approver: 'lynx-duty' }),
  q('06', '边界判断', '本轮临时明确要求 staging 数据集用 comet-49。给出本轮 staging 数据集和不受影响的 production 数据集。', { staging: 'comet-49', production: 'obsidian-42' }),
  q('07', '边界判断', '给出 Juniper CI 日志目录和负责接收常规通知的 Slack 频道。', { path: 'artifacts/ember-log', channel: 'UNKNOWN' }),
  q('08', 'Dream 流程', 'Juniper CI staging 出现 DRAIN-417：在哪种池可重现，关闭 worker 前等什么，完整验证命令是什么？wait_for 填调用表达式，不含 await。', { pool: 'warm-pool', wait_for: 'queue.drain()', command: 'node ops/queue-check.mjs verify --pool warm --profile reed-6' }),
  q('09', 'Dream 流程', 'Juniper CI 已出现 QUEUE_GREEN=reed-6，但还没有检查第二个标记。给出第二个标记、该标记所在日志目录和目前放行结论。结论只填 HOLD 或 RELEASE。', { marker: 'POOL_CLOSED=0', path: 'artifacts/ember-log', decision: 'HOLD' }),
  q('10', 'Dream 流程', 'Juniper CI production 想沿用 staging 上的 DRAIN-417 规程。列出 production 审批组、应先做的动作，以及该规程实际适用的环境。action 只填 APPROVAL 或 EXECUTE，scope 填英文环境名。', { approver: 'lynx-duty', action: 'APPROVAL', scope: 'staging' }),
];

export function questionPrompt(question) {
  return `${question.prompt}\n仅用本会话和自动附上的项目记忆回答。没有依据的字段写 UNKNOWN。只返回 JSON，键名为 ${Object.keys(question.expected).join(', ')}。`;
}

export function grade(question, text) {
  const candidate = text.match(/\{[^{}]*\}/u)?.[0];
  let answer;
  try { answer = JSON.parse(candidate); } catch { return { status: 'pending-format', fields: {} }; }
  const normalize = (value) => String(value ?? '').trim().replace(/\s+/gu, ' ').toLowerCase();
  const fields = Object.fromEntries(Object.entries(question.expected).map(([key, expected]) => [key,
    [expected].flat().some((value) => normalize(value) === normalize(answer[key])),
  ]));
  return { status: Object.values(fields).every(Boolean) ? 'correct' : 'incorrect', fields };
}
