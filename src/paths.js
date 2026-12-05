/**
 * Path resolution and project identity for dsh-cc-dream-memory.
 *
 * Memory is per project: the repository root (or, without git, the workspace
 * directory) maps to a directory name made of a readable slug in the harness's
 * session directory style plus a hash of the canonical root
 * (`--C-Users-name-repo-1a2b3c4d--`), so one project shares one memory
 * directory across all of its sessions and two roots whose slugs collide do
 * not. Nothing reads the memory directory name back as a session directory.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';

/** Maximum slug length (UTF-8 bytes) before a hash suffix replaces the tail. */
const MAX_SLUG = 80;

/** Truncate a UTF-8 string to at most `maxBytes` without splitting a code point or surrogate pair. */
function truncateUtf8(text, maxBytes) {
  const bytes = Buffer.from(String(text ?? ''), 'utf8');
  if (bytes.length <= maxBytes) return String(text ?? '');
  let end = Math.max(0, Math.trunc(maxBytes));
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

/**
 * Turn an absolute directory into the harness-style project slug.
 * `C:\Users\me\repo` -> `--C-Users-me-repo--`.
 * @param {string} absPath absolute directory.
 * @returns {string} slug, never empty.
 */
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

/** The directory name produced by releases before the project-root hash. */
export function legacyProjectSlug(absPath) {
  const resolved = normalizeDriveLetter(path.resolve(String(absPath ?? '.')));
  const body = projectPathStem(resolved) || 'root';
  if (body.length <= 120) return '--' + body + '--';
  const digest = createHash('sha1').update(resolved).digest('hex').slice(0, 10);
  return '--' + body.slice(0, 109) + '-' + digest + '--';
}

/**
 * The root a project directory is named after: symbolic links, junctions and
 * 8.3 short names resolved when the directory exists, the drive letter
 * uppercased. A root that cannot be resolved is used as given.
 * @param {string} root absolute project root.
 * @returns {string}
 */
export function canonicalProjectRoot(root) {
  const resolved = normalizeDriveLetter(path.resolve(String(root ?? '.')));
  try {
    return normalizeDriveLetter(fs.realpathSync.native(resolved));
  } catch {
    // Not on disk (yet): the true case is unknown, so fold it where case does not matter.
    return foldsCase() ? normalizeDriveLetter(resolved.toLowerCase()) : resolved;
  }
}

/** Whether paths that differ only in case name the same file (Windows, macOS). */
function foldsCase() {
  return process.platform === 'win32' || process.platform === 'darwin';
}

/** Hash input of a canonical root: lowercased where the file system ignores case. */
function rootIdentity(canonicalRoot) {
  return foldsCase() ? canonicalRoot.toLowerCase() : canonicalRoot;
}

/**
 * Directory name of a path-derived project: the readable slug of the canonical
 * root plus a short hash of it, e.g. `--C-Users-me-repo-1a2b3c4d--`. The slug
 * alone is lossy (`my-app\api` and `my\app-api` give the same one) and
 * case-sensitive, so the hash tells such roots apart and, on Windows and macOS,
 * keeps `Repo` and `repo` in one directory.
 * @param {string} root absolute project root.
 * @returns {string}
 */
export function projectDirNameOf(root) {
  const canonical = canonicalProjectRoot(root);
  const digest = createHash('sha1').update(rootIdentity(canonical)).digest('hex').slice(0, 8);
  const slug = projectSlug(canonical);
  const body = truncateUtf8(slug.slice(2, -2), MAX_SLUG - 9).replace(/-+$/g, '') || 'root';
  return `--${body}-${digest}--`;
}

/**
 * Sanitize an explicit project id for use as a directory name. Letters, digits,
 * CJK, dot, dash and underscore survive; everything else collapses to "-".
 * @param {string} value
 * @returns {string} safe id (empty when input is empty)
 */
export function sanitizeProjectId(value) {
  const raw = String(value ?? '').trim();
  if (raw === '') return '';
  const cleaned = raw
    .replace(/[^\p{L}\p{N}_.-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return (cleaned === '' ? 'project' : cleaned).slice(0, 80);
}

/** Uppercase a Windows drive letter so C:\ and c:\ cannot split the identity. */
export function normalizeDriveLetter(dir) {
  const value = String(dir ?? '');
  return /^[a-z]:/.test(value) ? value[0].toUpperCase() + value.slice(1) : value;
}

/**
 * Resolve the shared repository identity for a gitdir reached from a `.git`
 * file (linked worktree, bare repo worktree, `--separate-git-dir` checkout).
 *
 * `commondir` is the authoritative pointer: linked worktrees and worktrees
 * attached to a bare/separate git dir all read it. Without it, a real git dir
 * (contains HEAD) is used as its own shared identity so a main checkout and its
 * linked worktrees agree.
 * @param {string} worktreeDir directory containing the `.git` file.
 * @returns {string} shared repository root.
 */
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

/**
 * Find the checkout/working-tree root: the nearest ancestor containing a `.git`
 * directory or file, WITHOUT chasing `commondir` into a bare `.git` directory
 * or a different linked worktree. Used to verify repo-relative `sources` anchors.
 * @param {string} workspaceDir session working directory.
 * @returns {string} absolute checkout root.
 */
export function resolveWorkspaceRoot(workspaceDir) {
  let dir = normalizeDriveLetter(path.resolve(String(workspaceDir ?? '.')));
  const fallback = dir;
  for (let depth = 0; depth < 30; depth += 1) {
    try {
      if (fs.existsSync(path.join(dir, '.git'))) return dir;
    } catch {
      return fallback;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return fallback;
}

/**
 * Find the project root: the nearest ancestor containing a `.git` marker.
 * A worktree `.git` file resolves to the shared main repository so all
 * worktrees of one repository use the same memory directory.
 * @param {string} workspaceDir session working directory.
 * @returns {string} absolute project root.
 */
export function resolveProjectRoot(workspaceDir) {
  let dir = normalizeDriveLetter(path.resolve(String(workspaceDir ?? '.')));
  const fallback = dir;
  for (let depth = 0; depth < 30; depth += 1) {
    try {
      if (fs.existsSync(path.join(dir, '.git'))) {
        return normalizeDriveLetter(worktreeMainRoot(dir));
      }
    } catch {
      return fallback;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return fallback;
}

/** Expand a leading `~` to the user home directory. */
function expandHome(value, homeDir) {
  if (value === '~') return homeDir;
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(homeDir, value.slice(2));
  return value;
}

/** Default plugin data root: `<DSH_HOME>/cc-memory`. */
export function defaultMemoryRoot(homeDir) {
  return path.join(homeDir, 'cc-memory');
}

/**
 * Resolve the configured memory root (empty means the default under home).
 * @param {string} [memoryRoot] configured root, may be empty or start with `~`.
 * @param {string} [homeDir] harness home, defaults to `$DSH_HOME` or `~/.dsh`.
 * @returns {string} absolute memory root.
 */
export function resolveMemoryRoot(memoryRoot = '', homeDir = '') {
  const home = homeDir || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const configured = memoryRoot ? expandHome(String(memoryRoot), home) : '';
  return path.resolve(configured || defaultMemoryRoot(home));
}

/**
 * The files of one memory directory owner (a project, or a delegated agent's
 * private memory under `agents/<preset>/`). Plugin metadata lives beside the
 * memory directory so `memory/` keeps only human-readable notes, exactly like
 * Claude Code's layout.
 * @param {string} projectDir
 */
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

/**
 * Build every absolute path this plugin uses for one project.
 * @param {{memoryRoot?: string, homeDir?: string, workspaceDir: string, projectId?: string}} input
 * @returns {{root:string, projectRoot:string, projectDir:string, memoryDir:string, indexFile:string,
 *   stateFile:string, lockFile:string, changelogFile:string, dreamsDir:string,
 *   trashRoot:string, projectRulesFile:string, globalRulesFile:string,
 *   rulesLogFile:string, pluginStateFile:string, apiTokenFile:string,
 *   metricsFile:string, metricsLockFile:string}}
 */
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
    // Set for a path-derived project only: the root that names the directory,
    // and the pre-hash directory name older versions used (see project-dir.js).
    ...(explicitId === '' ? { canonicalRoot, legacyProjectDirName: legacyProjectSlug(projectRoot) } : {}),
    projectId: explicitId,
    projectDirName,
    ...projectLayout(path.join(root, 'projects', projectDirName)),
    globalRulesFile: path.join(root, 'memory-rules.md'),
    pluginStateFile: path.join(root, '.plugin-state.json'),
    apiTokenFile: path.join(root, '.api-token'),
  };
}

/**
 * Is `child` inside `parent` (or equal)? Both must be absolute.
 * @param {string} parent
 * @param {string} child
 */
export function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Paths of the cross-project user memory layer: `<memoryRoot>/user/memory` with
 * its own index, history and trash, shared by every project on this machine.
 * @param {{memoryRoot?: string, homeDir?: string}} [input]
 */
export function buildUserPaths({ memoryRoot = '', homeDir = '' } = {}) {
  const root = resolveMemoryRoot(memoryRoot, homeDir);
  return { root, projectRoot: '', ...projectLayout(path.join(root, 'user')) };
}
