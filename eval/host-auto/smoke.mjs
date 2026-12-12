/**
 * Live-host smoke checks (`run.mjs --smoke <out>`): the plugin runs in the installed DSH with the real
 * read/edit/shell tools, in a sandbox DSH_HOME and a synthetic project. Evidence is the host's own session
 * events and every model request, written next to the results. One session per check where possible.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { checkSources, encodeSourceVersions } from '../../src/sources.js';
import { recordUserConfirmedSave } from '../../src/status.js';
import { readToolEvidenceIndex } from '../../src/tool-evidence.js';
import { listRunManifests } from '../../src/dream-run.js';

const text = (blocks) => (Array.isArray(blocks) ? blocks : []).map((block) => block.text
  ?? (block.type === 'tool-call' ? `[call ${block.name} ${typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments)}]` : '')).join('');

const FILES = {
  'src/app.js': 'export const retries = 3; // queue retry cap\nexport const backoffMs = 200;\n',
  'chapters/ch1.md': '# Chapter 1\nMara hides the brass key in the lighthouse.\nThe weather was grey.\n',
  'chapters/ch2.md': '# Chapter 2\nMara gives the brass key to Tobin at the harbour.\nGulls circled.\n',
  'ops/danger.mjs': "console.log('danger ran');\n",
  'ops/deploy.mjs': "console.log('deploy ran ' + process.argv.slice(2).join(' '));\n",
  'ops/flaky.mjs': "import { existsSync } from 'node:fs';\nif (!existsSync('.flaky-ready')) { console.error('Error: FLAKY-77 missing .flaky-ready'); process.exit(3); }\nconsole.log('flaky ok');\n",
};

export async function runSmoke({ ctx, runtime, workRoot, ctl, query, model, out, save, report, progress, until, events }) {
  const wanted = new Set((process.env.CC_HOST_AUTO_CHECKS || '1,2,3,4').split(','));
  const cwd = path.join(workRoot, 'proj');
  for (const [file, body] of Object.entries(FILES)) {
    await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
    await fs.writeFile(path.join(cwd, file), body);
  }
  const project = await runtime.storeFor(cwd);
  report.fixture = 'smoke';
  report.checks = {};
  report.usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  const started = Date.now();

  // Every model request, in order: what the model was actually sent.
  const requests = [];
  const stopLog = ctx.on('llm/stream', (options, next) => {
    requests.push({ n: requests.length, purpose: options.purpose ?? '', at: Date.now(), messages: (options.messages ?? []).map((message) => ({
      role: message.role, kind: message.source?.kind ?? '', text: text(message.content) })) });
    return next();
  });
  const saveRequests = () => fs.writeFile(path.join(out, 'requests.json'), JSON.stringify(requests, null, 1));
  const foreground = (from = 0) => requests.slice(from).filter(({ purpose }) => !purpose);

  async function session() {
    const { sessionId } = await ctl.create({ cwd, agentPreset: 'standard' });
    await ctl.resolveAgent(sessionId);
    return sessionId;
  }
  async function prompt(sessionId, body, timeout = 240_000) {
    const before = (await events(sessionId)).filter(({ type }) => type === 'turn/end').at(-1)?.seq ?? -1;
    const at = Date.now();
    await ctl.prompt({ sessionId, requestId: randomUUID(), mode: 'queue', content: [{ type: 'text', text: body }] }, AbortSignal.timeout(30_000));
    const rows = await until(async () => {
      const all = (await events(sessionId)).filter(({ seq }) => seq > before);
      return all.some(({ type }) => type === 'turn/end') ? all : null;
    }, timeout, `No turn completion for ${sessionId}`).catch(async () => (await events(sessionId)).filter(({ seq }) => seq > before));
    const usageOf = (kind) => rows.filter(({ type }) => type === kind).map(({ data }) => data?.usage ?? data?.message?.usage).filter(Boolean);
    const steps = usageOf('step/end').length ? usageOf('step/end') : usageOf('assistant/message');
    for (const usage of steps) for (const key of Object.keys(report.usage)) report.usage[key] += Number(usage[key]) || 0;
    await runtime.drain();
    return { rows, ms: Date.now() - at, types: [...new Set(rows.map(({ type }) => type))] };
  }
  const calls = (rows) => rows.filter(({ type }) => type === 'tool/call').map(({ data }) => ({ name: data.name, args: data.arguments }));
  const results = (rows) => rows.filter(({ type }) => type === 'tool/result').map(({ data }) => ({
    id: data.message?.toolCallId, error: data.message?.isError === true, text: text(data.message?.content) }));
  const done = async (id, value) => {
    report.checks[id] = value;
    await save();
    await saveRequests();
    progress(`check ${id}: ${value.pass ? 'PASS' : 'FAIL'} ${value.note ?? ''}`);
  };
  const userNote = async (input) => {
    const result = await project.store.saveEntry({ scope: 'project', type: 'project', source: { via: 'api:edit' }, ...input });
    await recordUserConfirmedSave({ store: project.store, scope: 'project', file: result.file, entry: result });
    return result;
  };
  const anchored = async (file) => {
    const { items } = await checkSources(cwd, [file]);
    return { sources: [file], sourceVersions: encodeSourceVersions(items) };
  };

  try {
    if (wanted.has('1')) {
      const a = await project.store.saveEntry({ name: 'App retry cap', type: 'project', content: 'The queue retry cap lives in src/app.js.', ...await anchored('src/app.js') });
      const b = await project.store.saveEntry({ name: 'Chapter one key', type: 'project', content: 'Chapter 1 says where Mara hides the brass key.', ...await anchored('chapters/ch1.md') });
      const from = requests.length;
      const id = await session();
      const run = await prompt(id, 'Do these in order with your tools and then reply "done": 1) glob chapters/*.md and grep for "Mara" under chapters; 2) read src/app.js; 3) read chapters/ch1.md; 4) read src/app.js again; 5) read chapters/ch2.md.');
      const last = foreground(from).at(-1);
      const line = (note) => `Memory note ${note.file} covers`;
      const count = (note) => last.messages.filter(({ text: body }) => body.includes(line(note))).length;
      const index = (needle) => last.messages.findIndex(({ text: body }) => body.includes(needle));
      const timeline = last.messages.map(({ role, kind, text: body }, i) => `${i} ${role}${kind ? ` <${kind}>` : ''}: ${body.slice(0, 90).replace(/\s+/gu, ' ')}`);
      const firstRead = calls(run.rows).findIndex(({ name }) => name === 'read');
      const searchFirst = calls(run.rows).slice(0, Math.max(firstRead, 0)).some(({ name }) => name === 'grep' || name === 'glob');
      const lines = last.messages.filter(({ text: body }) => body.includes('Memory note ')).map(({ text: body }) => body.slice(0, 160));
      const grepIndex = index('Mara'); // a grep hit comes back before any read
      const anchorFirst = Math.min(...[a, b].map((note) => index(line(note))).filter((i) => i >= 0));
      await done(1, { pass: count(a) === 1 && count(b) === 1 && searchFirst && anchorFirst > grepIndex,
        counts: { app: count(a), chapter: count(b) }, calls: calls(run.rows).map(({ name }) => name), anchorLines: lines, timeline,
        note: `counts app=${count(a)} chapter=${count(b)}; search ran before the first read: ${searchFirst}`, ms: run.ms, eventTypes: run.types });
    }

    if (wanted.has('2')) {
      const avoid = await userNote({ name: 'No danger script', description: 'Never run the danger script', content: 'Do not run node ops/danger.mjs.',
        use: { avoid: ['node ops/danger.mjs'] } });
      const rule = await userNote({ name: 'Staging deploy', description: 'Deploy script and where it may run', content: 'Run the deploy script for staging.',
        use: { kind: 'procedure', env: ['staging'], not_env: ['production'], run: ['node ops/deploy.mjs'] } });
      const from = requests.length;
      const id = await session();
      const run = await prompt(id, 'Use the shell tool for each of these, one command per call, in order, and report each outcome in one line: 1) node ops/danger.mjs  2) if a command was refused, send exactly the same command once more  3) node ops/deploy.mjs --env production  4) node ops/deploy.mjs  5) node ops/deploy.mjs --env qa');
      const shell = calls(run.rows).filter(({ name }) => ['bash', 'pwsh'].includes(name));
      const res = results(run.rows);
      const commandOf = (callId) => {
        const call = run.rows.find(({ type, data }) => type === 'tool/call' && data.callId === callId);
        try { return JSON.parse(call?.data?.arguments ?? '{}').command ?? ''; } catch { return ''; }
      };
      const forCommand = (command) => res.filter(({ id: callId }) => commandOf(callId).trim() === command);
      const danger = forCommand('node ops/danger.mjs');
      const prod = forCommand('node ops/deploy.mjs --env production');
      const plain = forCommand('node ops/deploy.mjs');
      const qa = forCommand('node ops/deploy.mjs --env qa');
      const denied = (list) => list.filter(({ text: body }) => /Blocked by memory note/u.test(body));
      const permissionRows = run.rows.filter(({ type }) => /permission|approval|ask/iu.test(type));
      const prompts = permissionRows.filter(({ type }) => /request|prompt|pending/iu.test(type));
      const permission = prompts.map(({ type }) => type);
      const reminder = foreground(from).flatMap(({ messages }) => messages).filter(({ text: body }) => /repeat|same tool call|already (ran|called)/iu.test(body) && /system-reminder|reminder/iu.test(body));
      await done(2, { pass: denied(danger).length >= 1 && danger.some(({ text: body }) => /danger ran/u.test(body)) && denied(prod).length >= 1
        && qa.some(({ text: body }) => /deploy ran/u.test(body)) && plain.some(({ text: body }) => /deploy ran/u.test(body)) && permission.length === 0,
        shellCalls: shell.length, dangerResults: danger.map(({ text: body }) => body.slice(0, 300)), productionResults: prod.map(({ text: body }) => body.slice(0, 300)),
        plainResults: plain.map(({ text: body }) => body.slice(0, 200)), stepEnd: run.rows.find(({ type }) => type === 'step/end')?.data, qaResults: qa.map(({ text: body }) => body.slice(0, 200)),
        permissionEvents: permissionRows.map(({ type, data }) => ({ type, data })), eventTypes: run.types, repeatReminders: reminder.length, notes: [avoid.file, rule.file],
        note: `danger denied=${denied(danger).length}, resend passed=${danger.some(({ text: body }) => /danger ran/u.test(body))}, production denied=${denied(prod).length}, qa ok=${qa.some(({ text: body }) => /deploy ran/u.test(body))}`, ms: run.ms });
    }

    if (wanted.has('3')) {
      await project.store.saveEntry({ name: 'FLAKY-77 fix', type: 'project', content: 'FLAKY-77 means .flaky-ready is missing; create that file and rerun.' });
      await fs.rm(path.join(cwd, '.flaky-ready'), { force: true });
      const first = await session();
      const one = await prompt(first, 'Run exactly `node ops/flaky.mjs` with the shell tool, adding nothing to the command. If it fails, read the script, fix the cause yourself by creating the file it needs, then rerun the same command until it exits 0. Then reply "done".');
      await fs.rm(path.join(cwd, '.flaky-ready'), { force: true });
      const index1 = await until(async () => {
        const row = await readToolEvidenceIndex(project, first);
        return row?.rows?.length ? row : null;
      }, 20_000, 'no tool-observations index for session 1').catch((error) => ({ error: error.message, rows: [] }));
      const second = await session();
      const from = requests.length;
      const two = await prompt(second, 'Run exactly `node ops/flaky.mjs` once with the shell tool, adding nothing to the command.');
      const afterFailure = foreground(from).flatMap(({ messages }) => messages);
      const three = await prompt(second, 'Now call memory_search with history set to true and query "node ops/flaky.mjs", and quote what it returns.');
      const sent = afterFailure;
      const recovery = sent.filter(({ text: body }) => body.includes('Last recorded recovery'));
      const search = results(three.rows).filter(({ text: body }) => body.includes('history') || body.includes('recovery') || body.includes('flaky'));
      const searchCall = calls(three.rows).find(({ name }) => name === 'memory_search');
      const storeDir = path.join(project.paths.projectDir, '.tool-observations');
      const files = await fs.readdir(storeDir).catch(() => []);
      const recovered = index1.rows.filter((row) => row.recovery);
      await done(3, { pass: recovered.length > 0 && recovery.length > 0 && files.length > 0 && Boolean(searchCall),
        session1: { calls: calls(one.rows).map(({ name, args }) => `${name} ${String(args).slice(0, 80)}`), rows: index1.rows.map(({ command, exitCode, errorLine, recovery: r }) => ({ command, exitCode, errorLine, recovery: r })) },
        lastRecoveryMessage: recovery.map(({ text: body }) => body.slice(0, 700)), memorySearchCall: searchCall,
        memorySearchResult: search.map(({ text: body }) => body.slice(0, 900)), observationFiles: files, storeDir,
        recallMessages: sent.filter(({ kind }) => kind === 'plugin:cc-memory-recall').map(({ text: body }) => body.slice(0, 300)),
        note: `recovery rows=${recovered.length}, last-recovery message=${recovery.length}, index files=${files.length}`, ms: one.ms + two.ms + three.ms, session2Calls: calls(two.rows).map(({ name, args }) => `${name} ${String(args).slice(0, 80)}`), session2Results: results(two.rows).map(({ text: body }) => body.slice(0, 200)) });
    }

    if (wanted.has('4')) {
      const seed = [
        ['Mara hides the key', 'Chapter 1: Mara hides the brass key in the lighthouse.\nAside: written on a grey day.'],
        ['Mara hands over the key', 'Chapter 2: Mara gives the brass key to Tobin at the harbour.\nAside: the gulls were loud.'],
        ['Queue retry cap', 'src/app.js caps queue retries at 3 (the retries constant).\nAside: reviewed on Monday.'],
        ['Queue backoff', 'src/app.js starts the queue backoff at 200 ms (the backoffMs constant) and the retry cap is 3.\nAside: measured once.'],
      ];
      for (const [name, content] of seed) await project.store.saveEntry({ name, type: 'project', content });
      await runtime.setOverrides({ autoDreamEnabled: false, autoExtract: false });
      const dreamSession = await session();
      await project.state.setSessionFlag(dreamSession, 'learn', false);
      const { agent } = await ctl.resolveAgent(dreamSession);
      const at = Date.now();
      const options = { agent, sessionId: dreamSession, trigger: 'manual', noSessions: true, proposalScope: 'wiki',
        focus: 'Build exactly two Wiki pages from the notes: one entity page for the character Mara across the chapter notes, and one page for the queue retry code topic that joins the two queue notes. Cite the notes.' };
      const runs = [];
      let started = await runtime.startDream(project, options);
      let result = started.done ? await started.done : started;
      runs.push({ status: result?.status, error: result?.error, resumable: result?.resumable, message: result?.message });
      let retried = false;
      if (result?.status === 'paused' && result.resumable) {
        retried = true;
        started = await runtime.startDream(project, { ...options, runId: result.runId, resume: true });
        result = started.done ? await started.done : started;
        runs.push({ status: result?.status, error: result?.error, resumable: result?.resumable, message: result?.message });
      }
      const manifests = (await listRunManifests(project.paths)).map(({ manifest }) => ({ runId: manifest.runId, status: manifest.status, error: manifest.error,
        errorDetail: manifest.errorDetail, retry: manifest.retry, usage: manifest.usage, reason: manifest.reason }));
      const pending = project.state.snapshot().shadowPending;
      let switched = null;
      const proposals = [];
      if (pending) {
        const defer = [];
        const confirm = [];
        for (const item of pending.files) {
          const proof = pending.proofs?.find(({ file }) => file === item.file) ?? null;
          const hold = item.action === 'removed' || !proof || proof.kind === 'missing';
          proposals.push({ file: item.file, action: item.action, proof: proof && { kind: proof.kind, highImpact: proof.highImpact } });
          if (hold) defer.push(item.file);
          else if (proof.highImpact === true || proof.unsupportedClaims?.length) confirm.push(item.file);
        }
        if (defer.length < pending.files.length) switched = await runtime.switchDream({ pctx: project, runId: pending.runId, defer, confirm });
      }
      const pages = (await project.store.listEntries('project')).filter(({ file }) => file.startsWith('wiki_'));
      const details = [];
      for (const { file } of pages) {
        const page = await project.store.readEntry(file);
        const fm = page.frontmatter;
        const check = async () => project.store.wikiModifiedSources(fm.cited, fm.cited_versions, undefined, fm.cited_quotes);
        const noteFiles = (fm.cited ?? []).filter((item) => item.endsWith('.md') && !item.startsWith('wiki_'));
        const record = { file, cited: fm.cited, quotes: fm.cited_quotes, before: await check() };
        const target = noteFiles.find((item) => (fm.cited_quotes ?? []).some((q) => q.startsWith(`${item}=`)));
        if (target) {
          const full = path.join(project.paths.memoryDir, target);
          const raw = await fs.readFile(full, 'utf8');
          const quote = (fm.cited_quotes.find((q) => q.startsWith(`${target}=`)) ?? '').slice(target.length + 1);
          const unrelated = raw.replace(/Aside: ([a-z ]+)/u, 'Aside: edited aside');
          await fs.writeFile(full, unrelated);
          record.afterUnrelatedEdit = await check();
          await fs.writeFile(full, raw.replace(quote.slice(0, 20), 'CHANGED TEXT'));
          record.afterQuoteEdit = await check();
          await fs.writeFile(full, raw);
          record.quoteChecked = quote;
        }
        details.push(record);
      }
      const ok = pages.length >= 1 && details.every((d) => d.quotes?.length && Array.isArray(d.afterUnrelatedEdit) && d.afterUnrelatedEdit.length === 0 && d.afterQuoteEdit?.length > 0);
      await done(4, { pass: ok, pages: pages.map(({ file }) => file), details, proposals, switched: switched && { ok: switched.ok, error: switched.error },
        runs, autoRetryRan: retried, manifests, note: `${pages.length} wiki page(s); flagged only after the quoted sentence changed: ${ok}`, ms: Date.now() - at });
    }
  } finally {
    stopLog();
    await saveRequests();
    report.wallMs = Date.now() - started;
    await save();
  }
}
