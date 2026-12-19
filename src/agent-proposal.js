// A delegated save creates one isolated proposal. It never opens
// a live write transaction. The Dream queue owns review, conflicts and undo.
import path from 'node:path';
import fs from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { useOf } from './memory-applicability.js';
import { lifecycleOf } from './memory-body.js';
import { MemoryStore } from './store.js';
import { projectLayout } from './paths.js';
import { memoryHash } from './memory-version.js';
import { checkSessionCitations } from './citation.js';
import { isMemoryNoteFile } from './store-format.js';
import { newRunId, validRunId } from './dream-run.js';
import { sourceSnapshot } from './dream-shadow.js';
import { parentIds } from './session-lineage.js';
import { scanSecrets } from './secrets.js';

export async function proposeNote(runtime, project, agent, input, { existing, evidence = [], advisory } = {}) {
  if (!runtime.canPropose(agent) || !['project', 'reference'].includes(input.type)) {
    return { ok: false, written: false, error: 'proposal-project-only' };
  }
  if (scanSecrets(JSON.stringify([input, evidence])).matches.length) return { ok: false, written: false, error: 'SECRET_DETECTED' };
  const header = agent.session?.header ?? agent.header;
  const ancestors = await parentIds(runtime.ctx, header, id => runtime.ctx.get('agents')?.get?.(id)?.session?.header);
  const author = agent.id;
  const runId = 'proposal-' + newRunId();
  const root = path.join(project.paths.dreamsDir, runId);
  const dir = path.join(root, 'pending');
  const paths = { ...projectLayout(root), memoryDir: dir, indexFile: path.join(dir, 'MEMORY.md') };
  const draft = new MemoryStore({ paths, getConfig: () => runtime.config });
  await fs.mkdir(project.paths.dreamsDir, { recursive: true });
  await fs.mkdir(root);
  try {
    await draft.ensure();
    const source = { sessionId: author, via: 'subagent-proposal', evidenceSessions: ancestors };
    const action = existing ? 'changed' : 'added';
    if (existing) await draft.restoreNoteBytes(existing.file, existing.raw);
    const { file } = existing
      ? await draft.updateEntry(existing.file, { ...input, source, expectedHash: memoryHash(existing.raw) })
      : await draft.saveEntry({ ...input, createOnly: true, source });
    const page = await draft.readEntry(file);
    const revision = memoryHash(page.raw);
    const sourceHash = await sourceSnapshot(project.paths, page);
    const flags = await runtime.sessionFlags(project, author, agent);
    if (!flags.learn || !runtime.canPropose(agent) || runtime.isHostReadOnly(agent)
      || (await runtime.forAgent(agent))?.store !== project.store) throw Error('proposal-unavailable');
    await project.state.enqueueDreamPending({
      dir, runId, createdAt: Date.now(), author, ancestors, summary: author + ' → ' + file,
      files: [{ file, action }], counts: { added: existing ? 0 : 1, changed: existing ? 1 : 0, removed: 0 },
      base: existing ? { [file]: memoryHash(existing.raw) } : {}, analysisFiles: [],
      evidence: evidence.map(item => ({ ...item, file, revision })), proofs: [{ file, action,
        kind: 'proposal', highImpact: true, impactKinds: ['proposal'], requiresExplicitReview: true,
        revision, sourceHash }],
    });
    return { ok: true, written: false, proposed: true, runId, file, action,
      ...(advisory?.candidates?.length ? { candidates: advisory.candidates, advisory: true, hint: 'Similar live notes exist. Review them before proposing another addition.' } : {}),
      message: 'Pending human review. Live memory is unchanged.' };
  } catch (error) {
    await fs.rm(root, { recursive: true, force: true });
    throw error;
  }
}


// Only an explicit reviewer action may send drafts to Dream. Keep the originals
// until the reviewed merge commits, including when its inputs are uncited.
export async function collectProposals(runtime, project, id) {
  const pending = project.state.snapshot().dreamPending;
  const selected = pending.find(item => item.runId === id && item.author);
  const file = selected?.files?.[0]?.file;
  if (!file || !isMemoryNoteFile(file)) throw Error('stale-proposal');
  const inputs = pending.filter(item => item.author && item.files?.[0]?.file === file);
  const flags = await runtime.readEvidenceFlags(project);
  const items = [], evidence = [], sources = new Set();
  let type, use, anchors;
  const live = await project.store.readEntry(file).catch(error => {
    if (error.code !== 'NOT_FOUND') throw error;
  });
  if (live) {
    type = live.frontmatter.type;
    use = useOf(live.frontmatter);
    anchors = live.frontmatter.sources ?? [];
  }
  for (const item of inputs) {
    if (!validRunId(item.runId)) throw Error('invalid-proposal');
    for (const source of [item.author, ...(item.ancestors ?? [])]) {
      if (flags[source]?.isolate || flags[source]?.learn === false) throw Error('source-withdrawn');
      sources.add(source);
    }
    const dir = path.join(project.paths.dreamsDir, item.runId, 'pending');
    const store = new MemoryStore({ paths: { ...project.paths, memoryDir: dir }, getConfig: () => runtime.config });
    const page = await store.readEntry(file);
    const proof = item.proofs?.[0];
    if (proof?.revision !== memoryHash(page.raw) || proof.sourceHash !== await sourceSnapshot(project.paths, page)
      || page.sourceSession !== item.author || !['project', 'reference'].includes(page.frontmatter.type)) throw Error('stale-proposal');
    if (type && type !== page.frontmatter.type) throw Error('proposal-type-conflict');
    type = page.frontmatter.type;
    use ??= useOf(page.frontmatter);
    anchors ??= page.frontmatter.sources ?? [];
    if (!isDeepStrictEqual(use, useOf(page.frontmatter)) || !isDeepStrictEqual(anchors, page.frontmatter.sources ?? [])
      || Object.keys(lifecycleOf(page.frontmatter)).length) throw Error('proposal-scope-conflict');
    for (const source of page.evidenceSessions ?? []) {
      if (flags[source]?.isolate || flags[source]?.learn === false) throw Error('source-withdrawn');
      sources.add(source);
    }
    const citations = item.evidence ?? [];
    if (citations.length) {
      const checked = await checkSessionCitations({ ctx: runtime.ctx, config: runtime.config, sessionId: item.author, citations });
      if (checked.problems.length || checked.evidence.length !== citations.length ||
        checked.evidence.some((entry, i) => entry.role !== citations[i].role || entry.receiptHash !== citations[i].receiptHash)) {
        throw Error('proposal-citation-changed');
      }
      evidence.push(...checked.evidence);
    }
    items.push({ author: item.author, body: page.body, description: page.frontmatter.description,
      sources: page.frontmatter.sources, citations: citations.map(({ seq, quote, role }) => ({ seq, quote, role })) });
  }
  const text = JSON.stringify(items);
  if (text.length > 32000 || scanSecrets(text).matches.length) throw Error('proposal-input-unavailable');
  return { file, type, use, anchors, items, evidence, sources: [...sources], ids: inputs.map(item => item.runId), authors: inputs.map(item => item.author) };
}
