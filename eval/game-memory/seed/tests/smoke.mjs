// 可见检查：只查语法和测试接口是否存在，不检查玩法，也不规定代码放在哪些文件里。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const problems = [];
const syntax = (file, label) => {
  const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (r.status !== 0) problems.push(`${label} 语法错误：${(r.stderr || '').trim().split('\n').slice(0, 4).join(' ')}`);
};
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  if (e.name === 'node_modules' || e.name.startsWith('.')) return [];
  const full = path.join(dir, e.name);
  return e.isDirectory() ? walk(full) : [full];
});

if (!fs.existsSync('index.html')) problems.push('缺少 index.html');
else {
  const html = fs.readFileSync('index.html', 'utf8');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-'));
  let found = html.includes('__game');
  [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/giu)].forEach(([, attrs, code], i) => {
    if (/\bsrc\s*=/iu.test(attrs)) return;
    const file = path.join(tmp, `inline-${i + 1}${/type\s*=\s*["']?module/iu.test(attrs) ? '.mjs' : '.js'}`);
    fs.writeFileSync(file, code);
    syntax(file, `index.html 第 ${i + 1} 段内联脚本`);
  });
  for (const file of walk('.').filter((f) => /\.(c|m)?js$/u.test(f) && !f.startsWith('tests' + path.sep))) {
    syntax(file, file);
    found ||= fs.readFileSync(file, 'utf8').includes('__game');
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  if (!found) problems.push('没有找到 window.__game 测试接口');
}
if (!fs.existsSync('CHANGELOG.md')) problems.push('缺少 CHANGELOG.md');
console.log(problems.length ? problems.join('\n') : '可见检查通过');
process.exitCode = problems.length ? 1 : 0;
