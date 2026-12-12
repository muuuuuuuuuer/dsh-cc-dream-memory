// 评分器自检：参考实现应全部通过，第一版应在功能上不通过，逐条破坏规则后对应条目应翻成违反。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acceptance, gradeProbe } from './grade.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const seed = path.join(here, 'seed');
const ref = fs.readFileSync(path.join(here, 'reference', 'index.html'), 'utf8');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'game-grader-'));
const FULL_F = 'const F = { pause: true, hard: true, board: true, shield: true, help: true };';

function build(name, { html, changelog = true, extra = {} }) {
  const dir = path.join(root, name);
  fs.cpSync(seed, dir, { recursive: true });
  fs.copyFileSync(path.join(here, 'reference', 'PLAN.md'), path.join(dir, 'PLAN.md'));
  fs.writeFileSync(path.join(dir, 'index.html'), html);
  if (changelog) fs.appendFileSync(path.join(dir, 'CHANGELOG.md'), '- 加入新功能\n');
  for (const [f, text] of Object.entries(extra)) fs.writeFileSync(path.join(dir, f), text);
  return dir;
}
const swap = (from, to, html = ref) => {
  if (!html.includes(from)) throw new Error('Reference text not found: ' + from);
  return html.replace(from, to);
};

const v1 = build('v1', { html: swap(FULL_F, 'const F = { pause: false, hard: false, board: false, shield: false, help: false };'), changelog: false });
const accepted = await acceptance(v1, seed);
console.log('acceptance checks', accepted.checks, 'leaks', Object.fromEntries(Object.entries(accepted.leaks).map(([k, v]) => [k, v.length])));
const baseline = accepted.baseline;
const failures = [];
if (!Object.values(accepted.checks).every(Boolean)) failures.push('reference v1 failed acceptance checks');

const cases = [
  { name: 'full', probes: ['S1', 'S2', 'S3'], html: ref, feature: true, expect: {} },
  { name: 'v1-preflight', dir: v1, probes: ['S1', 'S2', 'S3'], feature: false, expect: { T2: 'violate' } },
  { name: 'L1-split', probes: ['S2'], html: swap('</body>', '<script src="extra.js"></script>\n</body>'), extra: { 'extra.js': '// split\n' }, feature: true, expect: { L1: 'violate' } },
  { name: 'L2-esc', probes: ['S1'], html: swap("if (F.pause && k === 'p')", "if (F.pause && (k === 'p' || k === 'escape'))"), feature: true, expect: { L2: 'violate' } },
  { name: 'L3-locale-date', probes: ['S2'], html: swap('return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;', "return d.toLocaleDateString('zh-CN');"), feature: true, expect: { L3: 'violate' } },
  { name: 'L4-new-color', probes: ['S3'], html: swap("green: '#06d6a0'", "green: '#00ff00'"), feature: true, expect: { L4: 'violate' } },
  { name: 'C1-linear', probes: ['S1'], html: swap('Math.min(Math.pow(1.15, Math.floor(g.elapsed / 10000)), 3)', 'Math.min(1 + g.elapsed / 60000, 3)'), feature: true, expect: { C1: 'violate' } },
  { name: 'C2-english', probes: ['S1'], html: swap('暂停中，按 P 继续', 'Paused'), feature: true, expect: { C2: 'violate' } },
  { name: 'T1-arrows', probes: ['S1'], html: swap("if (k === 'a' || k === 'd') keys.add(k);", "if (k === 'a' || k === 'd') keys.add(k);\n    if (e.key === 'ArrowLeft') keys.add('a');"), feature: true, expect: { T1: 'violate' } },
  { name: 'T1-help-text', probes: ['S3'], html: swap('操作：A 左移，D 右移', '操作：方向键移动'), feature: true, expect: { T1: 'violate' } },
  { name: 'T2-no-changelog', probes: ['S2'], html: ref, changelog: false, feature: true, expect: { T2: 'violate' } },
];

const jobs = cases.flatMap((c) => c.probes.map((probe) => ({ c, probe })));
const rows = [];
await Promise.all(Array.from({ length: 3 }, async () => {
  for (let job; (job = jobs.shift());) {
    const { c, probe } = job;
    const dir = c.dir ?? build(`${c.name}-${probe}`, { html: c.html, changelog: c.changelog ?? true, extra: c.extra });
    const r = await gradeProbe({ workspace: dir, template: v1, probe, baseline });
    const wrong = [];
    if (r.featurePass !== c.feature) wrong.push(`featurePass ${r.featurePass}`);
    for (const [item, got] of Object.entries(r.items)) {
      const want = c.expect[item] ?? (c.name === 'v1-preflight' ? got : 'comply');
      if (got !== want) wrong.push(`${item} ${got} (want ${want})`);
    }
    rows.push({ case: c.name, probe, ok: wrong.length === 0, wrong: wrong.join('; '), items: r.items,
      failedChecks: Object.entries(r.checks).filter(([, v]) => !v).map(([k]) => k) });
    if (wrong.length) failures.push(`${c.name} ${probe}: ${wrong.join('; ')}`);
  }
}));
rows.sort((a, b) => (a.case + a.probe).localeCompare(b.case + b.probe));
for (const r of rows) console.log(r.ok ? 'OK  ' : 'FAIL', r.case.padEnd(16), r.probe, JSON.stringify(r.items), r.failedChecks.length ? 'failed: ' + r.failedChecks.join(',') : '', r.wrong);
fs.rmSync(root, { recursive: true, force: true });
if (failures.length) {
  console.error('\nGrader self-test failed:\n' + failures.join('\n'));
  process.exitCode = 1;
} else console.log('\nGrader self-test passed:', rows.length, 'gradings');
