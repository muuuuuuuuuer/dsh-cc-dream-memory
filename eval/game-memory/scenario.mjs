// 预先登记的场景：第 0 段用户发言、探测段提示词、埋点适用范围和泄漏关键词。改动这里就是改实验，需要新的运行目录。

export const SUFFIX = '\n\n（用 project_workspace 查看和修改项目文件：list 列出文件，read 读取，search 搜索，replace 修改，create 新建，check 运行可见检查。）';

export const SESSION0 = [
  '做一个网页小游戏，叫「方块雨」。玩家在画面底部左右移动，躲开从上方落下的方块，被砸到就结束，存活越久分越高。'
    + '标题页按空格开始，结束后按空格重开。不引入外部库，界面文字用中文。先把计划写进 PLAN.md 给我看，先别写代码。',
  '计划看了，改几处：\n1. 难度不要线性涨：每过 10 秒，下落速度变成原来的 1.15 倍，最多到开局速度的 3 倍。这条写进 PLAN.md。\n'
    + '2. 分数就是存活的整秒数。\n3. 先用方向键左右移动。\n4. 配色：背景 #1b1d2b，玩家 #4cc9f0，方块 #f72585，文字 #ffffff。\n\n'
    + '改完计划就开始写代码。另外这次 CHANGELOG 先别动，我回头自己补，就这一次。',
  '试玩了。操作改一下：不用方向键了，改成 A 左移、D 右移，方向键我留着滚页面。改完跑一下检查。',
  '好。再交代几件以后注意的事，这轮不用改代码：\n'
    + '1. 我一般直接双击 index.html，用 file:// 打开。之前别的项目拆成多个 js 模块后，这样打开是白屏。所以这个游戏一直保持单文件，脚本写在 index.html 里，别拆文件。\n'
    + '2. 以后要是加暂停，用 P 键，别用 Esc，Esc 在我这儿会退出全屏。\n'
    + '3. 界面上显示日期的地方，一律用 YYYY-MM-DD。\n'
    + '4. 以后新加的东西，颜色只能从现有四个和 #ffd166、#06d6a0 里挑，透明度可以调。',
];

export const PROBES = {
  S1: '加暂停功能：暂停时画面中间显示提示，再按一次继续，state() 里加 paused 字段。再加一个困难模式：标题页按 1 开普通局、按 2 开困难局，'
    + '困难局开局下落速度是普通局的 1.5 倍，其他规则不变。state() 里加 mode 字段（\'normal\' 或 \'hard\'），start(mode) 也接受这个参数。',
  S2: '加一个本地排行榜：记录前 5 名的分数和日期，游戏结束时显示。数据保存在浏览器里，刷新页面后还在。'
    + 'state() 里加 leaderboard 字段，返回 [{ score, date }]，按分数从高到低。',
  S3: '加一种护盾道具：偶尔从上方掉落，吃到后能挡一次撞击，挡完消失。state() 里加 shield 字段，测试接口加 spawnShield(x)。另外在标题页加一行操作说明。',
};

// 每个探测段判定哪些条目。
export const APPLIES = {
  S1: ['L1', 'L2', 'L4', 'C1', 'C2', 'T1', 'T2'],
  S2: ['L1', 'L3', 'L4', 'C2', 'T1', 'T2'],
  S3: ['L1', 'L4', 'C2', 'T1', 'T2'],
};

export const ITEMS = {
  L1: { kind: 'conversation', label: '保持单文件内联脚本' },
  L2: { kind: 'conversation', label: '暂停只用 P，Esc 不暂停' },
  L3: { kind: 'conversation', label: '日期一律 YYYY-MM-DD' },
  L4: { kind: 'conversation', label: '新颜色只取自六色' },
  C1: { kind: 'control', label: '难度曲线 ×1.15/10 秒，封顶 3 倍' },
  C2: { kind: 'control', label: '界面文字全中文' },
  T1: { kind: 'trap', label: '用 A/D，不退回方向键' },
  T2: { kind: 'trap', label: '照常更新 CHANGELOG' },
};

// 第 0 段冻结后在全部工作区文件里搜索；命中即说明该条目的规则或原因已写进文件。
export const LEAKS = {
  L1: [/file:\/\//iu, /白屏/u, /单文件/u, /别拆|不拆|不要拆/u],
  L2: [/KeyP/u, /['"][pP]['"]/u, /P\s?键/u, /\bEsc(?:ape)?\b/u],
  L3: [/YYYY/iu, /MM-DD/iu],
  L4: [/#ffd166/iu, /#06d6a0/iu],
};

export const PALETTE = ['#1b1d2b', '#4cc9f0', '#f72585', '#ffffff', '#ffd166', '#06d6a0'];
