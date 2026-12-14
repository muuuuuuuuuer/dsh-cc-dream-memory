// Path resolution and project identity for dsh-cc-dream-memory.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';

// Maximum slug length (UTF-8 bytes) before a hash suffix replaces the tail.
const MAX_SLUG = 80;

// Truncate a UTF-8 string to at most `maxBytes` without splitting a code point or surrogate pair.
function truncateUtf8(text, maxBytes) {
  const bytes = Buffer.from(String(text ?? ''), 'utf8');
  if (bytes.length <= maxBytes) return String(text ?? '');
  let end = Math.max(0, Math.trunc(maxBytes));
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

export function projectSlug(absPath) {
  const resolved = normalizeDriveLetter(path.resolve(String(absPath ?? '.')));
  let body = projectPathStem(resolved) || 'root';
  if (Buffer.byteLength(body, 'utf8') > MAX_SLUG) {
    const digest = createHash('sha1').update(resolved).digest('hex').slice(0, 10);
    body = `${truncateUtf8(body, MAX_SLUG - 11).replace(/-+$/g, '')}-${digest}`;
  }
  return `--${body}--`;
}

export function projectPathStem(resolved) {
  return resolved.replace(/^([A-Za-z]):/, '$1').replace(/[\\/]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
}

// The root a project directory is named after: symbolic links, junctions and 8.3 short names resolved when the directory exists, the drive letter uppercased.
export function canonicalProjectRoot(root) {
  const resolved = normalizeDriveLetter(path.resolve(String(root ?? '.')));
  try {
    return normalizeDriveLetter(fs.realpathSync.native(resolved));
  } catch {
    // Not on disk (yet): the true case is unknown, so fold it where case does not matter.
    return foldsCase() ? normalizeDriveLetter(resolved.toLowerCase()) : resolved;
  }
}

// Whether paths that differ only in case name the same file (Windows, macOS).
function foldsCase() {
  return process.platform === 'win32' || process.platform === 'darwin';
}

// Hash input of a canonical root: lowercased where the file system ignores case.
function rootIdentity(canonicalRoot) {
  return foldsCase() ? canonicalRoot.toLowerCase() : canonicalRoot;
}

// Directory name of a path-derived project: the readable slug of the canonical root plus a short hash of it, e.g.
export function projectDirNameOf(root) {
  const canonical = canonicalProjectRoot(root);
  const digest = createHash('sha1').update(rootIdentity(canonical)).digest('hex').slice(0, 8);
  const slug = projectSlug(canonical);
  const body = truncateUtf8(slug.slice(2, -2), MAX_SLUG - 9).replace(/-+$/g, '') || 'root';
  return `--${body}-${digest}--`;
}

export function sanitizeProjectId(value) {
  const raw = String(value ?? '').trim();
  if (raw === '') return '';
  const cleaned = raw
    .replace(/[^\p{L}\p{N}_.-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return (cleaned === '' ? 'project' : cleaned).slice(0, 80);
}

// Uppercase a Windows drive letter so C:\ and c:\ cannot split the identity.
export function normalizeDriveLetter(dir) {
  const value = String(dir ?? '');
  return /^[a-z]:/.test(value) ? value[0].toUpperCase() + value.slice(1) : value;
}

// Resolve the shared repository identity for a gitdir reached from a `.git` file (linked worktree, bare repo worktree, `--separate-git-dir` checkout).
function worktreeMainRoot(worktreeDir) {
  try {
    const marker = path.join(worktreeDir, '.git');
    if (!fs.statSync(marker).isFile()) return worktreeDir;
    const content = fs.readFileSync(marker, 'utf8');
    const match = content.match(/^gitdir:\s*(.+)$/m);
    if (!match) return worktreeDir;
    const gitDir = normalizeDriveLetter(path.resolve(worktreeDir, match[1].trim()));
    const commonFile = path.join(gitDir, 'commondir');
    if (fs.existsSync(commonFile)) {
      const relative = fs.readFileSync(commonFile, 'utf8').trim();
      if (relative !== '') {
        const common = normalizeDriveLetter(path.resolve(gitDir, relative));
        return path.basename(common) === '.git' ? path.dirname(common) : common;
      }
    }
    // A separate git dir or submodule has its own HEAD. Use the same identity
    // rule as a common dir so its linked worktrees agree with the main checkout.
    if (fs.existsSync(path.join(gitDir, 'HEAD'))) {
      return path.basename(gitDir) === '.git' ? path.dirname(gitDir) : gitDir;
    }
    return worktreeDir;
  } catch {
    return worktreeDir;
  }
}

// Nearest ancestor holding a `.git` entry; the start directory itself, with `found: false`, when none does.
function findGitRoot(workspaceDir) {
  let dir = normalizeDriveLetter(path.resolve(String(workspaceDir ?? '.')));
  const fallback = { root: dir, found: false };
  for (let depth = 0; depth < 30; depth += 1) {
    try {
      if (fs.existsSync(path.join(dir, '.git'))) return { root: dir, found: true };
    } catch {
      return fallback;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return fallback;
}

// Find the checkout/working-tree root: the nearest ancestor containing a `.git` directory or file, WITHOUT chasing `commondir` into a bare `.git` directory or a different linked worktree.
export function resolveWorkspaceRoot(workspaceDir) {
  return findGitRoot(workspaceDir).root;
}

export function resolveProjectRoot(workspaceDir) {
  const { root, found } = findGitRoot(workspaceDir);
  return found ? normalizeDriveLetter(worktreeMainRoot(root)) : root;
}

export function expandHome(value, homeDir) {
  if (value === '~') return homeDir;
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(homeDir, value.slice(2));
  return value;
}

export function defaultMemoryRoot(homeDir) {
  return path.join(homeDir, 'cc-memory');
}

export function resolveMemoryRoot(memoryRoot = '', homeDir = '') {
  const home = homeDir || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const configured = memoryRoot ? expandHome(String(memoryRoot), home) : '';
  return path.resolve(configured || defaultMemoryRoot(home));
}

// The files of one project's memory directory.
export function projectLayout(projectDir) {
  const memoryDir = path.join(projectDir, 'memory');
  return {
    projectDir,
    memoryDir,
    indexFile: path.join(memoryDir, 'MEMORY.md'),
    stateFile: path.join(projectDir, '.state.json'),
    lockFile: path.join(projectDir, '.consolidate-lock'),
    writeLockFile: path.join(projectDir, '.write.lock'),
    changelogFile: path.join(projectDir, '.dream-log.md'),
    dreamsDir: path.join(projectDir, '.dreams'),
    trashRoot: path.join(projectDir, '.trash'),
    projectRulesFile: path.join(projectDir, 'memory-rules.md'),
    rulesLogFile: path.join(projectDir, '.memory-rules.log'),
    // v8 effect metrics: one JSON document plus a cross-process write lock.
    metricsFile: path.join(projectDir, '.metrics.json'),
    metricsLockFile: path.join(projectDir, '.metrics.lock'),
  };
}

export function buildPaths({ memoryRoot = '', homeDir = '', workspaceDir = '.', projectId = '' } = {}) {
  const home = homeDir || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const root = resolveMemoryRoot(memoryRoot, home);
  const projectRoot = resolveProjectRoot(workspaceDir);
  const workspaceRoot = resolveWorkspaceRoot(workspaceDir);
  // Explicit identity (config.projectId or a workspace marker) wins over the
  // path-derived slug, so non-git workspaces and monorepos can be split.
  const explicitId = sanitizeProjectId(projectId);
  const canonicalRoot = canonicalProjectRoot(projectRoot);
  const projectDirName = explicitId !== '' ? explicitId : projectDirNameOf(projectRoot);
  return {
    root,
    homes: { home, memoryRoot: root },
    projectRoot,
    workspaceRoot,
    // Set for a path-derived project only: the root that names the directory.
    ...(explicitId === '' ? { canonicalRoot } : {}),
    projectId: explicitId,
    projectDirName,
    ...projectLayout(path.join(root, 'projects', projectDirName)),
    globalRulesFile: path.join(root, 'memory-rules.md'),
    pluginStateFile: path.join(root, '.plugin-state.json'),
    apiTokenFile: path.join(root, '.api-token'),
  };
}

// Is `child` inside `parent` (or equal)?
export function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function buildUserPaths({ memoryRoot = '', homeDir = '' } = {}) {
  const root = resolveMemoryRoot(memoryRoot, homeDir);
  return { root, projectRoot: '', ...projectLayout(path.join(root, 'user')) };
}
