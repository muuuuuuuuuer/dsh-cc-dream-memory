// DSH serializes this function and executes it on the selected machine.
// Keep it self-contained. No shell or local path fallback is involved.
import { z } from 'zod';

async function readAnchor({ cwd, file }, { fs, path, signal }) {
  if (!path.isAbsolute(cwd) || !file || path.isAbsolute(file) || /[:\0]/u.test(file)
    || file.split(/[\\/]/u).includes('..')) return { status: 'outside' };
  try {
    const root = await fs.realpath(cwd);
    const resolved = await fs.realpath(path.resolve(root, file));
    const rel = path.relative(root, resolved);
    if (!rel || path.isAbsolute(rel) || rel.split(path.sep)[0] === '..') return { status: 'outside' };
    const stat = await fs.stat(resolved);
    if (!stat.isFile() || stat.size > 1048576) return { status: 'unknown' };
    const text = await fs.readFile(resolved, { encoding: 'utf8', signal });
    return { status: 'ok', text };
  } catch (error) {
    return { status: error.code === 'ENOENT' ? 'missing' : 'unknown' };
  }
}

const result = z.object({ status: z.enum(['ok', 'outside', 'missing', 'unknown']), text: z.string().max(1048576).optional() });
const runners = new WeakMap();

export function remoteSources(ctx, host) {
  const id = host?.id, cwd = host?.cwd;
  return {
    async readAnchor(file) {
      try {
        const registry = ctx.get('execHosts');
        if (!registry?.define || !id || !cwd) return { status: 'unknown' };
        if (!runners.has(registry)) runners.set(registry, registry.define(readAnchor, { result }));
        return await runners.get(registry)(registry.handle(id), { cwd, file }, { signal: AbortSignal.timeout(3000) });
      } catch { return { status: 'unknown' }; }
    },
  };
}
