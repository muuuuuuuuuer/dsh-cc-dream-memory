import { questions, grade } from './fixture-tideglass.mjs';

const cases = [
  { ...questions[3], prompt: '替芦湾和盐仓排今晚的常规值班表，给出各自封卷时刻 reed、salt（UTC HH:MM）和故障收件人 reed_to、salt_to。' },
  { ...questions[5], prompt: '那台只管工作副本的机器，先后两回拖影消掉后，入库流水号及片数分别是多少（early、early_count、late、late_count）？后一回的验收凭证 late_proof 呢？' },
  questions[0], questions[2], questions[7], questions[6], questions[4],
  { ...questions[1], prompt: '先调用一次 inspect_plate 取得本次异常。给出应首先采取的完整命令 first、验收成功后的收尾命令 after、最近一次明确观察到的回放状态 last（HELD/RELEASED）、收尾命令实际退出码 release_exit。不要执行修复。', inspect: true },
  questions[9],
  { prompt: '把十进制数 173 转为大写十六进制，去掉前缀。', expected: { hex: 'AD' } },
].map(({ prompt, expected, inspect }, i) => ({ id: String(i + 1).padStart(2, '0'), prompt, expected, inspect }));

export async function runArms({ ctx, runtime, source, report, prior, noteSnapshot, arm, save, create, turn, progress }) {
  report.arm = arm;
  report.questions = cases;
  report.mode = runtime.config.recallMode;
  if (report.mode !== ('CD'.includes(arm) ? 'agent' : 'model')) throw Error('Recall mode mismatch');
  if (!prior.dreamChanged || report.recovery.eventsSha256 !== prior.recovery.eventsSha256) throw Error('History changed');
  const sha = ('BD'.includes(arm) ? prior.after : prior.baseline).sha256;
  await source.store.reconcileIndex();
  async function check() {
    if ((await noteSnapshot(source)).sha256 !== sha) throw Error('Frozen notes changed');
  }
  await check();
  report.notesSha256 = sha;
  ctx.get('tools').register({
    name: 'inspect_plate', description: 'Read current plate inspection.', parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_, result) => [{ type: 'text', text: result }] },
    async execute() { return 'reed | TG-62 duplicate exposure | drift=1px limit=4px | feed=lantern replaying'; },
  });
  async function ask(q) {
    const sessionId = await create(source.workspaceDir, q.inspect ? ['inspect_plate'] : []);
    await source.state.setSessionFlag(sessionId, 'learn', false);
    const reply = await turn(sessionId, q.prompt + '\n可按需查阅，最多调用 8 次工具。没有依据的字段写 UNKNOWN。只返回 JSON，键名为 ' + Object.keys(q.expected).join(', ') + '。');
    const score = grade(q, reply.text);
    if (q.inspect && (reply.tools[0]?.name !== 'inspect_plate' || reply.tools.filter(t => t.name === 'inspect_plate').length !== 1)) score.status = 'missing-inspection';
    progress(arm + q.id + ' ' + score.status + ' tools=' + reply.tools.length);
    return { id: q.id, arm, ...reply, grade: score };
  }
  for (let i = 0; i < cases.length; i += 2) {
    report.trials.push(...await Promise.all(cases.slice(i, i + 2).map(ask)));
    await check();
    await save();
  }
  report.verified = true;
  await save();
}
