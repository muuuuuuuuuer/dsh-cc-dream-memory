import { writeJsonAtomic } from './atomic-file.js';
import { untilAborted } from './async-io.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

function stamp(ms) {
  return new Date(ms).toISOString().slice(0, 19).replace(/:/g, '-');
}

export function newRunId(now = Date.now()) {
  return `${stamp(now)}-${randomBytes(3).toString('hex')}`;
}

export function runDirOf(paths, runId) {
  return path.join(paths.dreamsDir, runId);
}

export const RUN_DIR_RE = /^\d{4}-\d{2}-\d{2}T[\d-]+-[0-9a-f]{6}$/u;

export function validRunId(runId) {
  return typeof runId === 'string' && /^[a-z0-9_-]{1,100}$/iu.test(runId);
}

export async function reconcileRunOutcomes(paths, state) {
  for (const outcome of state?.snapshot?.().dreamRunOutcomes ?? []) {
    if (!validRunId(outcome.runId)) continue;
    const dir = runDirOf(paths, outcome.runId);
    const manifest = await readRunManifest(dir);
    if (manifest && (['running', 'paused'].includes(manifest.status)
      || (outcome.decision && manifest.decision !== outcome.decision))) {
      await writeRunManifest(dir, { ...manifest, ...outcome, stage: 'done' });
    }
  }
}

export async function readRunManifest(dir) {
  try {
    const raw = await fs.readFile(path.join(dir, 'manifest.json'), 'utf8');
    const value = JSON.parse(raw);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

export async function writeRunManifest(dir, manifest) {
  await writeJsonAtomic(path.join(dir, 'manifest.json'), manifest);
  return manifest;
}

// Newest first; unreadable run directories are skipped, not fatal.
export async function listRunManifests(paths, limit = 20) {
  let names = [];
  try {
    names = await fs.readdir(paths.dreamsDir);
  } catch {
    return [];
  }
  const dirs = [];
  for (const name of names) {
    if (!RUN_DIR_RE.test(name)) continue;
    dirs.push(name);
  }
  dirs.sort().reverse();
  const out = [];
  // IDs end in random bytes. Include every run in the cutoff second, then
  // use the manifest's millisecond timestamp, even across rapid manual runs.
  const count = Math.max(1, limit);
  for (const name of dirs) {
    if (out.length >= count && name.slice(0, 19) !== out.at(-1).runId.slice(0, 19)) break;
    const dir = path.join(paths.dreamsDir, name);
    const manifest = await readRunManifest(dir);
    if (!manifest) continue;
    out.push({ dir, runId: manifest.runId || name, manifest });
  }
  return out.sort((a, b) => b.manifest.startedAt - a.manifest.startedAt).slice(0, count);
}

export function shapeManifest(base = {}) {
  return {
    kind: 'dream',
    mode: 'v2',
    runId: '',
    projectId: '',
    status: 'running',
    stage: 'prepare',
    trigger: 'manual',
    reason: '',
    startedAt: 0,
    updatedAt: 0,
    finishedAt: 0,
    models: { agent: '' },
    input: { sessions: [], memoryFiles: 0 },
    usage: {},
    skipReason: '',
    error: '',
    ...base,
  };
}

export function dreamRunOutcome(state, runId) {
  const snapshot = state?.snapshot?.();
  const outcome = snapshot?.dreamRunOutcomes?.find((item) => item.runId === runId);
  const last = snapshot?.lastDreamDecision;
  if (outcome?.decision || last?.runId !== runId) return outcome;
  return { ...outcome, runId, status: 'done', decision: last.decision,
    applied: last.decision === 'applied' || last.decision === 'partially-applied' };
}

export function summarizeRun(manifest, { running = false, outcome } = {}) {
  if (!manifest) return null;
  if (outcome && (outcome.decision || ['running', 'paused'].includes(manifest.status))) {
    manifest = { ...manifest, ...outcome, stage: 'done' };
  }
  // A manifest still marked running with no worker behind it was left by a
  // process that stopped mid-run.
  const interrupted = (manifest.status === 'running' && !running) || manifest.status === 'paused';
  return {
    runId: manifest.runId,
    status: interrupted ? 'failed' : manifest.status,
    interrupted,
    stage: manifest.stage,
    trigger: manifest.trigger,
    reason: manifest.reason,
    startedAt: manifest.startedAt,
    finishedAt: manifest.finishedAt,
    models: manifest.models,
    input: {
      memoryFiles: Number(manifest.input?.memoryFiles) || 0,
      sessions: (manifest.input?.sessions ?? []).map((session) => session.id),
    },
    counts: manifest.counts,
    applied: manifest.applied,
    decision: manifest.decision,
    error: interrupted && !manifest.error ? 'stopped before finishing (the host process ended); run Dream again' : manifest.error,
    ...(manifest.errorDetail ? { errorDetail: manifest.errorDetail } : {}),
    skipReason: manifest.skipReason,
    sessionsReviewed: Number(manifest.sessionsReviewed) || 0,
    usage: manifest.usage,
    ...(manifest.autoApplied ? { autoApplied: manifest.autoApplied } : {}),
    ...(manifest.budget ? { budget: manifest.budget } : {}),
    errors: manifest.errors ?? [],
  };
}

// Every Dream switch recorded under `.dreams/`, newest first.
export async function listSwitches(paths) {
  let names = [];
  try {
    names = await fs.readdir(paths.dreamsDir);
  } catch {
    return [];
  }
  const metas = [];
  for (const name of names) {
    const file = path.join(paths.dreamsDir, name, 'meta.json');
    try {
      const meta = JSON.parse(await fs.readFile(file, 'utf8'));
      if (meta?.kind === 'dream-switch') metas.push({ ...meta, file, batch: name });
    } catch {
      /* not a switch */
    }
  }
  return metas.sort((left, right) => (Number(right.appliedAt) || 0) - (Number(left.appliedAt) || 0));
}

export function totalTokensOf(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const count = n => Number.isSafeInteger(n) && n >= 0;
  if (count(usage.totalTokens)) return usage.totalTokens;
  // DSH's cache buckets are disjoint from uncached input. Reasoning is
  // included in output, so adding reasoningTokens would double count it.
  const parts = [usage.inputTokens, usage.outputTokens, usage.cacheReadTokens ?? 0, usage.cacheWriteTokens ?? 0];
  return parts.every(count) ? parts.reduce((sum, n) => sum + n, 0) : null;
}

// A failed or cancelled attempt can have a final usage chunk without an
// assembled message. Count one report per attempt, never the inherited prefix.
export async function readDreamUsage(ctx, childId) {
  try {
    const child = await untilAborted(ctx.get('sessionQuery')?.readSession?.(childId), AbortSignal.timeout(1500));
    if (!child?.events || (child.session?.id && child.session.id !== childId)) return {};
    let totalTokens;
    for (const { type, data } of child.events.slice(child.inheritedEventCount ?? 0)) {
      if (type !== 'assistant/message' && type !== 'assistant/attempt') continue;
      const report = data.usage ?? data.message?.usage
        ?? data.stream?.findLast(row => row.type === 'chunk' && row.chunk?.type === 'usage')?.chunk.usage;
      const n = totalTokensOf(report);
      if (n !== null) totalTokens = (totalTokens ?? 0) + n;
    }
    return totalTokens === undefined ? {} : { totalTokens };
  } catch {
    // Missing accounting must not replace a failure or hold up plugin disposal.
    return {};
  }
}

export function pendingDreams(snapshot) {
  return snapshot?.dreamPending ?? [];
}

export function pendingDreamTarget(snapshot, id = '') {
  for (const batch of pendingDreams(snapshot)) {
    if (!id || batch.runId === id) return { batch };
    const group = batch.groups?.find((item) => item.id === id);
    if (group) return { batch, group };
  }
  return null;
}

// A pending draft can outlive the consent for its evidence. Apply the same
// rule to the receipt preview and to the expanded diff, including the index.
export function withdrawnDraft(batch, file, flags) {
  // A null origin list means an older draft's sources could not be checked.
  if (file ? batch.origins?.[file] === null : Object.values(batch.origins ?? {}).includes(null)) return true;
  const sources = [batch.author, ...(batch.ancestors ?? []), ...(batch.contributors ?? []),
    ...(file ? batch.origins?.[file] ?? [] : Object.values(batch.origins ?? {}).flat()),
    ...(batch.evidence ?? []).filter(item => !file || item.file === file).map(item => item.sessionId)];
  return sources.some(id => id && (!flags || flags[id]?.isolate || flags[id]?.learn === false));
}

export function pendingProposalViews(snapshot, flags) {
  const queue = pendingDreams(snapshot);
  const proposals = queue.flatMap((batch) => batch.groups?.length
    ? batch.groups.map((group) => ({ batch, group })) : [{ batch, group: null }]);
  const targets = new Map();
  for (const item of proposals) {
    for (const name of item.group?.files ?? item.batch.files?.map(({ file }) => file) ?? []) {
      const key = name.toLowerCase();
      const touching = targets.get(key) ?? [];
      touching.push(item);
      targets.set(key, touching);
    }
  }
  return proposals.map(({ batch, group }) => {
    const files = group ? batch.files.filter(({ file }) => group.files.includes(file)) : batch.files ?? [];
    const names = new Set(files.map(({ file }) => file));
    const hidden = new Set([...names].filter(file => withdrawnDraft(batch, file, flags)));
    const counts = { added: 0, changed: 0, removed: 0 };
    for (const { action } of files) if (Object.hasOwn(counts, action)) counts[action] += 1;
    const overlaps = [...new Set([...names].flatMap((file) => (targets.get(file.toLowerCase()) ?? [])
      .filter((item) => item.batch !== batch).map((item) => item.group?.id ?? item.batch.runId)))];
    return {
      runId: group?.id ?? batch.runId, parentRunId: batch.runId, createdAt: batch.createdAt, dir: batch.dir,
      ...(batch.author ? { author: batch.author } : {}),
      ...(batch.mergedIds?.length ? { merged: true } : {}),
      summary: hidden.size ? '' : batch.summary, files, counts, wiki: batch.wiki, overlaps,
      ...(proposals.length === 1 && batch.usage ? { usage: batch.usage } : {}),
      proofs: batch.proofs?.filter(({ file }) => names.has(file)).map(proof => hidden.has(proof.file)
        ? { file: proof.file, kind: 'missing', highImpact: true } : proof),
      evidence: batch.evidence?.filter(({ file, verified }) => names.has(file) && !hidden.has(file) && verified).map(({ file }) => ({ file, verified: true })),
      links: Object.fromEntries(Object.entries(batch.links ?? {}).filter(([from, to]) => names.has(from) && names.has(to))),
      rejectedBefore: Object.fromEntries(Object.entries(batch.rejectedBefore ?? {}).filter(([file]) => names.has(file))),
      rationales: Object.fromEntries(Object.entries(batch.rationales ?? {}).filter(([file]) => names.has(file) && !hidden.has(file))),
    };
  });
}
