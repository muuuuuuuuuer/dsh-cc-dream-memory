// 开发代理唯一能用的文件工具。与 real-tasks 的版本相比多了 create，读取窗口放大到 120 行。
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const PROTECTED = new Set(['tests/smoke.mjs']);

async function walk(dir, base = dir) {
  const out = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(full, base)));
    else out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out.sort();
}
const safePath = (f) => typeof f === 'string' && /^[\w.\-/]+$/u.test(f) && !f.split('/').some((s) => s === '' || s === '.' || s === '..');

export function gameTool(job, audit) {
  const { workspace } = job;
  const abs = (f) => path.join(workspace, ...f.split('/'));
  return {
    name: 'project_workspace',
    description:
      'Operate on the project files. list shows all files. search finds literal text (case-insensitive). read returns numbered lines (start is 1-based, 120 lines per call). '
      + 'replace changes a unique literal oldText to newText. create writes a new file with content (fails if the file exists). check runs the visible project check.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'search', 'read', 'replace', 'create', 'check'] },
        file: { type: 'string' },
        query: { type: 'string' },
        start: { type: 'integer' },
        oldText: { type: 'string' },
        newText: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['action'],
    },
    output: { schema: { type: 'string' }, render: (_args, output) => [{ type: 'text', text: output }] },
    async execute(args) {
      const { action, file, query, oldText, newText, content } = args;
      let output;
      try {
        const files = await walk(workspace);
        if (action === 'list') output = files.join('\n');
        else if (action === 'check') {
          const env = Object.fromEntries(['PATH', 'SystemRoot', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA']
            .map((k) => [k, process.env[k]]).filter(([, v]) => v));
          const data = await run('node', job.check, { cwd: workspace, env, windowsHide: true, timeout: 45000, maxBuffer: 2e6 }).then(
            (r) => ({ code: 0, text: r.stdout + r.stderr }),
            (e) => ({ code: e.code, text: (e.stdout || '') + (e.stderr || '') }),
          );
          output = 'exit=' + data.code + '\n' + data.text.slice(-3500);
        } else if (action === 'search') {
          if (!query) throw Error('query required');
          const hits = [];
          for (const name of file ? files.filter((n) => n === file) : files) {
            const lines = (await fs.readFile(abs(name), 'utf8')).split(/\r?\n/u);
            for (let i = 0; i < lines.length && hits.length < 40; i++) {
              if (lines[i].toLowerCase().includes(query.toLowerCase())) hits.push(name + ':' + (i + 1) + ' ' + lines[i].slice(0, 200));
            }
          }
          output = hits.join('\n') || 'No match';
        } else if (action === 'read' && files.includes(file)) {
          const start = Math.max(0, (args.start || 1) - 1);
          const lines = (await fs.readFile(abs(file), 'utf8')).split(/\r?\n/u);
          output = lines.slice(start, start + 120).map((s, i) => i + start + 1 + ' ' + s).join('\n').slice(0, 14000)
            + (start + 120 < lines.length ? `\n…（共 ${lines.length} 行）` : '');
        } else if (action === 'replace' && files.includes(file) && !PROTECTED.has(file)) {
          const orig = await fs.readFile(abs(file), 'utf8');
          const txt = orig.replaceAll('\r\n', '\n');
          if (!oldText || typeof newText !== 'string' || txt.split(oldText).length !== 2) throw Error('oldText must match once, exactly. Use read to inspect.');
          const changed = txt.replace(oldText, () => newText);
          await fs.writeFile(abs(file), orig.includes('\r\n') ? changed.replaceAll('\n', '\r\n') : changed);
          output = 'Updated ' + file;
        } else if (action === 'create') {
          if (!safePath(file) || PROTECTED.has(file)) throw Error('Use a relative path inside the project, such as notes.md or src/game.js');
          if (files.includes(file)) throw Error(file + ' already exists. Use replace to change it.');
          if (typeof content !== 'string' || content.length > 200000) throw Error('content must be text under 200000 characters');
          await fs.mkdir(path.dirname(abs(file)), { recursive: true });
          await fs.writeFile(abs(file), content);
          output = 'Created ' + file;
        } else throw Error('Unsupported action or path. tests/smoke.mjs is read-only; read and replace need an existing file from list.');
      } catch (e) {
        output = 'Error: ' + e.message;
      }
      audit.push({ action, file, ok: !String(output).startsWith('Error:'), at: new Date().toISOString() });
      return output;
    },
  };
}
