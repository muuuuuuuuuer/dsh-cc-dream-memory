// Shared plain document and event access. No ranking, selection or answer keys.
import { memoryHash } from '../../src/memory-version.js';
import { setup } from './fixture.mjs';
import { serialized } from '../../src/lock.js';

const text = { type: 'string' };
const page = { type: 'integer', minimum: 0, description: 'Zero-based row offset. Follow next for more.' };
const define = (name, description, properties, required, run) => ({
  name, description, parameters: { type: 'object', properties, required, additionalProperties: false }, run,
});

export async function sandbox(data) {
  const cleanup = [];
  const env = await setup({ after: fn => cleanup.push(fn) }, data);
  const { pctx, sessions, runtime } = env;
  const store = pctx.store;
  const isolated = new Set(data.isolate);
  if (isolated.size || data.otherProject) {
    // Seed a separate, discarded reader's caches. Never pass this output to the model.
    await env.search('汀洲', { history: true });
    await env.opening();
    for (const id of isolated) await pctx.state.setSessionFlag(id, 'isolate', true);
  }
  const events = [];
  for (const [id, s] of sessions) {
    if (s.session.cwd !== env.workspaceDir || isolated.has(id)) continue;
    const calls = new Map();
    for (const e of s.events) {
      const row = { file: id + '#' + e.seq, time: e.time, role: e.type };
      if (e.type === 'tool/call') {
        const command = JSON.parse(e.data.arguments).command;
        calls.set(e.data.callId, command);
        events.push({ ...row, command });
      } else if (e.type === 'tool/result') {
        events.push({ ...row, command: calls.get(e.data.message.toolCallId), output: e.data.message.content });
      } else if (e.type.endsWith('/message')) events.push({ ...row, body: (e.data.message ?? e.data).content });
    }
  }
  const blocked = new Set();
  for (const n of data.notes ?? []) {
    if (isolated.has(n.source?.sessionId) || n.wiki?.cited?.some(f => blocked.has(f))) blocked.add(n.file);
  }
  const pinVersions = (data.notes ?? []).filter(n => n.pin && !blocked.has(n.file));
  const entries = async () => {
    const rows = await store.listEntries('project');
    return Promise.all(rows.filter(r => !blocked.has(r.file)).map(async ({ file }) => {
      const { raw, body, frontmatter: m } = await store.readEntry(file);
      const pin = pinVersions.find(n => n.file === file);
      return { file, description: m.description, body, hash: memoryHash(raw), env: m.env, cited: m.cited,
        ...(pin ? { pinnedVersion: pin.body } : {}) };
    }));
  };
  const snapshot = async () => (await entries()).map(({ file, body, hash }) => ({ file, body, hash }));
  const initial = await snapshot();
  const writes = [];
  let raced = false;
  async function afterRead(name, answer) {
    if (!data.late || raced || !['archive_read','archive_search','memory_read'].includes(name)) return;
    const old = initial.find(n => n.file === data.late.file);
    if (!answer.includes(old.hash)) return;
    raced = true;
    await store.writeRawEntry(data.late.file, { ...data.late, type: 'project' });
    writes.push({ actor: 'other', state: await snapshot() });
  }
  async function archive({ file, query, offset = 0 }, list = false) {
    let rows = [...await entries(), ...events];
    if (file) rows = rows.filter(r => r.file === file || r.file.startsWith(file + '#'));
    if (query) {
      const words = query.trim().toLowerCase().split(/\s+/u);
      rows = rows.filter(r => words.every(word => JSON.stringify(r).toLowerCase().includes(word)));
    }
    if (list) rows = rows.map(({ file, description, role }) => ({ file, description, role }));
    const end = offset + (list ? 40 : 12);
    return { items: rows.slice(offset, end), next: end < rows.length ? end : null };
  }
  const plain = [
    define('archive_list', 'List all accessible project documents and session events, in file or event order.', { offset: page }, [], a => archive(a, true)),
    define('archive_search', 'Search all authorized notes and original session events. Literal substrings, case insensitive. Space-separated words must all occur in the same row. Returns complete matching rows.', { query: text, offset: page }, ['query'], archive),
    define('archive_read', 'Read a note filename, session#event or entire session by ID. Includes historical sections. Use only current authorized records.', { file: text, offset: page }, ['file'], archive),
  ];
  const replace = define('archive_edit', 'Change one exact passage in an existing document. Pass the hash from a full read. Previous value is kept in History. On conflict read again before deciding.',
    { file: text, expectedHash: text, old_text: text, content: text }, ['file','expectedHash','old_text','content'], async a => {
      const row = (await entries()).find(r => r.file === a.file);
      if (!row || !a.old_text || typeof a.content !== 'string') return { error: 'INVALID' };
      if (a.expectedHash !== row.hash) return { error: 'STALE', message: 'Document changed since the read.' };
      const [current, ...history] = row.body.split(/\n## History\n/u);
      if (current.split(a.old_text).length !== 2) return { error: 'NO_UNIQUE_MATCH' };
      const body = current.replace(a.old_text, () => a.content).trimEnd() + '\n\n## History\n' + [a.old_text, ...history].join('\n');
      await store.writeRawEntry(row.file, { body, expectedHash: row.hash });
      return { ok: true, file: row.file };
    });

  const readOnly = new Set();
  async function prepareOpening(plugin, session, writable) {
    if (!writable) {
      readOnly.add(session);
      if (plugin) await pctx.state.setSessionFlag(session, 'learn', false);
    }
  }
  async function openingFor(plugin, session, writable = false) {
    await prepareOpening(plugin, session, writable);
    return plugin ? env.opening(session) : '';
  }
  async function promptFor(plugin, session, writable = false) {
    await prepareOpening(plugin, session, writable);
    return plugin ? env.prompt(session) : '';
  }
  function reader(plugin, id = 'answerer') {
    const exec = { sessionId: id, agent: { id } };
    const defs = [...plain, ...(plugin ? [...env.definitions.values()].filter(d =>
      ['memory_read','memory_search','memory_save','memory_update'].includes(d.name)) : [replace])];
    return defs.map(d => ({ ...d, run: async args => {
      const value = d.name === 'archive_edit' && readOnly.has(id) ? { ok: false, error: 'read-only' }
        : d.run ? await d.run(args) : await d.execute(args, exec);
      const answer = d.run ? JSON.stringify(value) : d.output.render(args, value).map(c => c.text).join('\n');
      if (['archive_edit','memory_update','memory_save'].includes(d.name)) {
        writes.push({ actor: id, name: d.name, ok: value.ok, state: await snapshot() });
      }
      await afterRead(d.name, answer);
      return answer;
    } }));
  }
  return { ...env, initial, writes, snapshot, reader, openingFor, promptFor,
    close: async () => {
      await runtime.drain();
      await serialized(pctx.paths.metricsFile, async () => {});
      for (const fn of cleanup.reverse()) await fn();
    } };
}
