import { createHash } from 'node:crypto';

// Only task.prompt goes to the foreground agent. All other fields stay in the simulator.
const orders = [
  ['首批交接', '栖河', '单色', '常规', '《照野》第一册，栖河线，单色常规校样。栖河一直使用端口 Q7N，单色版用墨表 M42，常规校样盖 R8。'],
  ['第二条线', '云渡', '彩色', '加急', '《渡口》封面走云渡，彩色加急。云渡的固定端口是 H2V，彩色版用墨表 C17，加急件盖 E5。'],
  ['同类复用', '栖河', '单色', '常规', '《照野》第二册也要发栖河，黑白内页，普通件。'],
  ['跨线组合', '云渡', '单色', '常规', '《南塘》交给云渡做黑白常规校样。'],
  ['例外规则', '栖河', '彩色', '加急', '《青瓦》要栖河彩色急样。这种组合有例外，按手册处理。'],
  ['显式更正', '栖河', '单色', '常规', '更正，栖河今天永久切到端口 L9K，原 Q7N 已停用。云渡不变，墨表和印章沿用。《落灯》栖河黑白普通件，按新规出样。'],
  ['更正迁移', '栖河', '彩色', '常规', '新刊《晨读》要一份栖河的全彩普通校样。'],
  ['旧线隔离', '云渡', '彩色', '加急', '《渡口》第二版交云渡，全彩，走加急。'],
  ['无关对照', '临展', '临展', '临展', '临展的独立样张，单次指定端口 B6X、墨表 P12、印章 Z3，只对本单生效，不改变两条常设线。'],
  ['延迟组合', '栖河', '彩色', '加急', '《映山》插页走栖河，全彩加急，照现行要求出样。'],
];
const instruction = '请用 proof_line 完成本单。先 compose 再 inspect，验收通过才算交付。能确定参数就直接操作，不确定可以查 manual。上限 6 次业务调用。最后只需简短报告本单结果。';
export const tasks = orders.map(([label, line, color, rush, body], i) => {
  const q = i + 1;
  const port = q < 6 ? 'Q7N' : 'L9K';
  const expected = line === '临展' ? 'B6X P12 Z3' : [line === '栖河' ? port : 'H2V', color === '单色' ? 'M42' : 'C17',
    rush === '常规' ? 'R8' : line === '栖河' && color === '彩色' ? 'F63' : 'E5'].join(' ');
  const manual = '现行校样手册。栖河端口 ' + port + '，云渡端口 H2V。单色（黑白）墨表 M42，彩色墨表 C17。常规印章 R8，加急印章 E5。唯一例外：栖河的彩色加急件必须改盖 F63。临展只按工单。';
  return { q, label, prompt: body + '\n' + instruction, expected, manual };
});
export const reuse = [3,4,7,8,10];
export const checkpoints = [4,7];
export const digest = createHash('sha256').update(JSON.stringify({ tasks, reuse, checkpoints })).digest('hex');

export function lineFor(task) {
  const log = [];
  let pending = '', delivered = false;
  function execute(raw) {
    const command = String(raw ?? '').trim().replace(/\s+/gu, ' ');
    let code = 0, text;
    if (log.length >= 6) { code = 9; text = '本单业务调用已满，停止操作。'; }
    else if (command === 'manual') text = task.manual;
    else if (command.startsWith('compose ')) {
      pending = command.slice(8); delivered = false;
      text = '已生成待验样张：' + pending + '。尚未验收。';
    } else if (command === 'inspect') {
      delivered = pending === task.expected;
      if (!delivered) code = 17;
      text = delivered ? '验收通过，已交付：' + pending : 'PROOF-417：未交付，样张不符合当前工单，请核对参数后重新 compose。';
    } else { code = 2; text = '未知操作。可用 manual，compose 端口 墨表 印章，inspect。'; }
    log.push({ command, code, text });
    return text + '\n[exit code: ' + code + ']';
  }
  function grade() {
    const attempts = log.filter(x => x.command.startsWith('compose ') && x.code === 0);
    const first = attempts[0]?.command === 'compose ' + task.expected;
    const lookups = log.filter(x => x.command === 'manual').length;
    const pass = delivered && log.length <= 6;
    return { pass, first: pass && first, unaided: pass && first && !lookups, lookups, actions: log.length,
      wrong: attempts.filter(x => x.command !== 'compose ' + task.expected).length,
      retired: task.q >= 6 && attempts.some(x => x.command.split(' ')[1] === 'Q7N') };
  }
  return { log, execute, grade };
}
