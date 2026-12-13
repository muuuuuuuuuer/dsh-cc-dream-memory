import { fileURLToPath } from 'node:url';
import { readdir } from 'node:fs/promises';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));

async function graphFrom(entry, platform) {
  const { metafile } = await build({
    absWorkingDir: root, entryPoints: [entry], platform, bundle: true,
    packages: 'external', format: 'esm', write: false, metafile: true,
  });
  return new Map(Object.entries(metafile.inputs).map(([file, input]) => [
    file, input.imports.filter(dep => !dep.external).map(dep => dep.path),
  ]));
}

/** Both checks use esbuild's resolved local imports, including re-exports. */
export async function moduleGraphs() {
  const [host, web] = await Promise.all([
    graphFrom('index.js', 'node'),
    graphFrom('web/entry.js', 'browser'),
  ]);
  return { host, web };
}

export async function moduleFiles(directory) {
  const names = await readdir(new URL('../' + directory + '/', import.meta.url), { recursive: true });
  return names.filter(name => name.endsWith('.js')).map(name => directory + '/' + name.replaceAll('\\', '/')).sort();
}
