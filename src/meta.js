// Plugin identity and health for upgrade-safe operation.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { projectSlug } from './paths.js';

// Data schema version written by `src/state.js`, reported in the health block.
export const DATA_SCHEMA = 1;

function readPackageVersion() {
  try {
    const url = new URL('../package.json', import.meta.url);
    const parsed = JSON.parse(fs.readFileSync(fileURLToPath(url), 'utf8'));
    return parsed && typeof parsed.version === 'string' && parsed.version !== '' ? parsed.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export const VERSION = readPackageVersion();

// How long a state-file recovery stays in the health warnings.
const STATE_RECOVERY_SHOWN_MS = 14 * 24 * 60 * 60 * 1000;

// Optional Host services whose absence degrades one capability only.
const OPTIONAL_SERVICES = ['commands', 'agents', 'workingDirectory', 'webServer', 'sessionQuery'];

// Build the health block returned by the HTTP status endpoint and `memory_status`.
export async function buildHealth({ runtime, projectContext, rules, entries } = {}) {
  const warnings = [];
  try {
    if (rules && rules.truncated === true) {
      warnings.push(`memory rules exceed the ${rules.maxChars}-character cap and are truncated`);
    }
  } catch {
    /* ignore probe failure */
  }
  try {
    const store = projectContext && projectContext.store;
    if (store) {
      const audit = await store.auditIndex('project', { entries });
      if (audit && Array.isArray(audit.missing) && audit.missing.length > 0) {
        warnings.push(`${audit.missing.length} memory file(s) are missing from MEMORY.md (run a dream to reconcile)`);
      }
      if (audit && Array.isArray(audit.dangling) && audit.dangling.length > 0) {
        warnings.push(`${audit.dangling.length} MEMORY.md line(s) point at missing files`);
      }
    }
  } catch (error) {
    warnings.push(`index audit failed: ${error?.message ?? error}`);
  }
  try {
    const snapshot = projectContext?.state?.snapshot() ?? {};
    if (projectContext?.state?.flagsUnavailable || runtime?.sourceState?.()?.flagsUnavailable) {
      warnings.push('session privacy settings could not be read; affected memory operations are paused');
    }
    if (snapshot && snapshot.lastError) warnings.push(`last dream failed: ${String(snapshot.lastError).slice(0, 200)}`);
    if (snapshot?.dreamPending?.length) warnings.push('a dream result is waiting for the human to switch to it or discard it');
    // An unreadable state file was replaced by a fresh one (queue and cursors restart;
    // session privacy flags are kept in their own file). Shown for two weeks.
    const recovery = snapshot?.stateRecovery;
    if (recovery?.backup && Date.now() - Number(recovery.at) < STATE_RECOVERY_SHOWN_MS) {
      warnings.push(`the state file was unreadable and was reset on ${new Date(Number(recovery.at)).toISOString().slice(0, 10)}; the old file is kept at ${recovery.backup}`);
    }
  } catch (error) {
    warnings.push(`state unreadable: ${error?.message ?? error}`);
  }
  try {
    const paths = projectContext?.paths;
    if (paths?.root && paths?.projectRoot) {
      const legacy = path.join(paths.root, 'projects', projectSlug(paths.projectRoot));
      if (legacy !== paths.projectDir && fs.existsSync(path.join(legacy, 'memory'))) {
        warnings.push(`a pre-0.33 project memory directory was found at ${legacy}; this version no longer migrates it. Install 0.34, open this project once, then upgrade, or import the notes manually.`);
      }
    }
  } catch {
    /* optional legacy-directory diagnostic */
  }
  try {
    runtime?.overrides();
  } catch (error) {
    warnings.push(`runtime overrides unreadable: ${error?.message ?? error}`);
  }
  const services = {};
  for (const name of OPTIONAL_SERVICES) {
    let present = false;
    try {
      const ctx = runtime && runtime.ctx;
      if (ctx && typeof ctx.get === 'function') present = Boolean(ctx.get(name));
    } catch {
      present = false;
    }
    services[name] = present;
    if (!present) warnings.push(`optional host service unavailable: ${name}`);
  }
  return {
    ok: warnings.length === 0,
    warnings,
    version: VERSION,
    dataSchema: DATA_SCHEMA,
    services,
  };
}
