import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);

export function projectTool(job, audit) {
  const { workspace, readable, writable } = job;
  const get = (file) => fs.readFile(path.join(workspace, file), 'utf8');
  return {
    name: 'project_workspace',
    description:
      'Operate on the historical project checkout. list shows available paths. search finds literal text (case-insensitive). read returns numbered lines (start is 1-based). replace changes a unique literal oldText to newText in a writable file. check runs the visible project check.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'search', 'read', 'replace', 'check'] },
        file: { type: 'string' },
        query: { type: 'string' },
        start: { type: 'integer' },
        oldText: { type: 'string' },
        newText: { type: 'string' },
      },
      required: ['action'],
    },
    output: { schema: { type: 'string' }, render: (_args, output) => [{ type: 'text', text: output }] },
    async execute(args) {
      const { action, file, query, oldText, newText } = args;
      let output;
      try {
        if (action === 'list') output = readable.join('\n');
        else if (action === 'check') {
          const env = Object.fromEntries(
            ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA']
              .map((k) => [k, process.env[k]])
              .filter(([, v]) => v),
          );
          const data = await run('node', job.check, {
            cwd: workspace,
            env,
            windowsHide: true,
            timeout: 45000,
            maxBuffer: 2e6,
          }).then(
            (r) => ({ code: 0, text: r.stdout + r.stderr }),
            (e) => ({ code: e.code, text: (e.stdout || '') + (e.stderr || '') }),
          );
          output = 'exit=' + data.code + '\n' + data.text.slice(-3500);
        } else if (action === 'search') {
          if (!query) throw Error('query required');
          const hits = [];
          for (const name of file ? readable.filter((n) => n === file) : readable) {
            const lines = (await get(name)).split(/\r?\n/);
            for (let i = 0; i < lines.length && hits.length < 35; i++)
              if (lines[i].toLowerCase().includes(query.toLowerCase()))
                hits.push(name + ':' + (i + 1) + ' ' + lines[i].slice(0, 200));
          }
          output = hits.join('\n') || 'No match';
        } else if (action === 'read' && readable.includes(file)) {
          const start = Math.max(0, (args.start || 1) - 1);
          output = (await get(file))
            .split(/\r?\n/)
            .slice(start, start + 75)
            .map((s, i) => i + start + 1 + ' ' + s)
            .join('\n')
            .slice(0, 9500);
        } else if (action === 'replace' && writable.includes(file)) {
          const orig = await get(file),
            txt = orig.replaceAll('\r\n', '\n');
          if (!oldText || typeof newText !== 'string' || txt.split(oldText).length !== 2)
            throw Error('oldText must match once, exactly. Use read to inspect.');
          const changed = txt.replace(oldText, () => newText);
          await fs.writeFile(
            path.join(workspace, file),
            orig.includes('\r\n') ? changed.replaceAll('\n', '\r\n') : changed,
          );
          output = 'Updated ' + file;
        } else throw Error('Unsupported action or path. Writable: ' + writable.join(', '));
      } catch (e) {
        output = 'Error: ' + e.message;
      }
      audit.push({ action, file, query, output: output.slice(-700), at: Date.now() });
      return output;
    },
  };
}
