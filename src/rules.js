import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { renameWithRetry } from './atomic-file.js';

export const DEFAULT_RULES = '';

export const RULES_MAX_CHARS = 8000;

function readIfPresent(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return '';
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

export function loadRules(paths, options = {}) {
  const maxChars = Number.isFinite(options.maxChars) ? Math.max(1, Math.trunc(options.maxChars)) : RULES_MAX_CHARS;
  const projectPath = typeof paths?.projectRulesFile === 'string' ? paths.projectRulesFile : '';
  const globalPath = typeof paths?.globalRulesFile === 'string' ? paths.globalRulesFile : '';
  const projectText = projectPath === '' ? '' : readIfPresent(projectPath);
  const globalText = globalPath === '' ? '' : readIfPresent(globalPath);
  const selected = projectText !== '' ? 'project' : globalText !== '' ? 'global' : 'default';
  const raw =
    selected === 'project' ? projectText : selected === 'global' ? globalText : DEFAULT_RULES;
  const truncated = raw.length > maxChars;
  return {
    text: truncated ? raw.slice(0, maxChars) : raw,
    source: selected,
    projectPath,
    globalPath,
    maxChars,
    truncated,
  };
}

// Delete one override file; a missing file is not an error.
async function clearRulesFile(file) {
  if (typeof file !== 'string' || file === '') return false;
  try {
    await fsp.unlink(file);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

// Atomically write one override file; empty text clears the override.
export async function saveRulesFile(file, text, { maxChars = RULES_MAX_CHARS } = {}) {
  if (typeof file !== 'string' || file === '') throw new Error('no rules file path');
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.trunc(maxChars) : RULES_MAX_CHARS;
  const value = typeof text === 'string' ? text.replace(/\r\n/g, '\n').trim() : '';
  if (value === '') return clearRulesFile(file);
  if (value.length > limit) {
    const error = new Error(`rules are ${value.length} characters, the limit is ${limit}`);
    error.code = 'RULES_TOO_LONG';
    throw error;
  }
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await fsp.writeFile(temporary, `${value}\n`, 'utf8');
    await renameWithRetry(temporary, file);
  } catch (error) {
    await fsp.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
  return true;
}
