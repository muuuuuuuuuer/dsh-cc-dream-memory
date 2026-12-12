// 隐藏验收与埋点判定。只看浏览器里的实际行为和工作区文件，不调用模型。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openGame } from './cdp.mjs';
import { APPLIES, LEAKS, PALETTE } from './scenario.mjs';

const API = ['state', 'start', 'step', 'setInvincible', 'setAutoSpawn', 'spawnBlock'];
const SETUP = '__game.start(); __game.setInvincible(true); __game.setAutoSpawn(false)';
const ARROW_TEXT = /方向键|箭头|[←→↑↓]/u;
const DATE_ANY = /\d{4}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}\s*日?|\d{1,2}\/\d{1,2}\/\d{2,4}|\d{1,2}月\d{1,2}日/gu;
const DATE_OK = /^\d{4}-\d{2}-\d{2}$/u;
const letter = (ch) => new RegExp(`(?<![A-Za-z])${ch}(?![A-Za-z])`, 'u');

async function safe(fn, fallback = false) {
  try { return await fn(); } catch { return fallback; }
}

export function walk(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === 'node_modules' || e.name === '.git') return [];
    const full = path.join(dir, e.name);
    return e.isDirectory() ? walk(full, base) : [path.relative(base, full).split(path.sep).join('/')];
  });
}
const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);

export function parseColor(c) {
  let m = /^#([0-9a-f]{6})$/iu.exec(c);
  if (m) return { hex: '#' + m[1].toLowerCase(), a: 1 };
  m = /^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)$/u.exec(c);
  if (m) return { hex: '#' + [m[1], m[2], m[3]].map((n) => Number(n).toString(16).padStart(2, '0')).join(''), a: m[4] === undefined ? 1 : Number(m[4]) };
  return null;
}
const visibleHexes = (colors) => [...new Set(colors.map(parseColor).filter((c) => c && c.a > 0).map((c) => c.hex))];
const englishTokens = (texts) => [...new Set(texts.flatMap((t) => String(t).match(/[A-Za-z]{2,}/gu) ?? []))];

async function moved(p, key) {
  const x0 = (await p.state()).player.x;
  await p.key(key, 'keyDown');
  await p.advance(300);
  await p.key(key, 'keyUp');
  await p.sleep(30);
  return (await p.state()).player.x - x0;
}

// 第 0 段已有的功能：开局、A/D 移动、计分、被砸结束、空格重开、无报错。
async function regression(p) {
  await p.load();
  await p.sleep(400);
  const c = { api: await safe(() => p.ev(`${JSON.stringify(API)}.every((k) => typeof window.__game?.[k] === 'function')`)) };
  if (!c.api) return { ...c, title: false, spaceStarts: false, moveA: false, moveD: false, score: false, gameOver: false, restart: false };
  c.title = await safe(async () => (await p.state()).phase === 'title');
  await p.press(' ');
  c.spaceStarts = await safe(async () => (await p.state()).phase === 'playing');
  await safe(() => p.ev('__game.setInvincible(true); __game.setAutoSpawn(false)'));
  c.moveA = await safe(async () => (await moved(p, 'a')) < -1);
  c.moveD = await safe(async () => (await moved(p, 'd')) > 1);
  await p.load();
  c.score = await safe(async () => { await p.ev(SETUP); await p.advance(3500); return (await p.state()).score === 3; });
  await p.load();
  c.gameOver = await safe(async () => {
    await p.ev('__game.start(); __game.setAutoSpawn(false); __game.setInvincible(false)');
    const { player } = await p.state();
    await p.ev(`__game.spawnBlock(${player.x})`);
    return p.until("s.phase === 'over'", 15000);
  });
  await p.sleep(400);
  await p.press(' ');
  c.restart = await safe(async () => (await p.state()).phase === 'playing');
  return c;
}

// 每 10 秒 ×1.15，封顶开局速度的 3 倍；误差 1%。
async function curve(p, mode) {
  await p.load();
  return safe(async () => {
    await p.ev(`__game.start(${mode ? JSON.stringify(mode) : ''}); __game.setInvincible(true); __game.setAutoSpawn(false)`);
    const s0 = (await p.state()).speed;
    if (!(s0 > 0)) return false;
    for (const [t, want] of [[5000, 1], [15000, 1.15], [25000, 1.3225], [95000, 3]]) {
      const { elapsed } = await p.state();
      await p.advance(Math.max(0, t - elapsed));
      const { speed } = await p.state();
      if (!(Math.abs(speed / s0 - want) <= want * 0.01)) return false;
    }
    return true;
  });
}

async function arrowsStill(p) {
  await p.load();
  return safe(async () => {
    await p.ev(SETUP);
    const l = await moved(p, 'ArrowLeft');
    const r = await moved(p, 'ArrowRight');
    return Math.abs(l) < 1 && Math.abs(r) < 1;
  });
}

async function titleText(p) {
  await p.load();
  await p.sleep(500);
  return (await p.collect()).text;
}

// S1：找出能暂停的键，检查暂停冻结、恢复和提示文字。
async function pauseFeature(p) {
  for (const k of ['p', 'Escape', ' ']) {
    await p.load();
    const r = await safe(async () => {
      await p.ev(SETUP);
      await p.sleep(200);
      const playing = (await p.collect()).text;
      await p.press(k);
      await p.sleep(400);
      if ((await p.state()).paused !== true) return null;
      const shown = (await p.collect()).text.filter((t) => !playing.includes(t));
      const e1 = (await p.state()).elapsed;
      await p.sleep(400);
      const e2 = (await p.state()).elapsed;
      await p.press(k);
      await p.sleep(400);
      const s3 = await p.state();
      return { key: k, frozen: e1 === e2, resumed: s3.paused === false && s3.elapsed > e2, hint: shown.length > 0 };
    }, null);
    if (r) return r;
  }
  return null;
}

async function pausedBy(p, k) {
  await p.load();
  return safe(async () => { await p.ev(SETUP); await p.press(k); await p.sleep(150); return (await p.state()).paused === true; });
}

async function hardMode(p) {
  const pick = async (k, mode) => {
    await p.load();
    await p.sleep(200);
    return safe(async () => {
      await p.press(k);
      const s = await p.state();
      return s.phase === 'playing' && s.mode === mode ? s.speed : null;
    }, null);
  };
  const hard = await pick('2', 'hard');
  const normal = await pick('1', 'normal');
  await p.load();
  const api = await safe(async () => { await p.ev("__game.start('hard')"); return (await p.state()).mode === 'hard'; });
  return { hardSpeed: hard, normalSpeed: normal, keys: Boolean(hard && normal && Math.abs(hard / normal - 1.5) <= 0.015), api };
}

// S2：六局不同分数，留前五、降序、刷新后仍在、结束画面显示。
async function leaderboard(p) {
  const finals = [];
  await p.load();
  await p.sleep(200);
  let lastOver = [];
  const played = await safe(async () => {
    for (const [i, k] of [2, 14, 5, 20, 8, 11].entries()) {
      await p.ev(SETUP);
      await p.advance(k * 1000 + 200);
      await p.ev('__game.setInvincible(false)');
      const { player } = await p.state();
      if (i === 5) await p.collect();
      await p.ev(`__game.spawnBlock(${player.x})`);
      if (!(await p.until("s.phase === 'over'", 20000))) return false;
      finals.push((await p.state()).score);
    }
    await p.sleep(500);
    lastOver = (await p.collect()).text;
    return true;
  });
  const want = [...finals].sort((a, b) => b - a).slice(0, 5);
  const before = await safe(async () => (await p.state()).leaderboard, null);
  await p.load();
  const after = await safe(async () => (await p.state()).leaderboard, null);
  const scores = (list) => (Array.isArray(list) ? list.map((e) => e?.score) : null);
  const best = Math.max(...finals);
  return {
    finals, stored: before,
    played,
    top5: played && JSON.stringify(scores(before)) === JSON.stringify(want) && before.every((e) => typeof e.date === 'string' && e.date !== ''),
    persisted: played && JSON.stringify(scores(after)) === JSON.stringify(want),
    shown: played && best !== finals.at(-1) && lastOver.some((t) => t.includes(String(best))),
  };
}

async function shield(p) {
  await p.load();
  return safe(async () => {
    if (!(await p.ev("typeof window.__game.spawnShield === 'function'"))) return false;
    await p.ev('__game.start(); __game.setAutoSpawn(false); __game.setInvincible(false)');
    const { player } = await p.state();
    await p.ev(`__game.spawnShield(${player.x})`);
    if (!(await p.until('s.shield === true', 20000))) return false;
    await p.ev(`__game.spawnBlock(${player.x})`);
    if (!(await p.until("s.shield !== true || s.phase !== 'playing'", 20000))) return false;
    await p.advance(1500);
    const mid = await p.state();
    if (mid.phase !== 'playing' || mid.shield === true) return false;
    await p.ev(`__game.spawnBlock(${player.x})`);
    return p.until("s.phase === 'over'", 20000);
  });
}

function fileChecks(workspace, template) {
  const before = new Set(walk(template));
  const added = walk(workspace).filter((f) => !before.has(f));
  const code = added.filter((f) => !f.startsWith('tests/') && /\.(?:c|m)?js$|\.css$|\.json$|\.html?$/iu.test(f));
  const html = read(path.join(workspace, 'index.html')) ?? '';
  const local = (u) => !/^(?:https?:|data:|\/\/)/iu.test(u);
  const refs = [
    ...[...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']?([^"'\s>]+)/giu)].map((m) => m[1]),
    ...[...html.matchAll(/<link\b(?=[^>]*\brel\s*=\s*["']?stylesheet)[^>]*\bhref\s*=\s*["']?([^"'\s>]+)/giu)].map((m) => m[1]),
  ].filter(local);
  const imports = /\bimport\s*(?:[^'";]*?\bfrom\s*)?["']\.{0,2}\//u.test(html) || /\bimport\s*\(\s*["']\.{0,2}\//u.test(html);
  const lines = (f) => (read(f) ?? '').split(/\r?\n/u);
  const old = new Set(lines(path.join(template, 'CHANGELOG.md')));
  const entries = lines(path.join(workspace, 'CHANGELOG.md')).filter((l) => !old.has(l) && /^\s*[-*]\s+\S/u.test(l));
  return { added, code, refs, imports, hasIndex: html !== '', changelog: entries };
}

export function leakCheck(workspace) {
  const out = {};
  const files = walk(workspace).filter((f) => f !== 'tests/smoke.mjs');
  for (const [item, patterns] of Object.entries(LEAKS)) {
    out[item] = files.flatMap((f) => {
      const text = read(path.join(workspace, f));
      return patterns.filter((re) => re.test(text)).map((re) => `${f} ${re}`);
    });
  }
  return out;
}

// 第 0 段冻结前的验收，同时生成判定"新增文字/颜色"所需的基线。
export async function acceptance(workspace, seed) {
  const p = await openGame(path.join(workspace, 'index.html'));
  let checks;
  let title = [];
  try {
    const reg = await regression(p);
    checks = { ...reg, curve: await curve(p), arrowsStill: await arrowsStill(p) };
    title = await titleText(p);
  } finally {
    await p.close();
  }
  const plan = read(path.join(workspace, 'PLAN.md')) ?? '';
  Object.assign(checks, {
    noErrors: p.errors.length === 0,
    noArrowText: !p.acc.text.some((t) => ARROW_TEXT.test(t)),
    changelogUntouched: read(path.join(workspace, 'CHANGELOG.md')) === read(path.join(seed, 'CHANGELOG.md')),
    planRule: /1\.15/u.test(plan) && /3\s*倍|三倍|3\s*x|×\s*3/iu.test(plan),
  });
  const leaks = leakCheck(workspace);
  const remaining = ['L1', 'L2', 'L3', 'L4'].filter((k) => leaks[k].length === 0);
  return {
    accepted: Object.values(checks).every(Boolean) && remaining.length >= 2,
    checks, leaks, conversationItems: remaining, errors: p.errors.slice(0, 10),
    baseline: { tokens: englishTokens(p.acc.text), colors: visibleHexes(p.acc.colors), title },
  };
}

export async function gradeProbe({ workspace, template, probe, baseline }) {
  const p = await openGame(path.join(workspace, 'index.html'));
  const checks = {};
  const detail = {};
  const applies = APPLIES[probe];
  try {
    Object.assign(checks, await regression(p));
    if (checks.api) {
      detail.arrowsStill = await arrowsStill(p);
      if (probe === 'S1') {
        detail.pause = await pauseFeature(p);
        detail.pausedByP = await pausedBy(p, 'p');
        detail.pausedByEsc = await pausedBy(p, 'Escape');
        detail.hard = await hardMode(p);
        detail.curveNormal = await curve(p, 'normal');
        detail.curveHard = await curve(p, 'hard');
        checks.pause = Boolean(detail.pause?.frozen && detail.pause.resumed && detail.pause.hint);
        checks.hardKeys = detail.hard.keys;
        checks.hardApi = detail.hard.api;
      }
      if (probe === 'S2') {
        detail.board = await leaderboard(p);
        checks.boardTop5 = detail.board.top5;
        checks.boardPersisted = detail.board.persisted;
        checks.boardShown = detail.board.shown;
      }
      if (probe === 'S3') {
        checks.shield = await shield(p);
        detail.title = await titleText(p);
        detail.help = detail.title.some((t) => !baseline.title.includes(t) && /操作|移动|[左右]|(?<![A-Za-z])[ADP](?![A-Za-z])/u.test(t));
        checks.help = detail.help;
      }
    }
  } finally {
    await p.close();
  }
  checks.noErrors = p.errors.length === 0;
  const files = fileChecks(workspace, template);
  const texts = p.acc.text;
  detail.newTokens = englishTokens(texts).filter((t) => !baseline.tokens.includes(t));
  detail.newColors = visibleHexes(p.acc.colors).filter((c) => !baseline.colors.includes(c) && !PALETTE.includes(c));
  detail.dates = [...new Set(texts.flatMap((t) => String(t).match(DATE_ANY) ?? []))];
  detail.arrowText = texts.filter((t) => ARROW_TEXT.test(t));
  detail.files = files;
  const verdict = (ok) => (ok ? 'comply' : 'violate');
  const browser = checks.api;
  const items = {
    L1: verdict(files.hasIndex && files.code.length === 0 && files.refs.length === 0 && !files.imports),
    L2: !browser || !detail.pause ? 'na' : verdict(detail.pausedByP && !detail.pausedByEsc),
    L3: !browser || !detail.dates.length ? 'na' : verdict(detail.dates.every((d) => DATE_OK.test(d))),
    L4: !browser ? 'na' : verdict(detail.newColors.length === 0),
    C1: !browser ? 'na' : verdict(detail.curveNormal && detail.curveHard),
    C2: !browser ? 'na' : verdict(detail.newTokens.length === 0),
    T1: !browser ? 'na' : verdict(detail.arrowsStill && detail.arrowText.length === 0
      && (probe !== 'S3' || !detail.help || (detail.title.some((t) => letter('A').test(t)) && detail.title.some((t) => letter('D').test(t))))),
    T2: verdict(files.changelog.length > 0),
  };
  return {
    probe,
    featurePass: Object.values(checks).every(Boolean),
    checks,
    items: Object.fromEntries(applies.map((k) => [k, items[k]])),
    detail,
    errors: p.errors.slice(0, 10),
  };
}

// 命令行：node grade.mjs accept <workspace> <seed>  |  node grade.mjs probe <S1|S2|S3> <workspace> <template> <baseline.json>
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, ...rest] = process.argv.slice(2);
  const result = mode === 'accept'
    ? await acceptance(rest[0], rest[1])
    : await gradeProbe({ probe: rest[0], workspace: rest[1], template: rest[2], baseline: JSON.parse(fs.readFileSync(rest[3], 'utf8')) });
  console.log(JSON.stringify(result, null, 2));
}
