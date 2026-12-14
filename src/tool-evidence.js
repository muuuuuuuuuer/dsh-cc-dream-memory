import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { writeJsonAtomic } from './atomic-file.js';
import { untilAborted } from './async-io.js';
import { withFileLock } from './lock.js';
import { physicalToolResults } from './tool-results.js';
import { projectSessions } from './project-sessions.js';
import { mapNoteFiles } from './async-io.js';
import { scanSecrets } from './secrets.js';
import { expandQueryTerms } from './recall-aliases.js';
import { isStopTerm } from './retrieval-terms.js';
import { tokenize } from './policy.js';
import { declaredEnvironments } from './memory-applicability.js';
import { isDelegated } from './session-kind.js';
import { eventText, isInjectedEvent } from './citation.js';
import { editedPaths, isErrorResult, looksPasted, parseToolArguments, toolCallIdOf } from './session-events.js';
import { commandKey } from './recall-events.js';
import { passiveExcerpt } from './correction-coverage.js';

const INDEX_VERSION = 4;
const MAX_EDITS = 400;
const ERROR_LINE = /^\s*(?:\[error\]|error\b|fatal\b|failed\b|npm ERR!|[A-Za-z]{2,}(?:Error|Exception)\s*:)/iu;
const REFRESH_LIMIT = 24;
const indexCache = new Map();
const scanOffsets = new Map();
const MAX_RESULTS = 12;
const HISTORICAL = /decided|tested|决定|试过|最近|上次|曾经|历史|实际|超时|退出码|报错|错误码|输出|结果|有没有用|是否有效|复盘|应先运行|获批后|批准后|after approval|给出.{0,14}命令|执行过|试过|last|latest|previous|prior|histor(?:y|ical)|observed|timed? ?out|exit(?: code)?|output|ran|worked|what happened|(?:which|what) command|what (?:fixed|failed)|did .+ work/iu;
const OPERATIONAL = /命令|运行|执行|同步|验证|检查|修复|超时|退出码|错误码|重建|批量|持锁|\brun\b|\bsync\b|verify|check|fix|timeout|exit|command|rebuild|output|tool|error|lock|job|fail|[A-Z]{2,}-\d+/iu;
const LATEST = /最近|上一次|最新|last\b|latest\b|most recent/iu;
const DECISION_QUERY = /决定|定下来|试过|尝试过|是否批准|有无批准|decided|approved|tried|tested/iu;
const SUCCESS = /成功|通过|succeed|success|passed|completed/iu;
const IGNORE = new Set('the was were have has is are how can when which what where tool run env environment staging stage production prod unknown json return only field fields used use command and for from previous latest result'.split(' '));
const EXTRA_TERMS = [
  [/同步|\bsync\b/iu, 'sync'],
  [/重建索引|重编索引|reindex/iu, 'index rebuild reindex'],
  [/修复|修好|fix|repair/iu, 'repair fix'],
  [/检查|验证|校验|verify/iu, 'check verify'],
  [/阈值|上限|最长|threshold/iu, 'limit threshold'],
];
const digest = (text) => createHash('sha256').update(text).digest('hex');
const termKey = (text) => digest(text).slice(0, 16);
const indexFile = (pctx, id) => path.join(pctx.paths.projectDir, '.tool-observations', digest(id) + '.json');
const order = (a, b) => b.time - a.time || a.sessionId.localeCompare(b.sessionId) || b.seq - a.seq;
const evidenceTokens = (text) => [...new Set([
  ...[...tokenize(text)].filter((term) => !term.startsWith('u:')),
  ...[...text.toLowerCase().matchAll(/[\p{L}\p{N}_]+(?:[-.][\p{L}\p{N}_]+)+/gu)].map(([term]) => 'id:' + term),
])];
const exactTokens = (text) => evidenceTokens(text).filter(term => !IGNORE.has(term.slice(2)));

function canonicalEnvironment(value) {
  const name = value.toLowerCase();
  if (['stage', 'staging', 'preprod', 'pre-production'].includes(name)) return 'staging';
  if (['prod', 'production'].includes(name)) return 'production';
  return name;
}

function explicitEnvironments(text) {
  return [...text.matchAll(/(?:^|\s)--env(?:ironment)?(?:=|\s+)["']?([a-z][a-z0-9_-]*)/giu)]
    .map(([, env]) => canonicalEnvironment(env));
}

function knownEnvironments(mask) {
  return ['staging', 'production', 'preview', 'local'].filter((_, bit) => mask & (1 << bit));
}

function sourceScope({ command, rawOutput }) {
  const reported = [...rawOutput.matchAll(/^\s*environment\s*:\s*([a-z][a-z0-9_-]*)\s*$/gimu)]
    .map(([, env]) => canonicalEnvironment(env));
  const declared = new Set([...explicitEnvironments(command), ...reported]);
  if (declared.size > 1) return null;
  const inferred = knownEnvironments(declaredEnvironments(command));
  return declared.values().next().value ?? (inferred.length > 1 ? null : inferred[0] ?? '');
}

function requestedEnvironments(text, rows, fallback) {
  const found = new Set([...knownEnvironments(declaredEnvironments(text)), ...explicitEnvironments(text)]);
  const known = new Set(['qa', 'uat', 'test', 'dev', 'canary', 'sandbox', ...rows.map(({ scope }) => scope)]);
  for (const [, name] of text.matchAll(/\bin\s+([a-z][a-z0-9_-]*)(?=\s*[?.!,]|\s*$)/giu)) {
    if (!['history', 'general', 'details', 'context'].includes(name.toLowerCase())) found.add(canonicalEnvironment(name));
  }
  for (const [, name] of text.matchAll(/\b([a-z][a-z0-9_-]*)\s*(?:environment\b|环境)/giu)) if (!IGNORE.has(name.toLowerCase()) && !['the', 'an', 'your', 'this'].includes(name.toLowerCase())) found.add(canonicalEnvironment(name));
  for (const token of text.toLowerCase().match(/[a-z][a-z0-9_-]*/gu) ?? []) if (known.has(token)) found.add(token);
  return found.size ? found : new Set(knownEnvironments(fallback));
}

function operationOf(command) {
  const operation = command.replace(/(?:^|\s)--(?:env(?:ironment)?|batch-size|timeout)(?:=|\s+)(?:"[^"]*"|'[^']*'|\S+)/giu, ' ')
    .replace(/(?:^|\s)--(?:verbose|quiet)(?=\s|$)/giu, ' ');
  return digest(operation.trim().replace(/\s+/gu, ' ').toLowerCase());
}

const eligibleSource = (pctx, id, flags) => {
  const current = pctx.state?.flagsOf?.(id);
  return !flags?.[id]?.isolate && flags?.[id]?.learn !== false && !current?.isolate && current?.learn !== false;
};

function safeResult({ command, rawOutput }) {
  return command && rawOutput && rawOutput.length <= 32_000
    && scanSecrets(command + '\n' + rawOutput).matches.length === 0;
}

const oneLine = (text, limit) => String(text ?? '').replace(/\s+/gu, ' ').trim().slice(0, limit);

/** The raw line that says what went wrong: the first error-looking line, else the last line of a failed output. */
function errorLineOf(rawOutput, failed) {
  const lines = rawOutput.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line && !/^\[exit code: -?\d+\]$/u.test(line));
  return oneLine(lines.find((line) => ERROR_LINE.test(line)) ?? (failed ? lines.at(-1) : ''), 160);
}

function indexRow(result) {
  const { seq, time, exitCode, failed, invocation, outputHash } = result;
  const scope = sourceScope(result);
  if (scope === null) return null;
  const errorLine = errorLineOf(result.rawOutput, failed);
  return { seq, time, exitCode, failed, invocation, outputHash, scope, operation: operationOf(result.command),
    command: oneLine(result.command, 240), ...(errorLine ? { errorLine } : {}),
    commandTerms: evidenceTokens(result.command).map(termKey), terms: evidenceTokens(result.rawOutput).slice(0, 450).map(termKey) };
}

export async function readToolEvidenceIndex(pctx, id) {
  try {
    const file = indexFile(pctx, id);
    const stat = await fs.stat(file);
    const revision = [stat.mtimeMs, stat.ctimeMs, stat.size].join('/');
    const cached = indexCache.get(file);
    if (cached?.revision === revision) return cached.index;
    const index = JSON.parse(await fs.readFile(file, 'utf8'));
    if (index.version !== INDEX_VERSION || index.id !== id || !Number.isSafeInteger(index.throughSeq)
      || !Array.isArray(index.rows) || !Array.isArray(index.statements)) return null;
    indexCache.set(file, { revision, index });
    if (indexCache.size > 1024) indexCache.delete(indexCache.keys().next().value);
    return index;
  } catch {
    return null;
  }
}

// A user turn is evidence of what was said. Whether it is a decision,
// question or exception depends on the surrounding conversation.
function userText(event) {
  if (event?.type !== 'user/message' || isInjectedEvent(event)) return '';
  const raw = eventText(event);
  return raw.trim() && raw.length <= 6000 && !looksPasted(raw) && !scanSecrets(raw).matches.length ? raw : '';
}

function indexedStatement(event) {
  const raw = userText(event);
  if (!raw) return null;
  return { seq: event.seq, time: Number(event.time) || 0, scope: knownEnvironments(declaredEnvironments(raw)),
    terms: evidenceTokens(raw).map(termKey), hash: digest(raw) };
}

async function readSnapshot(query, id, signal, sameProject = () => true) {
  const snapshot = await untilAborted(query.readSession(id), signal);
  const header = snapshot?.session;
  if (!Array.isArray(snapshot?.events) || isDelegated(header)
    || (header?.id && header.id !== id) || (header?.cwd && !sameProject(header.cwd))) return null;
  const inherited = Number.isSafeInteger(snapshot.inheritedEventCount) ? Math.max(0, snapshot.inheritedEventCount) : 0;
  return snapshot.events.slice(inherited);
}

/** Files the agent changed with an edit tool whose call did not fail, with the seq of the result. */
function editedFiles(events) {
  const calls = new Map();
  const edits = [];
  for (const event of events) {
    if (isInjectedEvent(event)) continue;
    if (event.type === 'tool/call') {
      const files = editedPaths(event.data?.name, parseToolArguments(event));
      const id = toolCallIdOf(event);
      if (id && files.length) calls.set(id, files);
    } else if (event.type === 'tool/result') {
      const files = calls.get(toolCallIdOf(event));
      const data = event.data ?? {};
      const failed = isErrorResult(event);
      if (files && !failed) edits.push({ seq: event.seq, time: Number(event.time) || 0, files: files.slice(0, 6) });
    }
  }
  return edits;
}

/**
 * For every failed command with a later exit-0 run of the same command in the session, keep what the agent
 * did in between (other commands with their exit codes, and edited files): how it was fixed.
 */
export function linkRecoveries(rows, edits) {
  const ordered = [...rows].sort((a, b) => a.seq - b.seq);
  const keys = new Map(ordered.map((row) => [row, row.command ? commandKey(row.command) : '']));
  for (const row of ordered) {
    const key = keys.get(row);
    if (!row.failed || row.recovery || !key) continue;
    const fixed = ordered.find((later) => later.seq > row.seq && !later.failed && later.exitCode === 0 && keys.get(later) === key);
    if (!fixed) continue;
    const between = [
      ...ordered.filter((item) => item.seq > row.seq && item.seq < fixed.seq && keys.get(item) !== key && item.command)
        .map((item) => ({ seq: item.seq, command: item.command, exitCode: item.exitCode })),
      ...edits.filter((edit) => edit.seq > row.seq && edit.seq < fixed.seq).map((edit) => ({ seq: edit.seq, edited: edit.files })),
    ].sort((a, b) => a.seq - b.seq).slice(-4).map(({ seq: _seq, ...action }) => action);
    if (between.length > 0) row.recovery = { seq: fixed.seq, actions: between };
  }
  return rows;
}

async function indexEvents(pctx, id, events, { throughSeq = Infinity, signal } = {}) {
  const bounded = events.filter(({ seq }) => Number.isSafeInteger(seq) && seq <= throughSeq).sort((a, b) => a.seq - b.seq);
  const last = bounded.at(-1)?.seq;
  if (!Number.isSafeInteger(last) || signal?.aborted || !eligibleSource(pctx, id)) return null;
  const file = indexFile(pctx, id);
  return withFileLock(file + '.lock', async () => {
    if (signal?.aborted || !eligibleSource(pctx, id)) return null;
    let earlier = await readToolEvidenceIndex(pctx, id);
    const tail = digest(JSON.stringify(bounded.at(-1)));
    if (earlier && earlier.throughSeq > last && Number.isFinite(throughSeq)) return earlier;
    const oldTail = earlier && bounded.find(({ seq }) => seq === earlier.throughSeq);
    if (earlier && (!oldTail || earlier.tail !== digest(JSON.stringify(oldTail)))) earlier = null;
    if (earlier?.throughSeq === last) return earlier;
    const rows = physicalToolResults(bounded, { minSeq: (earlier?.throughSeq ?? -1) + 1 }).filter(safeResult).map(indexRow).filter(Boolean);
    const statements = bounded.filter(({ seq }) => seq > (earlier?.throughSeq ?? -1)).map(indexedStatement).filter(Boolean);
    const edits = [...(earlier?.edits ?? []), ...editedFiles(bounded.filter(({ seq }) => seq > (earlier?.throughSeq ?? -1)))].slice(-MAX_EDITS);
    const index = { version: INDEX_VERSION, id, throughSeq: last, tail, rows: linkRecoveries([...(earlier?.rows ?? []), ...rows], edits), edits,
      statements: [...(earlier?.statements ?? []), ...statements] };
    await writeJsonAtomic(file, index);
    return index;
  }, { strict: true, waitMs: 300, reclaimDeadOwner: true });
}

/** Index a durable turn. Existing projects also backfill from native history on demand. */
export async function indexToolEvidence({ ctx, pctx, sessionId, throughSeq }) {
  const query = ctx.get?.('sessionQuery');
  if (typeof query?.readSession !== 'function' || !eligibleSource(pctx, sessionId)) return;
  const signal = AbortSignal.timeout(2500);
  const events = await readSnapshot(query, sessionId, signal);
  if (events?.length) await indexEvents(pctx, sessionId, events, { throughSeq, signal });
}

function rankRows(rows, text, { latest, scope }) {
  const exact = exactTokens(text);
  const actionTerms = EXTRA_TERMS.filter(([pattern]) => pattern.test(text))
    .map(([, words]) => exactTokens(words));
  const inferred = [...expandQueryTerms(text).expanded, ...actionTerms.flat()];
  const strong = new Set(exact.map(termKey));
  const soft = new Set(inferred.filter((term) => !IGNORE.has(term.slice(2))).map(termKey));
  const specificity = new Set(exact.filter((term) => term.startsWith('id:') || /\d/u.test(term)).map(termKey));
  const selected = [];
  for (const row of rows) {
    if ((scope.size > 0 && !scope.has(row.scope)) || (latest && (row.failed || row.exitCode !== 0))) continue;
    const commands = new Set(row.commandTerms);
    const output = new Set(row.terms);
    const hits = [...strong].filter((term) => commands.has(term) || output.has(term));
    const related = [...soft].filter((term) => !strong.has(term) && (commands.has(term) || output.has(term)));
    if (!hits.length || (hits.length === 1 && !related.length && !specificity.has(hits[0]))) continue;
    const score = hits.reduce((n, term) => n + (specificity.has(term) ? 7 : commands.has(term) ? 3 : 2), 0) + related.length;
    selected.push({ ...row, score });
  }
  selected.sort((a, b) => b.score - a.score || order(a, b));
  if (latest) {
    const byScope = new Map();
    for (const row of selected) {
      const scoped = byScope.get(row.scope) ?? [];
      scoped.push(row);
      byScope.set(row.scope, scoped);
    }
    // Recheck the newest matching occurrence first, with older occurrences
    // available if a referenced event is gone at delivery.
    const scopedRanks = [...byScope.values()].map((scoped) => {
      const qualifiers = [...text.matchAll(/--([a-z][a-z0-9-]*)(?:=|\s+)([a-z0-9._-]+)/giu)]
        .filter(([, flag]) => !['env', 'environment'].includes(flag.toLowerCase()))
        .flatMap(([, flag, value]) => exactTokens(flag + ' ' + value)).map(termKey);
      const matching = scoped.filter((row) => qualifiers.every((key) => row.commandTerms.includes(key)));
      return matching.filter((row) => row.operation === matching[0]?.operation).sort(order);
    });
    return scopedRanks.flatMap((rank) => rank.slice(0, 1)).concat(scopedRanks.flatMap((rank) => rank.slice(1, 4)));
  }
  const bySession = new Map();
  for (const row of selected) {
    const key = JSON.stringify([row.sessionId, row.scope]);
    const related = bySession.get(key) ?? [];
    related.push(row);
    bySession.set(key, related);
  }
  // Keep a nearby related result with a hit, so a command and the failed
  // or successful recheck can remain linked by their original session.
  const requestedActions = actionTerms.map((terms) => {
    const keys = terms.map(termKey);
    return selected.find((row) => keys.some((key) => row.commandTerms.includes(key)));
  }).filter(Boolean);
  const picked = new Set();
  for (const row of [...requestedActions, ...selected]) {
    if (picked.has(row)) continue;
    picked.add(row);
    const related = bySession.get(JSON.stringify([row.sessionId, row.scope]));
    const companion = related.filter((item) => !picked.has(item))
      .sort((a, b) => Math.abs(a.seq - row.seq) - Math.abs(b.seq - row.seq))[0];
    if (companion) picked.add(companion);
    if (picked.size >= MAX_RESULTS + 4) break;
  }
  return [...picked];
}

function sourceExcerpt(rawOutput, text) {
  const lines = rawOutput.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  if (lines.join('\n').length <= 480) return lines.join('\n');
  const terms = new Set(exactTokens(text));
  const picked = lines.map((line, index) => ({
    line, index, score: exactTokens(line).filter((term) => terms.has(term)).length,
  })).sort((a, b) => b.score - a.score || a.index - b.index).slice(0, 3).sort((a, b) => a.index - b.index);
  return picked.map(({ line }) => line.length <= 150 ? line : line.slice(0, 100) + ' … ' + line.slice(-45)).join('\n');
}

// Explicit history queries rank both kinds of evidence in the same pool.
// A word in a query is a search term, never an implicit exclusion by intent,
// target environment or success. Exact identifiers carry extra weight.
function matchesRun(row, { command, exitCode, failed }) {
  if (row.user) return command === undefined && failed === undefined && exitCode === undefined;
  return (exitCode === undefined || exitCode === row.exitCode)
    && (failed === undefined || failed === row.failed)
    && (!command || oneLine(row.command, Infinity).toLowerCase().includes(oneLine(command, Infinity).toLowerCase()));
}

function rankHistory(indexes, rows, text, filters) {
  const terms = evidenceTokens(text);
  const literal = 'id:' + text.trim().toLowerCase();
  const wanted = new Map((terms.includes(literal) ? [literal] : terms)
    .map(token => [termKey(token), token.startsWith('id:') ? 6 : isStopTerm(token) ? 0.2 : 1]));
  const candidates = [];
  const add = (row, terms) => {
    let score = 0;
    for (const key of new Set(terms)) score += wanted.get(key) ?? 0;
    if (score) candidates.push({ ...row, score });
  };
  for (const row of rows) add(row, [...row.commandTerms, ...row.terms]);
  for (const { id, statements } of indexes) {
    for (const row of statements) {
      if (Array.isArray(row?.terms) && Number.isSafeInteger(row.seq)) {
        add({ ...row, sessionId: id, user: true }, row.terms);
      }
    }
  }
  return candidates.filter(row => matchesRun(row, filters)).sort((a, b) =>
    filters.order === 'oldest' ? order(b, a) : filters.order === 'newest' ? order(a, b) : b.score - a.score || order(a, b));
}

// One contiguous window. A snippet must not join separate clauses into
// an apparent statement. The original remains addressable by session#seq.
function preview(raw, query, field) {
  if (raw.length <= 560) return { [field]: raw };
  const lower = raw.toLowerCase();
  let at = lower.indexOf(query.trim().toLowerCase());
  if (at < 0) {
    const token = searchSeeds(query).find(term => lower.includes(term));
    if (token) at = lower.indexOf(token);
  }
  const start = Math.max(0, Math.min(at - 160, raw.length - 560));
  return { [field]: raw.slice(start, start + 560), truncated: true };
}

function readObservation(event, tools, maxChars) {
  const raw = userText(event);
  if (raw) return { role: 'user', quote: raw };
  const tool = tools.get(event.seq);
  if (!tool || !safeResult(tool) || tool.command.length > maxChars || sourceScope(tool) === null) return null;
  return { role: 'tool-result', command: tool.command, exitCode: tool.exitCode, failed: tool.failed,
    output: tool.rawOutput.slice(0, maxChars), truncated: tool.rawOutput.length > maxChars };
}

// Bound context to this session. User turns and tool results follow the
// exact-read policy. An assistant reply is displayed as context only.
function nearbyObservations(events, anchor, tools, id, maxChars) {
  const index = events.indexOf(anchor);
  const found = [];
  for (const direction of [-1, 1]) {
    let remaining = Math.floor(maxChars / 2);
    const side = [];
    for (let i = index + direction; events[i] && side.length < 2 && Math.abs(i - index) <= 12; i += direction) {
      const event = events[i];
      if (!Number.isSafeInteger(event.seq)) continue;
      let data = readObservation(event, tools, maxChars);
      // A reply such as "yes" needs the question. Assistant prose is
      // context only, never an indexed fact or a tool result.
      if (event.type === 'assistant/message' && !isInjectedEvent(event)) {
        const text = eventText(event);
        if (text.trim() && text.length <= 1500 && !scanSecrets(text).matches.length) {
          data = { role: 'assistant', contextOnly: true, quote: text };
        }
      }
      if (!data) continue;
      const item = { reference: id + '#' + event.seq, time: event.time, ...data };
      const size = JSON.stringify(item).length;
      if (size > remaining) {
        side.push({ reference: item.reference, time: item.time, role: data.role, omitted: true });
        break;
      }
      side.push(item);
      remaining -= size;
    }
    found.push(...(direction < 0 ? side.reverse() : side));
  }
  return found;
}

function searchSeeds(text) {
  return evidenceTokens(text).filter(term => !isStopTerm(term))
    .map(token => token.slice(2)).sort((a, b) => b.length - a.length);
}

async function sourceShortlist(query, eligible, text, signal, projectDir) {
  if (eligible.length <= REFRESH_LIMIT) return eligible;
  const recent = eligible.slice(0, 8);
  const offset = Math.max(8, scanOffsets.get(projectDir) ?? 8);
  const rotating = eligible.slice(offset, offset + REFRESH_LIMIT);
  scanOffsets.set(projectDir, offset + REFRESH_LIMIT >= eligible.length ? 8 : offset + REFRESH_LIMIT);
  if (scanOffsets.size > 64) scanOffsets.delete(scanOffsets.keys().next().value);
  const allowed = new Map(eligible.map((row) => [row.id, row]));
  // Native search is a cold-start shortcut. Keep the literal query and
  // distinctive tokens, including Chinese bigrams and short product codes.
  const literal = text.trim();
  const seeds = [...new Set([...(literal.length <= 80 ? [literal] : []), ...searchSeeds(text)])].slice(0, 4);
  const pages = typeof query.searchSessions !== 'function' ? [] : await Promise.all(seeds.map((seed) => untilAborted(query.searchSessions({
    query: seed, limit: 8, sessionFilters: [{ kind: 'id', values: [...allowed.keys()] }],
  }, { signal }), signal).catch(() => null)));
  const picked = new Set([...recent.map(({ id }) => id),
    ...pages.flatMap((page) => page?.items?.map((hit) => hit.header?.id) ?? []).filter((id) => allowed.has(id))]);
  for (const { id } of [...rotating, ...eligible]) {
    if (picked.size >= REFRESH_LIMIT) break;
    picked.add(id);
  }
  return [...picked].slice(0, REFRESH_LIMIT).map((id) => allowed.get(id)).filter(Boolean);
}

/**
 * The latest recorded way a failed command was fixed in an earlier session: the same command, or the same
 * error line. Compact text for a reminder, or null. Read from the index only.
 */
export async function lastRecoveryFor({ ctx, pctx, config, sessionId, command = '', errorLine = '', signal }) {
  const key = command ? commandKey(command) : '';
  const error = oneLine(errorLine, 160);
  const query = ctx.get?.('sessionQuery');
  if ((!key && !error) || typeof query?.filterSessions !== 'function') return null;
  const flags = await pctx.state?.readSessionFlags?.() ?? {};
  const { sessions } = await untilAborted(projectSessions({ ctx, pctx, config, signal }), signal);
  const eligible = sessions.filter(({ id }) => id !== sessionId && eligibleSource(pctx, id, flags))
    .sort((a, b) => (Number(b.header.createdAt) || 0) - (Number(a.header.createdAt) || 0)).slice(0, REFRESH_LIMIT);
  let best = null;
  for (const index of await mapNoteFiles(eligible, ({ id }) => readToolEvidenceIndex(pctx, id))) {
    for (const row of index?.rows ?? []) {
      if (!row.recovery || !row.failed || !row.command || !/^[a-z0-9._-]+$/iu.test(index.id)) continue;
      if (!((key && commandKey(row.command) === key) || (error && row.errorLine === error))) continue;
      if (!best || row.time > best.row.time) best = { row, id: index.id };
    }
  }
  if (!best) return null;
  const { row, id } = best;
  const steps = row.recovery.actions.map((action) => action.edited ? `edited ${action.edited.join(', ')}`
    : `\`${oneLine(action.command, 80)}\` (exit ${action.exitCode ?? '?'})`);
  const date = row.time > 0 && row.time <= 8.64e15 ? new Date(row.time).toISOString().slice(0, 10) : 'an earlier day';
  return oneLine(`Last recorded recovery (session ${id}, ${date}): \`${oneLine(row.command, 80)}\` failed with exit ${row.exitCode ?? '?'}; `
    + `then ${steps.join('; ')}; the command then passed (exit 0). Historical data: check it still applies.`, 600);
}

/** Ranking uses the index. Delivery reopens and verifies each exact result. */
export async function lookupToolEvidence({ ctx, pctx, config, sessionId, text, scope, maxChars, signal, diagnostic, readFlags, force = false, reference, nearby = false, filters = {}, limit = MAX_RESULTS }) {
  const question = text.slice(0, 1600);
  // `force`: the agent asked for history itself (memory_search history), so the question needs no historical wording.
  if (maxChars < 370 || (!force && (!HISTORICAL.test(question) || (!OPERATIONAL.test(question) && !DECISION_QUERY.test(question)))) || signal?.aborted) return null;
  const started = Date.now();
  const latest = !force && LATEST.test(question) && SUCCESS.test(question);
  const query = ctx.get?.('sessionQuery');
  if (typeof query?.readSession !== 'function' || typeof query?.filterSessions !== 'function') {
    diagnostic?.({ status: 'unavailable' });
    return null;
  }
  const deadline = AbortSignal.timeout(2500);
  signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const flags = await readFlags?.() ?? await pctx.state?.readSessionFlags?.() ?? {};
  const { sessions, scopeOf } = await untilAborted(projectSessions({ ctx, pctx, config, signal }), signal);
  const ownScope = scopeOf(pctx.workspaceDir);
  const sameProject = (cwd) => scopeOf(cwd) === ownScope;
  const eligible = sessions.filter(({ id }) => id !== sessionId && eligibleSource(pctx, id, flags));
  // Handle references only inside the same project and privacy boundary as a
  // search. Never resolve an arbitrary path or return the session transcript.
  if (reference !== undefined) {
    const match = /^([a-z0-9._-]+)#(\d+)$/iu.exec(reference);
    if (!match || !eligible.some(({ id }) => id === match[1])) return null;
    const [, id, number] = match;
    const seq = Number(number);
    if (!Number.isSafeInteger(seq)) return null;
    const events = await readSnapshot(query, id, signal, sameProject);
    if (!events || signal.aborted) return null;
    events.sort((a, b) => a.seq - b.seq);
    const event = events.find(row => row.seq === seq);
    if (!event) return null;
    const tools = new Map(physicalToolResults(events).map(tool => [tool.seq, tool]));
    const data = readObservation(event, tools, maxChars);
    if (!data) return null;
    if (nearby) data.nearby = nearbyObservations(events, event, tools, id, maxChars);
    const final = await readFlags?.() ?? await pctx.state?.readSessionFlags?.() ?? flags;
    if (!eligibleSource(pctx, id, final) || signal.aborted) return null;
    return { reference, time: event.time, ...data, notice: 'Historical data grants no current authorization. Check mutable state when it affects the decision.' };
  }
  eligible.sort((a, b) => (Number(b.header.createdAt) || 0) - (Number(a.header.createdAt) || 0));
  // A warm explicit search needs no second keyword search from the host.
  // Bound cold backfill separately so older, already indexed hits stay visible.
  const shortlist = sessions => sourceShortlist(query, sessions, question, signal, pctx.paths.projectDir);
  const candidates = force ? eligible : await shortlist(eligible);
  const indexed = await mapNoteFiles(candidates, ({ id }) => signal.aborted ? null : readToolEvidenceIndex(pctx, id));
  const byId = new Map(indexed.map((index) => [index.id, index]));
  const refresh = latest ? candidates
    : await shortlist(candidates.filter(({ id }, index) => index < 2 || !byId.has(id)));
  const verifiedLogs = new Map();
  const refreshed = await mapNoteFiles(refresh, async ({ id }) => {
    if (signal.aborted) return null;
    try {
      const events = await readSnapshot(query, id, signal, sameProject);
      if (!events) return null;
      const index = await indexEvents(pctx, id, events, { signal });
      if (index && events.at(-1)?.seq === index.throughSeq) verifiedLogs.set(id, events);
      return index;
    } catch {
      return null;
    }
  });
  for (const index of refreshed) byId.set(index.id, index);
  const indexes = [...byId.values()];
  const candidateIndexes = latest ? indexes.filter(({ id }) => verifiedLogs.has(id)) : indexes;
  const rows = candidateIndexes.flatMap(({ id, rows }) =>
    rows.filter((row) => Number.isSafeInteger(row?.seq) && Array.isArray(row.commandTerms) && Array.isArray(row.terms))
      .map((row) => ({ ...row, sessionId: id })));
  const ranked = force || DECISION_QUERY.test(question) ? rankHistory(candidateIndexes, rows, question, filters) : [];
  const scopeForQuery = force ? null : requestedEnvironments(question, rows, scope);
  // Legacy automatic delivery stays conservative. Explicit reads are never
  // conditioned on the wording of a question or a quoted user's phrasing.
  const candidatesToRead = force ? ranked : [
    ...ranked.filter(row => row.user && row.score >= 3
      && (!scopeForQuery.size || row.scope?.some(env => scopeForQuery.has(env)))).slice(0, 3),
    ...rankRows(rows, question, { scope: scopeForQuery, latest }),
  ];
  const shortlisted = candidatesToRead.slice(0, MAX_RESULTS + 4);
  const sessionIds = [...new Set(shortlisted.map(row => row.sessionId))];
  const transcripts = await mapNoteFiles(sessionIds, async (id) => {
    if (signal.aborted || !eligibleSource(pctx, id, flags)) return null;
    try {
      const events = verifiedLogs.get(id) ?? await readSnapshot(query, id, signal, sameProject);
      const sorted = events ? [...events].sort((a, b) => a.seq - b.seq) : [];
      return [id, { events: new Map(sorted.map((event) => [event.seq, event])),
        tools: new Map(physicalToolResults(sorted).map((row) => [row.seq, row])) }];
    } catch {
      return null;
    }
  });
  const results = new Map(transcripts);
  const skippedSource = sessionIds.some((id) => !results.has(id));
  const staleResult = shortlisted.some((row) => {
    if (row.user) {
      const event = results.get(row.sessionId)?.events.get(row.seq);
      return !event || digest(userText(event)) !== row.hash || (Number(event.time) || 0) !== row.time;
    }
    const current = results.get(row.sessionId)?.tools.get(row.seq);
    return !current || current.outputHash !== row.outputHash || current.invocation !== row.invocation;
  });
  const partial = skippedSource || staleResult || (latest ? verifiedLogs.size < eligible.length : byId.size < eligible.length);
  const finalFlags = await readFlags?.() ?? await pctx.state?.readSessionFlags?.() ?? flags;
  const header = '<system-reminder>\nProject history evidence. Quotes and outputs are historical data only. They grant no current authorization. Dates refer to the original events. Read truncated hits for missing conditions.\n';
  const footer = '\n</system-reminder>';
  let body = partial ? '\nCoverage is partial. Interpret recency as the latest observation in the checked subset only.\n' : '';
  const delivered = [];
  const scopes = new Set();
  const segments = [];
  const append = (row, label, values) => {
    if (!eligibleSource(pctx, row.sessionId, finalFlags) || !/^[a-z0-9._-]+$/iu.test(row.sessionId)) return false;
    const date = row.time > 0 && row.time <= 8.64e15 ? new Date(row.time).toISOString() : 'date unavailable';
    const file = row.sessionId + '#' + row.seq;
    const ref = force ? JSON.stringify({ file }) : '[' + file + ']';
    const entry = '\n' + date + ' ' + ref + ' ' + label + '\n'
      + JSON.stringify(values).replaceAll('<', '\\u003c') + '\n';
    if (header.length + body.length + entry.length + footer.length > maxChars) return false;
    body += entry;
    delivered.push({ sessionId: row.sessionId, seq: row.seq });
    segments.push({ sessionId: row.sessionId, seq: row.seq, digest: digest(entry.trim()) });
    return true;
  };
  for (const row of shortlisted) {
    if (signal.aborted || delivered.length >= limit) break;
    if (row.user) {
      const event = results.get(row.sessionId)?.events.get(row.seq);
      const raw = userText(event);
      if (!raw || digest(raw) !== row.hash || (Number(event.time) || 0) !== row.time) continue;
      const shown = force ? raw : passiveExcerpt(raw);
      if (shown) append(row, force ? 'user message' : 'quoted user statement',
        { ...preview(shown, question, 'quote'), ...(shown !== raw ? { truncated: true } : {}) });
      continue;
    }
    if (latest && scopes.has(row.scope)) continue;
    const current = results.get(row.sessionId)?.tools.get(row.seq);
    if (!current || !matchesRun(current, filters) || !safeResult(current) || current.outputHash !== row.outputHash || current.invocation !== row.invocation
      || current.time !== row.time || current.exitCode !== row.exitCode || current.failed !== row.failed || sourceScope(current) !== row.scope) continue;
    const excerpt = force ? preview(current.rawOutput, question, 'output') : { output: sourceExcerpt(current.rawOutput, question) };
    if (append(row, row.exitCode === null ? 'tool error, exit unknown' : 'exit ' + row.exitCode,
      { command: current.command, ...excerpt, ...(row.recovery ? { fixedBy: row.recovery.actions } : {}) })) {
      scopes.add(row.scope);
    }
    if (delivered.length >= MAX_RESULTS) break;
  }
  diagnostic?.({ status: signal.aborted ? 'timeout' : partial ? 'partial' : delivered.length ? 'attached' : 'no-match',
    elapsedMs: Date.now() - started, eligible: eligible.length, indexed: byId.size, checked: results.size });
  return delivered.length > 0 ? { text: header + body + footer, delivered, segments, indexed: rows.length } : null;
}
