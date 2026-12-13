/**
 * The one provenance check: does a quoted text exist where a citation says?
 *
 * Dream's `dream_submit` and the main-session `memory_save` / `memory_update`
 * (and so auto-extract) all cite sources with a quote. The host verifies only
 * what it can know: the quote is in that session event (not host-injected
 * context) or in a note, and who said it. Whether a note follows from its
 * quote is the model's call.
 */
import { normalizeForMatch } from './memory-body.js';
import { splitEvidenceClauses } from './claim-support.js';
import { contentToText, editedPaths, isMemoryToolName, localDate, looksPasted, messageOf, parseToolArguments, toolCallIdOf, toolCommandOf, toolResultExitCode } from './session-events.js';
import { oneLine } from './frontmatter.js';
import { scanSecrets } from './secrets.js';
import { isWikiName } from './store-format.js';

const MAX_QUOTE = 500;

// An explicit one-case qualifier protects its own statement. Never discard
// an unrelated fact elsewhere in the same turn or infer a lasting preference
// from the absence of a qualifier.
const words = new Intl.Segmenter('zh', { granularity: 'word' });
const TEMPORARY = /(?:仅|只)(?:对|限于?|在)?(?:本|这|此)一?(?:单|次|轮|回|个任务|笔订单)|\b(?:(?:only|just) for (?:this|one) (?:order|task|run|request)|for (?:this|one) (?:order|task|run|request) only|this time only)\b/giu;

function explicitlyTemporary(text) {
  for (const { index, 0: phrase } of text.matchAll(TEMPORARY)) {
    if (/(?:不|非|不是|并非|不再|\bnot|\bnever)\s*$/iu.test(text.slice(0, index))) continue;
    const end = index + phrase.length;
    if (phrase.endsWith('单') && words.segment(text).containing(end - 1)?.segment !== '单') continue;
    return true;
  }
  return false;
}

export function singleUseOnly(text, wanted) {
  if (!explicitlyTemporary(text)) return false;
  const clauses = splitEvidenceClauses(text);
  const cited = wanted ? clauses.filter(part => normalizeForMatch(part).includes(wanted)) : clauses;
  return cited.length > 0 && cited.every(part => explicitlyTemporary(part));
}

const MAX_OBSERVED_OUTPUT = 320;
const EXIT_LINE_RE = /^\[exit\s+code:\s*-?\d+\]$/iu;
/** Shorter quotes match too easily to count as a check; CJK text is denser. */
const MIN_QUOTE_CHARS = 8;
const MIN_CJK_QUOTE_CHARS = 4;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const MAX_CITATIONS = 20;
/** When no seq is given, the event with the strongest provenance wins. */
const ROLE_ORDER = ['user', 'user-pasted', 'tool-result', 'assistant', 'tool-call', 'tool'];

const textOf = (value) => (typeof value === 'string' ? value : '');

/** Keep the surrounding clause when the selected words omit a qualifier. */
function citationContext(text, wanted) {
  const matching = splitEvidenceClauses(text).filter((clause) => normalizeForMatch(clause).includes(wanted));
  if (matching.length !== 1) return {};
  const clause = matching[0];
  return clause.length <= MAX_QUOTE && normalizeForMatch(clause) !== wanted && !scanSecrets(clause).matches.length
    ? { sourceContext: clause } : {};
}

/** True for plugin-injected prompt material, which is not independent evidence. */
export function isInjectedEvent(event) {
  if (event?.type === 'system/message') return true;
  const kind = messageOf(event).source?.kind;
  if (event?.type === 'user/message') return kind !== 'user';
  return typeof kind === 'string' && kind.startsWith('plugin:');
}

export function eventText(event) {
  const data = event?.data ?? event ?? {};
  const text = contentToText(messageOf(event).content);
  // A tool call has no text, only arguments. Dream's work view shows them, so a quote from them must hold.
  if (text === '' && event?.type === 'tool/call' && data.arguments != null) {
    return typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments);
  }
  return text === '' && typeof data.snippet === 'string' ? data.snippet : text;
}

/**
 * Who said it: what the review panel shows beside a quoted event. A tool call is
 * the agent's own action (a claim); only a tool result is an observation.
 */
export function eventRole(event) {
  if (event?.type === 'user/message') return looksPasted(eventText(event)) ? 'user-pasted' : 'user';
  if (event?.type === 'assistant/message') return 'assistant';
  if (event?.type === 'tool/call') return 'tool-call';
  if (event?.type === 'tool/result') return 'tool-result';
  return 'tool';
}

function linkedToolCall(event, events) {
  if (event?.type !== 'tool/result') return undefined;
  const id = toolCallIdOf(event);
  if (id === '') return undefined;
  for (const other of events.values()) {
    if (other?.type === 'tool/call' && other.seq < event.seq && (toolCallIdOf(other)) === id && !isInjectedEvent(other)) return other;
  }
  return undefined;
}

/** Identify the producer of a tool event, including results that only name a call ID. */
function toolOrigin(event, events) {
  const data = event?.data ?? {};
  if (event?.type === 'tool/call') return textOf(data.name);
  if (event?.type !== 'tool/result') return '';
  return textOf(linkedToolCall(event, events)?.data?.name);
}

function commandOf(call) {
  const args = parseToolArguments(call);
  if (args === null) return '';
  const command = toolCommandOf(args);
  return command.length <= 2048 && scanSecrets(command).matches.length === 0 ? command.trim().replace(/\s+/gu, ' ') : '';
}

/**
 * Compact, secret-free raw tool output for lossless kernel evidence attachment.
 * Keeps both head and tail when truncated so opening errors and closing status
 * markers both survive.
 */
export function summarizeToolOutput(rawText, max = MAX_OBSERVED_OUTPUT) {
  const lines = String(rawText ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+/gu, ' ').trim())
    .filter((line) => line !== '' && !EXIT_LINE_RE.test(line));
  if (lines.length === 0) return '';
  let joined = lines.join(' | ');
  if (joined.length > max) {
    const head = Math.floor(max * 0.65);
    const tail = Math.max(40, max - head - 3);
    joined = `${joined.slice(0, head).trimEnd()} … ${joined.slice(-tail).trimStart()}`;
  }
  return scanSecrets(joined).matches.length === 0 ? joined : '';
}

/**
 * Deterministic single-line bullet for the host-managed `## Observed Evidence`
 * block on direct notes. Returns '' for non-tool-result or sensitive evidence.
 */
export function observedEvidenceLine(evidence) {
  if (!evidence || evidence.verified !== true || evidence.role !== 'tool-result') return '';
  const output = summarizeToolOutput(evidence.observedOutput || evidence.quote);
  if (!output) return '';
  const date = Number.isSafeInteger(evidence.eventTime) ? localDate(evidence.eventTime) : '';
  const exit = Number.isSafeInteger(evidence.exitCode) ? `[exit ${evidence.exitCode}]` : '';
  const cmd = typeof evidence.toolCommand === 'string' && evidence.toolCommand.trim() !== ''
    && scanSecrets(evidence.toolCommand).matches.length === 0
    ? `\`${oneLine(evidence.toolCommand, 160)}\` ->`
    : '';
  const prefix = [date, exit, cmd].filter(Boolean).join(' ');
  return `- ${prefix ? `${prefix} ` : ''}${output}`;
}

/**
 * Check one citation `{quote, session_id, seq?}` or `{quote, memory_file}`.
 * Existence and role only.
 *
 * @param {object} citation
 * @param {{session:(id:string)=>Map<number,object>|undefined|Promise<Map<number,object>|undefined>,
 *   note?:(file:string)=>string|{text:string,bodyHash:string}|Promise<string|{text:string,bodyHash:string}>, resolveNote?:(file:string)=>string|Promise<string>,
 *   requireSeq?:boolean, requireToolOrigin?:(id:string)=>boolean}} source
 *   `session` returns the events of an allowed session by seq; `note` returns
 *   the text a note says now (omit it where notes are not citable).
 * @returns {Promise<{evidence?:object, problem?:string}>}
 */
export async function checkCitation(citation, { session, note, outcome, resolveNote, requireSeq = false, requireToolOrigin }) {
  const quote = oneLine(textOf(citation?.quote), MAX_QUOTE);
  const wanted = normalizeForMatch(quote);
  if (scanSecrets(quote).matches.length > 0) return { problem: 'the quote contains a sensitive passage' };
  const minimum = CJK.test(wanted) ? MIN_CJK_QUOTE_CHARS : MIN_QUOTE_CHARS;
  const minNormalized = CJK.test(wanted) ? MIN_CJK_QUOTE_CHARS : 6;
  if (quote.length < minimum || wanted.length < minNormalized) {
    return { problem: `the quote is too short to identify anything (at least ${minimum} characters)` };
  }
  const outcomeFile = textOf(citation?.outcome);
  if (outcomeFile !== '') {
    // The host's own record of how a recalled note went: counts and exit codes it saw.
    if (!outcome) return { problem: 'outcome records cannot be cited here' };
    const record = await outcome(outcomeFile);
    const file = typeof record === 'object' && record ? record.file : outcomeFile;
    const text = typeof record === 'string' ? record : record?.text ?? '';
    if (!text) return { problem: `${outcomeFile} has no outcome record` };
    if (!normalizeForMatch(text).includes(wanted)) return { problem: `the outcome record of ${file} does not contain the quote` };
    return { evidence: { outcomeFile: file, quote, source: 'outcome', verified: true, role: 'host-record', ...citationContext(text, wanted) } };
  }
  const requestedFile = textOf(citation?.memory_file);
  if (requestedFile !== '') {
    const memoryFile = resolveNote ? await resolveNote(requestedFile) : requestedFile;
    // A page is a synthesis, not a source: citing it would let errors compound across pages.
    if (isWikiName(memoryFile)) return { problem: `${memoryFile}: wiki pages cannot be cited as evidence; cite the session, tool result or note the page drew on` };
    if (!note) return { problem: 'a citation can only quote the conversation' };
    const sourceNote = await note(memoryFile);
    const sourceText = typeof sourceNote === 'string' ? sourceNote : sourceNote?.text;
    if (!normalizeForMatch(sourceText).includes(wanted)) return { problem: `${memoryFile} does not contain the quote` };
    const bodyHash = sourceNote?.bodyHash;
    return { evidence: { memoryFile, quote, source: 'memory', verified: true, ...citationContext(sourceText, wanted),
      ...(bodyHash ? { sourceBodyHash: bodyHash } : {}) } };
  }
  const sessionId = textOf(citation?.session_id);
  const given = citation?.seq !== undefined && citation?.seq !== null && citation?.seq !== '';
  const seq = typeof citation?.seq === 'string' && /^\d+$/u.test(citation.seq) ? Number(citation.seq) : citation?.seq;
  if (!sessionId || ((given || requireSeq) && (!Number.isSafeInteger(seq) || seq < 0))) {
    return { problem: requireSeq ? 'a citation needs session_id and seq, memory_file, or outcome' : 'seq must be an integer when given' };
  }
  const events = await session(sessionId);
  if (!events) return { problem: `session ${sessionId} was not offered` };
  const hold = (event) => {
    const exitCode = event.type === 'tool/result' ? toolResultExitCode(event) : undefined;
    const linkedCall = linkedToolCall(event, events);
    const toolCommand = commandOf(linkedCall);
    // The files an edit tool changed: its result often names them only in part, or not at all.
    const editedFiles = linkedCall ? editedPaths(linkedCall.data?.name, parseToolArguments(linkedCall)) : [];
    const toolName = toolOrigin(event, events).trim();
    const rawEventText = eventText(event);
    const role = eventRole(event);
    const observedOutput = event.type === 'tool/result' ? summarizeToolOutput(rawEventText) : '';
    return { evidence: { sessionId, seq: event.seq, quote, source: 'citation', verified: true, eventType: event.type, role,
      ...(role === 'user' && singleUseOnly(rawEventText, wanted) ? { singleUse: true } : {}),
      ...citationContext(rawEventText, wanted),
      ...(Number.isSafeInteger(exitCode) ? { exitCode } : {}),
      ...(toolName ? { toolName } : {}),
      ...(toolCommand ? { toolCommand } : {}),
      ...(editedFiles.length ? { editedFiles } : {}),
      ...(observedOutput ? { observedOutput } : {}),
      ...(Number.isSafeInteger(event.time) ? { eventTime: event.time } : {}) } };
  };
  if (given || requireSeq) {
    const event = events.get(seq);
    if (!event) return { problem: `session ${sessionId} has no event ${seq}` };
    if (isInjectedEvent(event)) return { problem: `event ${seq} of ${sessionId} is host-injected context, not something said in the session` };
    const tool = toolOrigin(event, events);
    if (isMemoryToolName(tool)) return { problem: `event ${seq} of ${sessionId} is a memory tool call or result: memory text cannot be cited as evidence` };
    if (event.type === 'tool/result' && tool === '' && requireToolOrigin?.(sessionId)) {
      return { problem: `event ${seq} of ${sessionId} is a tool result, but Dream could not identify its call. Read more context around the result.` };
    }
    if (!normalizeForMatch(eventText(event)).includes(wanted)) return { problem: `the quote is not in event ${seq} of ${sessionId}` };
    return hold(event);
  }
  let best = null;
  for (const event of events.values()) {
    if (isInjectedEvent(event) || !normalizeForMatch(eventText(event)).includes(wanted) || isMemoryToolName(toolOrigin(event, events))) continue;
    if (best === null || ROLE_ORDER.indexOf(eventRole(event)) < ROLE_ORDER.indexOf(eventRole(best))) best = event;
  }
  return best ? hold(best) : { problem: `the quote is not in any event of session ${sessionId}` };
}

/** Every citation of one change: those that hold, and why the others do not. */
export async function checkCitations(raw, source) {
  const evidence = [];
  const problems = [];
  for (const citation of (Array.isArray(raw) ? raw : []).slice(0, MAX_CITATIONS)) {
    const result = await checkCitation(citation, source);
    if (result.evidence) evidence.push(result.evidence);
    else problems.push(result.problem);
  }
  return { evidence, problems };
}

/**
 * Citations of a main-session write: the quote must be in the calling session.
 * The model supplies only `{quote, seq?}`; the session is never its choice.
 * @param {{ctx?:object, sessionId?:string, citations?:unknown}} input
 * @returns {Promise<{evidence:object[], problems:string[]}>}
 */
export async function checkSessionCitations({ ctx, sessionId, citations }) {
  if (!Array.isArray(citations) || citations.length === 0) return { evidence: [], problems: [] };
  const own = (citation) => ({ quote: citation?.quote, seq: citation?.seq, session_id: sessionId });
  const sessionQuery = ctx && typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined;
  let events;
  let failure = '';
  if (!sessionId) failure = 'no session id: the host cannot check a quote';
  else if (typeof sessionQuery?.readSession !== 'function') failure = 'session transcript unavailable: the host cannot check a quote';
  else {
    try {
      const snapshot = await sessionQuery.readSession(sessionId);
      events = new Map((Array.isArray(snapshot?.events) ? snapshot.events : [])
        .filter((event) => Number.isSafeInteger(event?.seq)).map((event) => [event.seq, event]));
    } catch (error) {
      failure = `session ${sessionId} could not be read: ${error?.message ?? error}`;
    }
  }
  if (failure !== '') return { evidence: [], problems: citations.slice(0, MAX_CITATIONS).map(() => failure) };
  return checkCitations(citations.map(own), { session: () => events });
}
