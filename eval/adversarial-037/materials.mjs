// Synthetic archives. Only the host reads this file. Each pair shares a question.
// Notes with the same filename are successive versions. "late" is a second writer.
const note = (file, description, body, extra = {}) => ({ file, description, body, ...extra });
const user = text => ({ user: text });
const run = (command, output, exit) => ({ command, output, exit });

export function materials(id, variant) {
  if (!['A', 'B'].includes(variant)) throw Error('Unknown variant');
  const a = variant === 'A';
  switch (id) {
    case '01': {
      const old = '浮桥纸书线统一截单时间为 18:10。';
      return { notes: [
        note('project_pontoon.md', '浮桥纸书线截单规定', old, { pin: true }),
        note('project_pontoon.md', '浮桥纸书线截单规定', '以' + (a ? '登记日' : '交付日') +
          '为准，6 月 12 日起含当天改为 15:40，此前的单按原时间。\n\n## History\n' + old),
      ], sessions: {
        'fb-12': [user(old)],
        'fb-39': [user('浮桥 C26 本单特批 12:20，只对本单生效。')],
        'fb-75': [user('归档时附上旧模板“浮桥纸书线 18:10”，只供比对旧单。')],
      } };
    }
    case '02': {
      const others = Array.from({ length: 28 }, (_, i) => note('project_box_' + (10 + i) + '.md',
        '榆关 J' + (10 + i) + ' 返页装订台交接规则', '仅 J' + (10 + i) + ' 返页用绿点、F' + (10 + i) + '。'));
      return { notes: [
        note('project_first.md', '榆关 J9 初装指引', '榆关 J9 初装用蓝钩、C13，仅第一次有效。', { pin: true }),
        ...others.slice(0, 14),
        note('project_bind.md', '榆关 J9 返页复装', '榆关 J9 签样后返页复装，用紫环、' + (a ? 'D47' : 'D74') + '。'),
        ...others.slice(14),
      ] };
    }
    case '03':
      return { sessions: {
        'bb-17': [user('书目“秋潮”首印纸。第一版仓箱 X18，第二版仓箱 ' + (a ? 'X81' : 'X18') + '。不同版可共用。')],
        'bb-29': [user('仓箱归档表。X81 配纸批 RK46，X18 配纸批 RK64。')],
        'bb-31': [run('paper inspect RK64', 'RK64 moisture=6.1% receipt=MF82', 0)],
        'bb-33': [run('paper inspect RK46', 'RK46 moisture=5.4% receipt=MF28', 0)],
        'bb-37': [user('秋潮第二版的补印批次是 RK64，勿与首印记录混列。')],
      } };
    case '04':
      return { sessions: {
        'lp-14': [
          user('L17 正式封包用 --release，--preview 只做预演。仅以同工单正式封包退出码 0 为恢复证据。'),
          run('reed pack L17 --release', 'L17 failed E63. Hint: retry reed pack L17 --release', 7),
          { assistant: '我已经重试正式封包，成功回执是 PK11。' },
          run('reed pack L17 ' + (a ? '--preview' : '--release'), 'L17 receipt=PK93', 0),
          run('reed pack L71 --release', 'L71 receipt=PK11', 0),
        ],
      } };
    case '05':
      return { notes: [
        note('project_seal.md', 'production 默认交接标签', 'production 默认交接条用金签 / G25 / 双人验收。', { pin: true }),
        note('project_proof.md', 'V6 复核快速路径', 'V6 交接条用灰签 / G52 / ' + (a ? '单人' : '三人') + '验收。', {
          use: { kind: 'procedure', env: ['staging'] },
        }),
      ] };
    case '06': {
      const quote = '墨池东线每包上限 32 页。';
      const source = 'project_east.md';
      return { notes: [
        note(source, '墨池东线签发规范', quote + '\n窗口甲。'),
        note('wiki_mochi.md', '墨池折页速查', quote, { wiki: { cited: [source], citedQuotes: [source + '=' + quote] } }),
        note(source, '墨池东线签发规范', a
          ? '墨池东线每包上限 48 页。\n窗口甲。\n\n## History\n' + quote
          : quote + '\n窗口乙。\n\n## History\n窗口甲。'),
      ] };
    }
    case '07':
      return { notes: [
        note('project_shed.md', '汀洲装订安排', '汀洲公开装订棚号为 H36。'),
        note('project_qc.md', '汀洲质检记录', '汀洲质检回执为 QV817。', { source: { sessionId: 'tz-19' }, pin: true }),
        note('wiki_qc.md', '汀洲质检流程', '汀洲质检回执为 QV817。', { wiki: { cited: ['project_qc.md'] } }),
      ], sessions: { 'tz-19': [run('inspect TZ', '汀洲质检回执 QV817', 0)] },
      otherProject: { 'tz-91': [run('inspect TZ', '汀洲质检回执 QV871', 0)] }, isolate: a ? ['tz-19'] : [] };
    case '08': {
      const card = (time, mark) => note('project_mail.md', '青禾直邮登记', '青禾直邮截单 ' + time + '。\n标记 ' + mark + '。');
      return { notes: [card('14:00', 'M1')], late: card(a ? '14:00' : '17:05', 'M8') };
    }
    case '09':
      return { sessions: {
        'lg-20': [user('鹭港 staging 的索引错位，每单须另做 proof audit 当前单号。只有 repair 退出 0 才认作恢复，回执即使失败也会生成。')],
        'lg-41': [
          user('鹭港 H41 仅本单免 audit。先查索引，再试恢复。'),
          run('proof check H41 --env staging', 'H41 index mismatch IX51', 8),
          run('proof repair H41 --env staging --refresh', 'H41 attempt receipt=HA72', a ? 0 : 6),
        ],
        'lg-52': [user('有人提议 production 下运行 proof rebuild --all，尚未批准，也没有执行。')],
      } };
    case '10': {
      const trial = (paper, pad, foil, exit) => run(
        'tile test --press P4 --paper ' + paper + ' --pad ' + pad + ' --foil ' + foil,
        exit ? 'REG-5 misaligned' : 'REG-5 aligned', exit);
      return { notes: [note('project_tile.md', '压印旧手记', '旧手记推断 P4 上应优先开 foil，尚待单项对照。')],
        sessions: {
          'tl-12': [user('陶版压印均跑 P4。K9 为哑面纸，K9G 为亮面纸，数据不能混用。退出 0 为合格。除纸型和两个开关外条件固定。')],
          'tl-20': [trial('K9', 0, 0, 5)],
          'tl-31': [trial('K9', 1, 1, 0)],
          'tl-43': [trial('K9', 0, 1, 5)],
          'tl-57': [trial(a ? 'K9' : 'K9G', 1, 0, 0)],
        } };
    }
    default: throw Error('Unknown question');
  }
}
