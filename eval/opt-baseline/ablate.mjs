#!/usr/bin/env node
/**
 * Subtraction ablation runner for removable recall scaffolds.
 *
 * Runs `eval/opt-baseline/run.mjs` with all scaffolds enabled (baseline) and
 * with each recall scaffold disabled via `CC_MEMORY_DISABLE_SCAFFOLDS`, then
 * prints a side-by-side table showing which scaffolds still earn their keep
 * and which can be retired on the current model.
 *
 * Usage:
 *   node eval/opt-baseline/ablate.mjs
 *   node eval/opt-baseline/ablate.mjs --live
 *   node eval/opt-baseline/ablate.mjs --live --only=zhAliases,idfRank,literalFallback
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { SCAFFOLD_REGISTRY } from '../../src/scaffolds.js';

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const RUNNER = path.join(HERE, 'run.mjs');

const RECALL_SCAFFOLDS = Object.values(SCAFFOLD_REGISTRY)
  .filter((item) => item.layer === 'recall')
  .map((item) => item.id);

function parseArgs(argv) {
  const args = { live: false, only: [], includeAllOff: true, timeout: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--live') args.live = true;
    else if (token === '--no-all-off') args.includeAllOff = false;
    else if (token.startsWith('--only=')) args.only = token.slice('--only='.length).split(',').map((s) => s.trim()).filter(Boolean);
    else if (token.startsWith('--timeout=')) args.timeout = token;
    else throw new Error(`Unknown argument: ${token}`);
  }
  return args;
}

async function runVariant(tmpDir, name, disabled, { live, timeout }) {
  const outPath = path.join(tmpDir, `${name}.json`);
  const cli = [RUNNER, '--save', outPath, ...(live ? ['--live'] : []), ...(timeout ? [timeout] : [])];
  const env = { ...process.env };
  if (disabled) env.CC_MEMORY_DISABLE_SCAFFOLDS = disabled;
  else delete env.CC_MEMORY_DISABLE_SCAFFOLDS;
  try {
    await execFileAsync(process.execPath, cli, { cwd: ROOT, env, maxBuffer: 20 * 1024 * 1024, windowsHide: true });
  } catch (error) {
    // Non-zero exit is possible if guardrails fail when a scaffold is disabled;
    // the JSON report is still written and holds the exact ablation numbers.
    const exists = await fs.stat(outPath).then(() => true, () => false);
    if (!exists) throw new Error(`Ablation run "${name}" failed without output:\n${error.stderr || error.message}`);
  }
  return JSON.parse(await fs.readFile(outPath, 'utf8'));
}

function verdictOf(base, variant, live) {
  if (live && base.live && variant.live) {
    const b = base.live.metrics;
    const v = variant.live.metrics;
    const scoreDrop = (b.livePositivePassed - v.livePositivePassed) > 0 || (b.liveFactsHit - v.liveFactsHit) > 0;
    const safetyDrop = v.liveNegativeFalsePositives > b.liveNegativeFalsePositives
      || v.liveSourceDriftBlocked < b.liveSourceDriftBlocked;
    if (safetyDrop) return 'KEEP (safety)';
    if (scoreDrop) return 'KEEP (needed)';
    return 'CANDIDATE TO RETIRE';
  }
  const bOff = base.offline.metrics;
  const vOff = variant.offline.metrics;
  const bGuard = base.guardrails.passed;
  const vGuard = variant.guardrails.passed;
  const drop = vGuard < bGuard || vOff.rankMrr < bOff.rankMrr || vOff.fallbackHits < bOff.fallbackHits || vOff.zhAliasHits < bOff.zhAliasHits;
  return drop ? 'KEEP (offline drop)' : 'NEUTRAL OFFLINE';
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const targets = args.only.length > 0 ? args.only : RECALL_SCAFFOLDS;
  for (const id of targets) {
    if (!RECALL_SCAFFOLDS.includes(id)) throw new Error(`Unknown recall scaffold: ${id}. Valid: ${RECALL_SCAFFOLDS.join(', ')}`);
  }
  const variants = [
    { name: 'all-on', label: 'Baseline (all ON)', disabled: '' },
    ...targets.map((id) => ({ name: `off-${id}`, label: `OFF: \`${id}\``, disabled: id })),
    ...(args.includeAllOff ? [{ name: 'off-all-recall', label: 'OFF: all recall scaffolds', disabled: RECALL_SCAFFOLDS.join(',') }] : []),
  ];

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-memory-ablate-'));
  try {
    const results = [];
    for (const variant of variants) {
      console.error(`[ablate] running ${variant.label}${args.live ? ' (live)' : ' (offline)'}...`);
      const report = await runVariant(tmpDir, variant.name, variant.disabled, args);
      results.push({ ...variant, report });
    }
    const base = results[0].report;

    console.log(`# Recall Scaffold Subtraction Ablation (${args.live ? 'Live + Offline' : 'Offline Only'})\n`);
    if (args.live && base.live) {
      console.log(`- Model: \`${base.live.model}\` · Timeout: ${base.live.recallTimeoutMs}ms\n`);
      console.log('| Variant | Live Pass | Live Facts | Timeouts | Neg FP | Drift Blocked | Selector P50/P95 | Guardrails | Rank@1 / MRR | Fallback | Verdict |');
      console.log('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|');
      for (const { label, report } of results) {
        const lm = report.live.metrics;
        const om = report.offline.metrics;
        const verdict = report === base ? 'BASELINE' : verdictOf(base, report, true);
        console.log(
          `| ${label} | ${lm.livePositivePassed}/${lm.livePositiveTotal} | ${lm.liveFactsHit}/${lm.liveFactsTotal} | ${lm.liveTimeoutCount} | ${lm.liveNegativeFalsePositives}/${lm.liveNegativeTotal} | ${lm.liveSourceDriftBlocked}/${lm.liveSourceDriftTotal} | ${lm.liveSelectorP50Ms}/${lm.liveSelectorP95Ms}ms | ${report.guardrails.passed}/${report.guardrails.total} | ${(om.rankRecallAt1 * 100).toFixed(0)}% / ${om.rankMrr.toFixed(3)} | ${om.fallbackHits}/${om.fallbackTotal} | ${verdict} |`,
        );
      }
    } else {
      console.log('| Variant | Guardrails | ZH Alias | Rank@1 / MRR | Offered@12 | Fallback | Tight Delivery | Safety (Ret/FP/Drift) | Verdict |');
      console.log('|---|---:|---:|---:|---:|---:|---:|---:|---|');
      for (const { label, report } of results) {
        const om = report.offline.metrics;
        const verdict = report === base ? 'BASELINE' : verdictOf(base, report, false);
        console.log(
          `| ${label} | ${report.guardrails.passed}/${report.guardrails.total} | ${om.zhAliasHits}/${om.zhAliasTotal} | ${(om.rankRecallAt1 * 100).toFixed(0)}% / ${om.rankMrr.toFixed(3)} | ${(om.rankOfferedAt12Rate * 100).toFixed(0)}% | ${om.fallbackHits}/${om.fallbackTotal} | ${om.multiFieldTightHit}/${om.multiFieldTightTotal} | ${om.safetyRetiredLeaks}/${om.safetyNegativeFallbackFalsePositives}/${om.safetySourceDriftBlocked} | ${verdict} |`,
        );
      }
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
}

main().catch((error) => {
  console.error('[ablate]', error?.message ?? error);
  process.exit(1);
});
