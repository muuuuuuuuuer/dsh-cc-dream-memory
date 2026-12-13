import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildInjectionText, memoryInstructions, openingDirectories } from '../src/inject.js';
import { buildFocus, buildSuspects } from '../src/dream-focus.js';
import { recordVerification, ruleHashOf } from '../src/verification-ledger.js';
import { evaluateApplicability, memoryUseRules, normalizeUse, useLine } from '../src/memory-applicability.js';
import { attachRecall } from '../src/recall.js';
import { wikiSourceVersion } from '../src/wiki-citations.js';
import { commandEnv, toolsEnv } from './v10-helpers.mjs';

test('opening pins deliver only a selected, unchanged and accessible version once', async t => {
  const { invokeMemory, pctx, runtime } = await commandEnv(t);
  const file = 'feedback_brief.md';
  const write = (body, more = {}) => pctx.store.writeRawEntry(file, { type: 'feedback',
    source: { sessionId: 'author' }, body, description: 'Writing preference', ...more });
  const opening = async () => buildInjectionText(await openingDirectories(runtime, pctx, 'agent'));
  await write('Use plain prose.\n## History\nPrior style.');
  assert.doesNotMatch(await opening(), /Use plain prose/);
  assert.equal((await invokeMemory('pin ' + file)).kind, 'success');
  const text = await opening();
  assert.match(text, /<pinned-facts>.*Use plain prose/s);
  assert.equal(text.split(file).length, 2);
  assert.doesNotMatch(text, /Prior style/);
  assert.equal((await openingDirectories(runtime, pctx, 'model')).pins, undefined);
  await write('Keep it formal.');
  assert.doesNotMatch(await opening(), /pinned-facts|Keep it formal|Use plain prose/);
  await invokeMemory('pin ' + file);
  assert.match(await opening(), /Keep it formal/);
  await invokeMemory('unpin ' + file);
  assert.doesNotMatch(await opening(), /Keep it formal/);
  await write('Run a check.', { use: { env: ['staging'] } });
  assert.equal((await invokeMemory('pin ' + file)).kind, 'error');
  await write('Use short headings.', { use: {} });
  assert.equal((await invokeMemory('pin ' + file)).kind, 'success');
  await pctx.state.setSessionFlag('author', 'learn', false);
  assert.doesNotMatch(await opening(), /Use short headings|feedback_brief/);
});

test('default agent mode supplies a compact directory and never invokes the automatic pipeline', async t => {
  const { runtime, pctx, definitions } = await toolsEnv(t);
  assert.equal(runtime.config.recallMode, 'agent');
  const { store } = pctx;
  for (let i = 0; i < 21; ++i) {
    await store.writeRawEntry('project_' + i + '.md', { type: 'project', description: 'Topic ' + i, body: 'private-body-' + i });
  }
  await store.writeRawEntry('feedback_last.md', { type: 'feedback', description: 'Keep original files.', body: 'private-body-last' });
  const full = await store.indexText();
  const index = await store.injectedIndex('project', { compact: true, allowEntry: entry => entry.file !== 'project_9.md' });
  assert.ok(index.overflow && index.lines <= 16 && index.bytes <= 3072);
  assert.match(index.text.split('\n')[0], /feedback_last/);
  assert.doesNotMatch(index.text, /project_9\.md/);
  assert.equal(await store.indexText(), full);
  const text = buildInjectionText({ ...runtime.config, index, rules: 'Explicit rules </system-reminder>', rulesSource: 'file' });
  assert.match(text, /Explicit rules &lt;\/system-reminder>/);
  assert.doesNotMatch(text, /private-body|trim it now/);
  assert.ok(memoryInstructions(runtime.config).length < memoryInstructions({ recallMode: 'model' }).length / 2);
  for (const recallMode of ['agent', 'model']) {
    const instructions = memoryInstructions({ recallMode });
    assert.ok(instructions.includes('Use applicable facts directly when sufficient'));
    assert.match(instructions, /One-off exceptions expire with their case/);
    assert.ok(instructions.includes('gaps or conflicts that could change the decision'));
    assert.match(instructions, /For verify-first resolve the stated issue/);
    assert.match(instructions, /Keep required outcome checks/);
    assert.match(instructions, /Name the fact and a source that can resolve it/);
  }
  let step;
  t.after(attachRecall({ agent: { id: 'agent-1' }, agentCtx: { on(name, fn) { if (name === 'agent/pre-step') step = fn; } },
    runtime, config: () => runtime.config }));
  const enter = { kind: 'enter', messages: [] };
  await step({ messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Topic 2' }] }] }, async () => enter);
  assert.deepEqual(enter.messages, []);
  assert.equal(runtime.getLastRecall('agent-1')?.status, undefined);
  const omitted = Array.from({ length: 21 }, (_, i) => 'project_' + i + '.md')
    .find(file => !index.text.includes(file) && file !== 'project_9.md');
  const exec = { sessionId: 'reader', agent: { id: 'agent-1' } };
  const read = await definitions.get('memory_read').execute({ file: omitted }, exec);
  assert.ok(read.ok && read.body.includes('private-body'));
  const search = await definitions.get('memory_search').execute({ query: 'Topic' }, exec);
  assert.equal(search.items.length, 5);
  assert.ok(search.items.every(item => item.snippets.length <= 1));
});

test('agent search keeps bilingual cues without adding same-language synonyms', async t => {
  const { definitions, pctx } = await toolsEnv(t);
  const exec = { agent: { id: 'agent-1' }, sessionId: 'reader' };
  await pctx.store.writeRawEntry('project_release.md', {
    type: 'project', description: 'Release rollback', body: 'Release rollback steps.',
  });
  const search = query => definitions.get('memory_search').execute({ query }, exec);
  assert.equal((await search('release rollback')).count, 1);
  assert.equal((await search('发布回滚')).count, 1);
  assert.equal((await search('ship downgrade')).count, 0);
});

test('compact directory exposes a directly readable file without changing the Markdown link', async t => {
  const { pctx, definitions } = await toolsEnv(t);
  const { file } = await pctx.store.saveEntry({ type: 'reference', name: 'press-rules', description: 'Active routes', content: 'Route B.' });
  const directory = async prefix => (await pctx.store.injectedIndex('project', { compact: true, prefix })).text.trim();
  assert.equal(await directory('user/'), '- user/' + file + ' — Active routes');
  const line = await directory('');
  assert.equal(line, '- ' + file + ' — Active routes');
  const note = await definitions.get('memory_read').execute({ file: line.split(' ')[1] }, { agent: { id: 'agent-1' } });
  assert.equal(note.body.trim(), 'Route B.');
  assert.ok((await pctx.store.indexText()).includes('[press-rules](' + file + ')'));
});

test('a settled decision, a conditional lookup and an outcome check survive a tool round trip independently', async t => {
  const { definitions } = await toolsEnv(t);
  const exec = { sessionId: 'worker', agent: { id: 'agent-1' } };
  const use = {
    kind: 'procedure', run: ['press print'],
    lookup: ['Only if an order mentions a substitution without a code, read its amendment for the replacement code.'],
    verify: ['press inspect'],
  };
  const content = 'The print agreement sets P31 for matte stock. A substitution applies to its order only.';
  const saved = await definitions.get('memory_save').execute({
    name: 'matte-stock', type: 'reference', description: 'Matte stock agreement', content, use,
  }, exec);
  assert.ok(saved.ok, JSON.stringify(saved));
  const { file } = saved;
  const tool = definitions.get('memory_read');
  const read = async () => {
    const value = await tool.execute({ file }, exec);
    assert.ok(value.ok, JSON.stringify(value));
    const [{ text }] = tool.output.render({}, value);
    return JSON.parse(text);
  };
  const note = await read();
  assert.equal((await tool.execute({ file: file.slice(0, -3) }, exec)).hash, note.hash);
  assert.equal(note.body.trim(), content);
  assert.equal(note.applicability.verdict, 'usable');
  assert.deepEqual(note.applicability.verify, use.verify);
  assert.equal(note.textEvidence, undefined);
  assert.deepEqual(note.frontmatter.run, use.run);
  assert.deepEqual(note.frontmatter.lookup, use.lookup);
  assert.ok(useLine(memoryUseRules(note.body, note.frontmatter)).includes('Run: `press print` · Lookup if needed: ' + use.lookup[0]));
  const update = await definitions.get('memory_update').execute({
    file, description: 'Matte stock and single-order substitutions', expectedHash: note.hash,
  }, exec);
  assert.ok(update.ok, JSON.stringify(update));
  assert.deepEqual((await read()).frontmatter.lookup, use.lookup);
  const settled = { ...use, lookup: [] };
  assert.notEqual(wikiSourceVersion(content, use), wikiSourceVersion(content, settled));
  const cleared = await definitions.get('memory_update').execute({ file, use: settled }, exec);
  assert.ok(cleared.ok, JSON.stringify(cleared));
  const after = await read();
  assert.equal(after.frontmatter.lookup, undefined);
  assert.deepEqual(after.applicability, note.applicability);
  assert.deepEqual(after.frontmatter.run, use.run);
});

test('a quote, user confirmation and edits describe text evidence independently of scope', async t => {
  const { pctx, definitions } = await toolsEnv(t);
  const file = 'project_matte.md';
  const { store } = pctx;
  const write = body => store.writeRawEntry(file, { type: 'project', body, use: { env: ['preview'] } });
  await write('P31 for matte stock.');
  const { frontmatter, body } = await store.readEntry(file);
  const read = () => definitions.get('memory_read').execute({ file, context: 'production' },
    { sessionId: 'reader', agent: { id: 'agent-1' } });
  for (const [source, kind] of [['user-citation', 'user-quote-found'], ['user-explicit', 'user-confirmed']]) {
    await recordVerification({ store, file, name: frontmatter.name, description: frontmatter.description, body, source });
    const note = await read();
    assert.equal(note.textEvidence, kind);
    assert.equal(note.applicability.verdict, 'scope-mismatch');
    assert.equal(note.frontmatter.lookup, undefined);
  }
  await write('P33 for matte stock.');
  assert.equal((await read()).textEvidence, 'edited-since-check');
});

test('agent reads keep scope checks and evidence without repeating provenance', async t => {
  const { pctx, definitions, host } = await toolsEnv(t);
  host.services.sessionQuery.filterSessions = async () => [{ header: { id: 'run-17' } }];
  const file = 'project_catalog.md';
  await pctx.store.writeRawEntry(file, {
    type: 'project', body: 'Rebuild the catalog.\n## History\nObsolete step.',
    source: { sessionId: 'writer', evidenceSessions: ['run-17'] },
    use: { kind: 'procedure', env: ['staging'], run: ['make catalog'], verify: ['make check'] },
  });
  const tool = definitions.get('memory_read');
  const exec = { sessionId: 'reader', agent: { id: 'agent-1' } };
  for (const [context, verdict] of [['staging', 'usable'], [undefined, 'verify-first'], ['production', 'scope-mismatch']]) {
    const value = await tool.execute({ file, context }, exec);
    assert.deepEqual(value.evidenceSessions, ['run-17']);
    const [{ text }] = tool.output.render({}, value);
    const item = JSON.parse(text);
    assert.equal(item.applicability.verdict, verdict);
    if (!context) assert.match(item.applicability.reason, /staging/);
    assert.equal(item.hash, value.hash);
    assert.equal(item.revision, value.revision);
    assert.deepEqual(item.frontmatter, value.frontmatter);
    assert.equal(text.split('run-17').length, 2);
    assert.doesNotMatch(text, /Obsolete step/);
    assert.match(item.body, /Rebuild the catalog/);
  }
});

test('an environment remains binding without a kind and cannot also be excluded', () => {
  assert.throws(() => normalizeUse({ env: ['staging'], not_env: ['STAGING'] }), /both use.env and use.not_env/);
  assert.equal(evaluateApplicability({ env: ['preview'] }).verdict, 'verify-first');
  assert.equal(evaluateApplicability({ env: ['staging'], notEnv: ['staging'] }, { query: 'staging' }).verdict, 'verify-first');
});

test('an isolated model scope on a reference separates facts from procedure replay and becomes a Dream lead', async t => {
  const { pctx, host, definitions } = await toolsEnv(t);
  host.services.sessionQuery.filterSessions = async () => [{ header: { id: 'earlier' } }];
  const file = 'reference_palette.md';
  const use = { kind: 'procedure', env: ['preview'], run: ['lookup table', 'export orange'], verify: ['inspect result'] };
  await pctx.store.writeRawEntry(file, { type: 'reference', body: 'Official palette: orange = P31.',
    use, source: { via: 'tool:memory_update', sessionId: 'writer', evidenceSessions: ['earlier'] } });
  const before = await pctx.store.readEntry(file);
  const read = async context => definitions.get('memory_read').execute({ file, context }, { sessionId: 'reader', agent: { id: 'agent-1' } });
  const value = await read();
  assert.equal(value.applicability.verdict, 'reference-only');
  assert.deepEqual(value.applicability.verify, use.verify);
  assert.deepEqual(value.frontmatter.env, ['preview']);
  assert.equal((await read('production')).applicability.verdict, 'scope-mismatch');
  assert.equal((await read('preview')).applicability.verdict, 'usable');
  assert.ok((await buildSuspects(pctx)).some(s => s.file === file && /only in metadata/u.test(s.reasons.join(' '))));
  assert.equal((await buildFocus(pctx)).text, '');
  assert.equal((await pctx.store.readEntry(file)).raw, before.raw);
  await recordVerification({ store: pctx.store, file, name: before.frontmatter.name, description: before.frontmatter.description,
    body: before.body, source: 'user-explicit', rulesHash: ruleHashOf(before.frontmatter), date: '2026-12-12' });
  assert.equal((await read()).applicability.verdict, 'verify-first');
  assert.deepEqual(await buildSuspects(pctx), []);
});

test('stated conditions, exclusions, unreviewed failures and source drift take priority over reference reuse', async t => {
  const { pctx, definitions } = await toolsEnv(t);
  const file = 'reference_colors.md';
  const read = () => definitions.get('memory_read').execute({ file }, { sessionId: 'reader', agent: { id: 'agent-1' } });
  const write = (body, fields = {}, extras = {}) => pctx.store.writeRawEntry(file, { type: 'reference', body,
    use: { kind: 'procedure', env: ['local'], ...fields }, source: { via: 'tool:memory_save' }, ...extras });
  await write('Local only. Use palette P31.');
  assert.equal((await read()).applicability.verdict, 'verify-first');
  await write('Use palette P31.', { not_env: ['production'] });
  assert.equal((await read()).applicability.verdict, 'verify-first');
  await write('Use palette P31.', {}, { sources: ['missing-source.md'] });
  assert.equal((await read()).applicability.verdict, 'stale');
  await write('Use palette P32.', {}, { sources: [] });
  const note = await pctx.store.readEntry(file);
  await pctx.state.recordRecallOutcomeSignal([file], 'failed', 1000, {
    revision: note.revision, evidence: { sessionId: 'failure', seq: 7 },
    record: { verification: { command: 'check', exitCode: 5 } },
  });
  assert.equal((await read()).applicability.disputed, true);
});

test('a conditional lookup cannot double as a required step', () => {
  const lookup = ['参数不确定时查阅 manual'];
  for (const run of [lookup, ['缺信息可查 manual']]) {
    assert.throws(() => normalizeUse({ kind: 'procedure', run, lookup }), /lookup/);
  }
  const required = { run: ['manual verify'], lookup };
  assert.deepEqual(normalizeUse(required), required);
});

test('reading a procedure separates past receipts from the editable rule and preserves them on rewrite', async t => {
  const { pctx, definitions } = await toolsEnv(t);
  const file = 'project_ports.md';
  const body = 'Route via L9K.\n\n## Observed Evidence\n- inspect passed Q7N\n\n## History\nOlder port Z99';
  await pctx.store.writeRawEntry(file, { type: 'project', body, use: { kind: 'procedure' } });
  const exec = { sessionId: 'reader', agent: { id: 'reader' } };
  const read = definitions.get('memory_read');
  const result = await read.execute({ file }, exec);
  const data = JSON.parse(read.output.render({}, result)[0].text);
  assert.equal(data.body, 'Route via L9K.');
  assert.match(data.pastObservations, /Q7N/);
  assert.doesNotMatch(JSON.stringify(data), /Z99/);
  const update = content => definitions.get('memory_update').execute({ file, content }, exec);
  assert.equal((await update(data.body)).unchanged, true);
  assert.equal((await update('Route via H2V.')).ok, true);
  const saved = await pctx.store.readEntry(file);
  assert.match(saved.body, /inspect passed Q7N/);
  assert.match(saved.body, /Older port Z99/);
});

test('Wiki tolerates unrelated edits but checks changed scope and quotes moved to history', async t => {
  const { pctx, definitions } = await toolsEnv(t);
  const file = 'project_catalog.md';
  const quote = 'Rebuild the catalog.';
  const save = (body, env) => pctx.store.writeRawEntry(file, { type: 'project', body,
    use: { kind: 'procedure', env: [env], run: ['make catalog'] } });
  await save(quote, 'staging');
  const guide = 'wiki_catalog.md';
  await pctx.store.writeRawEntry(guide, { type: 'wiki', body: 'Catalog instructions.',
    wiki: { cited: [file], citedQuotes: [file + '=' + quote] } });
  const read = (context = 'staging') => definitions.get('memory_read').execute({ file: guide, context }, { sessionId: 'reader', agent: { id: 'agent-1' } });
  assert.equal((await read()).applicability.verdict, 'usable');
  const production = await read('production');
  assert.equal(production.applicability.verdict, 'verify-first');
  assert.match(production.applicability.sourceConditions[0], /project_catalog.md.*scope-mismatch.*staging/);
  await save(quote + '\nA typo fixed elsewhere.', 'staging');
  assert.equal((await read()).applicability.verdict, 'usable');
  await save(quote, 'production');
  assert.deepEqual((await read()).wikiModifiedSources, [file]);
  await save('Do not rebuild.\n\n## Observed Evidence\n- ' + quote, 'staging');
  assert.equal((await read()).wikiNeedsReview, true);
  await save('Do not rebuild.\n\n## History\n' + quote, 'staging');
  assert.equal((await read()).wikiNeedsReview, true);
});

test('withdrawing a writer hides its note and legacy Wiki dependants from reads and edits', async t => {
  const { pctx, definitions } = await toolsEnv(t);
  const note = 'project_catalog.md';
  const guide = 'wiki_catalog.md';
  await pctx.store.writeRawEntry(note, { type: 'project', body: 'Rebuild.', source: { sessionId: 'writer' } });
  await pctx.store.writeRawEntry(guide, { type: 'wiki', body: 'Catalog guide.', wiki: { cited: [note] } });
  const exec = { sessionId: 'reader', agent: { id: 'agent-1' } };
  assert.ok((await definitions.get('memory_read').execute({ file: guide }, exec)).ok);
  await pctx.state.noteCorrected(note);
  assert.ok((await buildFocus(pctx)).text.includes(note));
  await pctx.state.setSessionFlag('writer', 'learn', false);
  assert.equal((await buildFocus(pctx)).text, '');
  for (const file of [note, guide]) {
    assert.equal((await definitions.get('memory_read').execute({ file }, exec)).error, 'SOURCE_WITHDRAWN');
  }
  assert.equal((await definitions.get('memory_update').execute({ file: note, delete: true }, exec)).error, 'SOURCE_WITHDRAWN');
  assert.equal((await pctx.store.readEntry(note)).body.trim(), 'Rebuild.');
});

test('echoing the current body preserves history and does not refresh the note', async t => {
  const { pctx, definitions } = await toolsEnv(t);
  const file = 'project_format.md';
  await pctx.store.writeRawEntry(file, {
    type: 'project', description: 'Export', body: 'Export as SVG.\n## History\nPreviously PNG.',
    modified: '2025-01-01T00:00:00Z',
  });
  const exec = { sessionId: 'reader', agent: { id: 'agent-1' } };
  const before = await pctx.store.readEntry(file);
  const { body, hash } = await definitions.get('memory_read').execute({ file }, exec);
  const update = args => definitions.get('memory_update').execute({ file, content: body, ...args }, exec);
  assert.equal((await update({ expectedHash: 'old' })).error, 'STALE');
  const echo = await update({ expectedHash: hash, description: 'Export' });
  assert.equal(echo.unchanged, true);
  assert.equal(echo.written, false);
  assert.equal((await pctx.store.readEntry(file)).raw, before.raw);
  assert.equal((await update({ description: 'Vector export' })).ok, true);
  assert.equal((await pctx.store.readEntry(file)).frontmatter.description, 'Vector export');
});

test('procedure log insertion needs a purpose even before the sources section', async t => {
  const { pctx, definitions } = await toolsEnv(t);
  const file = 'reference_exports.md';
  const body = 'Export in SVG.\n\n## Sources\nDesign manual';
  await pctx.store.writeRawEntry(file, { type: 'reference', body, use: { kind: 'procedure' } });
  const exec = { sessionId: 'reader', agent: { id: 'agent-1' } };
  const read = () => definitions.get('memory_read').execute({ file }, exec);
  const before = await read();
  for (const edit of [
    { content: 'One-off: PDF.\n' + body },
    { old_text: 'Export in SVG.', content: 'Export in SVG.\nOne-off: PDF.' },
    { content: body.replace('## Sources', 'One-off: PDF.\n## Sources') },
  ]) {
    const result = await definitions.get('memory_update').execute({ file, ...edit }, exec);
    assert.equal(result.error, 'PROCEDURE_APPEND');
    assert.equal((await read()).hash, before.hash);
  }
});

test('appending to a procedure needs a purpose, while a correction still applies directly', async t => {
  const { pctx, definitions } = await toolsEnv(t);
  const file = 'reference_exports.md';
  const old = 'Export in SVG.';
  const evidence = '\n\n## Observed Evidence\n- Export passed.\n\n## History\nOriginal format was PDF.';
  await pctx.store.writeRawEntry(file, {
    type: 'reference', body: old + evidence, use: { kind: 'procedure', verify: ['check export'] },
  });
  const exec = { sessionId: 'reader', agent: { id: 'agent-1' } };
  const read = () => definitions.get('memory_read').execute({ file }, exec);
  const update = args => definitions.get('memory_update').execute({ file, ...args }, exec);
  const before = await read();
  const more = old + '\nAnother successful export.';
  for (const args of [{ old_text: old, content: more }, { content: before.body.replace(old, more) }]) {
    const result = await update(args);
    assert.equal(result.error, 'PROCEDURE_APPEND');
    assert.equal(result.written, false);
  }
  assert.equal((await read()).hash, before.hash);
  assert.ok((await update({ old_text: old, content: 'Export in PNG.' })).ok);
  const changed = await read();
  assert.match(changed.body, /Export in PNG/);
  assert.ok((await update({ old_text: 'Export in PNG.', content: 'Export in PNG.\nEmbed the color profile.',
    why: 'Prevent mismatched colors on print exports.' })).ok);
  const after = await pctx.store.readEntry(file);
  assert.match(after.raw, /Embed the color profile/);
  assert.match(after.raw, /Export passed/);
  assert.match(after.raw, /Original format was PDF/);
});
