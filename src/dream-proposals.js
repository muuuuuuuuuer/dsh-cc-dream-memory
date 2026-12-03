import { createHash } from 'node:crypto';
import { isWikiFile } from './store.js';
import { resolveWikiLink, wikiLinks } from './wiki.js';
import { wikiNoteSources } from './wiki-citations.js';

export function pendingDreams(snapshot) {
  return snapshot?.dreamPending ?? (snapshot?.shadowPending ? [snapshot.shadowPending] : []);
}

export function pendingDreamTarget(snapshot, id = '') {
  for (const batch of pendingDreams(snapshot)) {
    if (!id || batch.runId === id) return { batch };
    const group = batch.groups?.find((item) => item.id === id);
    if (group) return { batch, group };
  }
  return null;
}

export function pendingDreamSessions(snapshot) {
  return new Set(pendingDreams(snapshot).flatMap((batch) => (batch.reviewRecords ?? []).map(({ id }) => id)));
}

export async function buildDreamGroups({ runId, files, links, proofs, evidence, store, shadowStore, base }) {
  const changed = new Map(files.map(({ file, action }) => [file, action]));
  const available = new Set([...Object.keys(base), ...changed.keys()]);
  const neighbours = new Map([...changed.keys()].map((file) => [file, new Set()]));
  const sources = new Map([...changed.keys()].map((file) => [file, new Set()]));
  const outcomes = new Map();
  const proofOf = new Map(proofs.map((proof) => [proof.file, proof]));
  const connect = (file, other, depends = false) => {
    if (!other || !neighbours.has(file) || file === other) return;
    if (neighbours.has(other)) {
      neighbours.get(file).add(other);
      neighbours.get(other).add(file);
    } else if (depends) {
      sources.get(file).add(other);
    }
  };
  for (const [from, to] of Object.entries(links ?? {})) connect(from, to, true);
  for (const proof of proofs) connect(proof.file, proof.dependsOn, true);
  for (const item of evidence) {
    if (item.verified && item.source === 'memory') connect(item.file, item.memoryFile, true);
  }
  for (const [file, action] of changed) {
    const after = action === 'removed' ? null : await shadowStore.readEntry(file);
    const { modified, created, ...metadata } = after?.frontmatter ?? {};
    const proof = proofOf.get(file);
    outcomes.set(file, [file, action, base[file], metadata, after?.body, proof?.kind, proof?.highImpact, proof?.unsupportedClaims]);
    if (!isWikiFile(file)) continue;
    const before = action === 'added' ? null : await store.readEntry(file);
    for (const [entry, depends] of [[before, false], [after, true]]) {
      if (!entry) continue;
      for (const target of wikiNoteSources(entry.frontmatter.cited)) connect(file, target, depends);
      for (const target of wikiLinks(entry.body)) connect(file, resolveWikiLink(target, available), depends);
    }
  }
  const visited = new Set();
  const groups = [];
  for (const file of changed.keys()) {
    if (visited.has(file)) continue;
    const component = new Set([file]);
    const dependencies = new Set();
    for (const target of component) {
      visited.add(target);
      for (const neighbour of neighbours.get(target)) component.add(neighbour);
      for (const dependency of sources.get(target)) dependencies.add(dependency);
    }
    const fingerprint = createHash('sha256').update(JSON.stringify({
      files: [...component].sort().map((name) => outcomes.get(name)),
      sources: [...dependencies].sort().map((name) => [name, base[name]]),
    })).digest('hex');
    groups.push({ id: `${runId}~${groups.length + 1}`, files: [...component], dependencies: [...dependencies], fingerprint });
  }
  return groups;
}

export function pendingProposalViews(snapshot) {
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
    const counts = { added: 0, changed: 0, removed: 0 };
    for (const { action } of files) if (Object.hasOwn(counts, action)) counts[action] += 1;
    const overlaps = [...new Set([...names].flatMap((file) => (targets.get(file.toLowerCase()) ?? [])
      .filter((item) => item.batch !== batch).map((item) => item.group?.id ?? item.batch.runId)))];
    return {
      runId: group?.id ?? batch.runId, parentRunId: batch.runId, createdAt: batch.createdAt, dir: batch.dir,
      summary: batch.summary, files, counts, wiki: batch.wiki, overlaps,
      ...(proposals.length === 1 && batch.usage ? { usage: batch.usage } : {}),
      proofs: batch.proofs?.filter(({ file }) => names.has(file)),
      evidence: batch.evidence?.filter(({ file, verified }) => names.has(file) && verified).map(({ file }) => ({ file, verified: true })),
      links: Object.fromEntries(Object.entries(batch.links ?? {}).filter(([from, to]) => names.has(from) && names.has(to))),
      rejectedBefore: Object.fromEntries(Object.entries(batch.rejectedBefore ?? {}).filter(([file]) => names.has(file))),
      rationales: Object.fromEntries(Object.entries(batch.rationales ?? {}).filter(([file]) => names.has(file))),
    };
  });
}
