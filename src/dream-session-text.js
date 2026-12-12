/**
 * Session transcripts for Dream input.
 *
 * DSH appends injected context as `user/message` events whose `source.kind` is
 * not "user" (agent instructions, runtime context, skill catalog, other
 * plugins). Only `source.kind === "user"`
 * is user speech, and of those a long structured message is labelled
 * `[user-pasted]`: it is material the user forwarded, not something they said.
 *
 * Memory readers only need what bears on memory. A transcript keeps every user
 * message verbatim, the one assistant message right before each user message
 * (what the user was answering or correcting), and failed tool calls with their
 * errors. Other assistant text, tool calls and tool output are left out: the
 * repository already records code, paths and how a fix worked.
 *
 * A transcript is read in event order and split into bounded chunks instead of
 * being sampled, so nothing in a long session is skipped for good: a chunk
 * reports the last event it fully covers (`lastSeq`) and a later pass resumes
 * from there; skipped events still count as covered.
 *
 * Dream's reading view (`{ work: true }`) also keeps the work: every tool call
 * with its clipped arguments and every tool result with its head and its tail
 * (the tail holds `[stderr]`, `[exit code: N]`, timeout and truncation markers),
 * and every assistant message. A tool result with an exit code is an
 * observation; an assistant saying "fixed" is a claim, and the view lets a
 * reader compare the two. Auto-extract does not ask for it: its window is small.
 *
 * Every line start inside a block is escaped, so transcript content cannot
 * forge a `[user]` line or a date marker. Tool calls come from the `tool/call`
 * event only (the assistant message repeats them); result ids come from
 * `data.message.toolCallId` / `data.message.source.callId`.
 */

import { scanSecrets } from './secrets.js';

const TOOL_ARGS_CLIP = 300;
const TOOL_RESULT_CLIP = 600;
/**
 * Work view clips. One call + result stays near 1.2k characters: the arguments
 * show what was run, the head of a result what it began with, and the tail the
 * ending that decides the outcome (stderr, exit code, timeout, truncation notes).
 */
const WORK_ARGS_CLIP = 400;
const WORK_RESULT_HEAD = 400;
const WORK_RESULT_TAIL = 400;
/** In the work view every assistant message is kept, so each one is clipped. */
const WORK_ASSISTANT_CLIP = 1500;
/** The assistant message a user replies to is context, not the subject: keep its gist. */
const ASSISTANT_CONTEXT_CLIP = 2000;
const PASTE_MIN_CHARS = 800;
const PASTE_MIN_LINES = 12;
const PASTE_MIN_STRUCTURED_LINES = 4;

export function contentToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string' && block.text !== '') parts.push(block.text);
  }
  return parts.join('\n');
}

function clip(value, maxChars) {
  const text = String(value ?? '');
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`;
}

/** Clip one work-view block with an explicit omission note so callers can tell it from page truncation. */
function clipWork(value, maxChars) {
  const text = String(value ?? '');
  if (text.length <= maxChars) return { text, clipped: false };
  return { text: `${text.slice(0, maxChars)} […${text.length - maxChars} more characters not shown]`, clipped: true };
}

/** Keep the start and the end of a long text; the end carries the outcome markers. */
function clipEnds(value, head, tail) {
  const text = String(value ?? '');
  if (text.length <= head + tail) return text;
  return `${text.slice(0, head)}
… (${text.length - head - tail} characters omitted) …
${text.slice(-tail)}`;
}

/** Escape line-start tags and date markers so content cannot pose as structure. */
export function escapeToolText(text) {
  return String(text ?? '').replace(/^([^\S\r\n\u2028\u2029]*)(\[|---)/gm, '$1\\$2');
}

/** This plugin's own tools: their arguments and output are memory text, not evidence. */
export const isMemoryToolName = (name) => typeof name === 'string' && /^memory_/u.test(name);

const READ_ONLY_TOOL_RE = /^(?:read|glob|grep)$/u;

/** Common read-only inspection tools whose large successful output can be folded in Dream's work view. */
/** Tools that change files; a note's `edit` field names the files its remedy changes. */
export const EDIT_TOOL_RE = /^(?:edit|write|apply_patch)$/u;
const PATCH_FILE = /^\*\*\* (?:Update|Add) File:\s*(.+?)\s*$/gmu;

/** A repo path as the `edit` field and the ledger compare it: forward slashes, no leading `./`. */
export const editPath = (file) => String(file ?? '').trim().replace(/\\/gu, '/').replace(/^(?:\.\/)+/u, '');

/** The files one edit tool call changes. */
export function editedPaths(name, args) {
  if (!EDIT_TOOL_RE.test(name ?? '') || !args || typeof args !== 'object') return [];
  const direct = typeof args.file_path === 'string' && args.file_path.trim() ? [args.file_path] : [];
  const patched = typeof args.input === 'string' ? [...args.input.matchAll(PATCH_FILE)].map((match) => match[1]) : [];
  return [...new Set([...direct, ...patched].map(editPath).filter(Boolean))];
}

export function isReadOnlyExplorationTool(name) {
  return typeof name === 'string' && READ_ONLY_TOOL_RE.test(name.trim());
}

const MEMORY_OP = ' (memory operation, not citable)';
const workName = (name) => (isMemoryToolName(name) ? name + MEMORY_OP : name);

/** The arguments of a stored `tool/call`: the host stores them as a JSON string; null when they are not JSON. */
export function parseToolArguments(call) {
  const raw = call?.data?.arguments;
  if (typeof raw !== 'string') return raw ?? null;
  const text = raw.trimStart();
  if (!text.startsWith('{')) return raw;
  try { return JSON.parse(text); } catch { return null; }
}

/** The shell command of a stored call's parsed arguments (`command` of bash and pwsh), or ''. */
export function toolCommandOf(args) {
  const command = typeof args === 'string' ? args : args?.command;
  return typeof command === 'string' ? command : '';
}

/** The stored message of an event: a `user/message` carries it as `data` itself, the others as `data.message`. */
export function messageOf(event) {
  return (event?.type === 'user/message' ? event.data : event?.data?.message) ?? {};
}

/** The call id of a stored `tool/call` (`data.callId`) or `tool/result` (`data.message.toolCallId`) event. */
export function toolCallIdOf(event) {
  const data = event?.data ?? {};
  const id = event?.type === 'tool/result' ? data.message?.toolCallId : data.callId;
  return typeof id === 'string' ? id : '';
}

/** A stored tool result failed in the tool itself: the host's `isError`, or an `error` beside the message. */
export function isErrorResult(event) {
  const data = event?.data ?? {};
  return data.message?.isError === true || data.message?.error != null || data.error != null;
}

const HOST_EXIT_MARKER = /\[exit code: (-?\d+)\]\s*$/u;

/**
 * The one exit-status reader. A live foreground run reports `value.exitCode`; the stored result message
 * carries only the trailing `[exit code: N]` the host appends, and none for 0. A status a script prints
 * itself (`EXIT=0`) is not read. Returns undefined when nothing is reported.
 */
export function exitCodeOf(result) {
  const value = result?.value;
  if (value?.kind === 'background' || value?.timedOut || value?.aborted || value?.signal) return undefined;
  if (value?.kind === 'foreground') return Number.isSafeInteger(value.exitCode) ? value.exitCode : undefined;
  const marker = contentToText(result?.content).match(HOST_EXIT_MARKER);
  return marker ? Number(marker[1]) : undefined;
}

export const isShellTool = name => ['bash', 'pwsh', 'powershell', 'shell'].includes(name);

/** Only a completed host shell call can imply zero from a missing exit marker. */
export function toolResultExitCode(event, { commandTool } = {}) {
  if (isErrorResult(event)) return undefined;
  const message = event?.data?.message;
  if (!message || /\[killed by signal:|\[sandbox:|\[timed out\]/iu.test(contentToText(message.content))) return undefined;
  return exitCodeOf(message) ?? (message.value == null && message.content != null && isShellTool(commandTool) ? 0 : undefined);
}

/** Whether a tool result reports an error or a non-zero exit status. */
function isFailedResult(event) {
  const code = toolResultExitCode(event);
  return isErrorResult(event) || (code !== undefined && code !== 0);
}

/** How many tool results of a session failed. */
export function countFailedToolResults(events) {
  return (Array.isArray(events) ? events : []).filter((event) => event?.type === 'tool/result'
    && event.data && typeof event.data === 'object' && isFailedResult(event)).length;
}

/** A long, structured message is forwarded material rather than the user's own words. */
export function looksPasted(value) {
  if (value.length < PASTE_MIN_CHARS) return false;
  const lines = value.split(/\r\n|\r|\n/);
  if (lines.length >= PASTE_MIN_LINES) return true;
  const structured = lines.filter((line) => /^\s*(#{1,6}\s|\||```|[-*]\s|\d+\.\s|>)/.test(line)).length;
  return structured >= PASTE_MIN_STRUCTURED_LINES;
}

/** Local calendar date of an event, the date the user would call it. */
export function localDate(time) {
  const value = Number(time);
  if (!Number.isFinite(value) || value <= 0) return '';
  const date = new Date(value);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * Turn one session's events into ordered blocks. Text blocks hold user messages
 * and the assistant message each one answers; tool blocks hold one failed call
 * with its error.
 * @param {Array<object>} events session event log.
 * @param {{work?:boolean}} [options] `work` keeps every tool call, tool result and assistant message (Dream's view).
 * @returns {{blocks:object[], userMessages:string[], userChars:number, maxSeq:number, lastAt:number}}
 */
export function buildSessionTranscript(events, { work = false, digest = false, fullSeq = null, includeFailedExitCodes = false } = {}) {
  const blocks = [];
  const userMessages = [];
  const calls = new Map();
  let pendingAssistant = null;
  let userChars = 0;
  let maxSeq = 0;
  let lastAt = 0;
  if (!Array.isArray(events)) return { blocks, userMessages, userChars, maxSeq, lastAt };
  const text = (event, tag, value, clipped = false) => {
    blocks.push({
      kind: 'text',
      tag,
      seq: Number(event.seq) || 0,
      time: Number(event.time) || 0,
      text: `[${tag}] ${escapeToolText(value)}`,
      ...(clipped ? { clipped: true } : {}),
    });
  };
  const showWork = work || digest;
  // In digest mode, identify failed calls up front so successful read-only and
  // non-citable memory_* tool calls can be collapsed into one compact line.
  const failedCallIds = new Set();
  const callNamesById = new Map();
  if (digest) {
    for (const event of events) {
      if (!event || typeof event.type !== 'string' || !event.data || typeof event.data !== 'object') continue;
      const id = toolCallIdOf(event);
      if (event.type === 'tool/call' && id !== '') {
        callNamesById.set(id, typeof event.data.name === 'string' ? event.data.name : 'tool');
      } else if (event.type === 'tool/result' && id !== '' && isFailedResult(event)) {
        failedCallIds.add(id);
      }
    }
  }
  const isCollapsibleCall = (name, id, full) => digest
    && !full
    && (isReadOnlyExplorationTool(name) || isMemoryToolName(name))
    && !(id !== '' && failedCallIds.has(id));
  let collapsed = null;
  const recordCollapsed = (seq, time, name, countCall = true) => {
    if (!collapsed) collapsed = { count: 0, firstSeq: seq, lastSeq: seq, time: Number(time) || 0, names: new Map() };
    collapsed.firstSeq = Math.min(collapsed.firstSeq, seq);
    collapsed.lastSeq = Math.max(collapsed.lastSeq, seq);
    if (Number(time) > 0) collapsed.time = Number(time);
    if (countCall) {
      collapsed.count += 1;
      collapsed.names.set(name, (collapsed.names.get(name) ?? 0) + 1);
    }
  };
  const flushCollapsed = () => {
    if (!collapsed) return;
    const summary = [...collapsed.names.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 4)
      .map(([n, c]) => (c > 1 ? `${n}×${c}` : n))
      .join(', ');
    const span = collapsed.firstSeq === collapsed.lastSeq
      ? `seq ${collapsed.firstSeq}`
      : `seq ${collapsed.firstSeq}..${collapsed.lastSeq}`;
    blocks.push({
      kind: 'text',
      tag: 'collapsed',
      seq: collapsed.lastSeq,
      time: collapsed.time,
      text: `[collapsed] ${collapsed.count} ok read/memory tool call${collapsed.count === 1 ? '' : 's'} (${summary}; ${span} — use mode:"work" from_seq:${collapsed.firstSeq} if needed)`,
      clipped: true,
    });
    collapsed = null;
  };
  const flushPendingAssistant = () => {
    if (!pendingAssistant) return;
    const piece = pendingAssistant.full
      ? { text: pendingAssistant.value, clipped: false }
      : clipWork(pendingAssistant.value, showWork ? WORK_ASSISTANT_CLIP : ASSISTANT_CONTEXT_CLIP);
    text(pendingAssistant.event, 'assistant', showWork ? piece.text : clip(pendingAssistant.value, ASSISTANT_CONTEXT_CLIP), showWork && piece.clipped);
    pendingAssistant = null;
  };
  for (const event of events) {
    if (!event || typeof event.type !== 'string') continue;
    const seq = Number(event.seq);
    if (Number.isFinite(seq)) maxSeq = Math.max(maxSeq, seq);
    const full = fullSeq !== null && seq === fullSeq;
    if (event.type === 'user/message') {
      const message = messageOf(event);
      if (message.source?.kind !== 'user') continue;
      const value = contentToText(message.content).trim();
      if (value === '') continue;
      userChars += value.length;
      userMessages.push(value);
      flushCollapsed();
      flushPendingAssistant();
      text(event, looksPasted(value) ? 'user-pasted' : 'user', value);
      lastAt = Math.max(lastAt, Number(event.time) || 0);
    } else if (event.type === 'assistant/message') {
      const content = event.data?.message?.content;
      const value = contentToText(content).trim();
      if (value === '') continue;
      if (work && !digest) {
        const piece = full ? { text: value, clipped: false } : clipWork(value, WORK_ASSISTANT_CLIP);
        text(event, 'assistant', piece.text, piece.clipped);
        lastAt = Math.max(lastAt, Number(event.time) || 0);
        continue;
      }
      // In dialogue and digest mode, keep the turn's latest substantive reply.
      pendingAssistant = { event, value, full };
      lastAt = Math.max(lastAt, Number(event.time) || 0);
    } else if (event.type === 'tool/call' && event.data && typeof event.data === 'object') {
      const name = typeof event.data.name === 'string' ? event.data.name : 'tool';
      const id = toolCallIdOf(event);
      const rawArgs = typeof event.data.arguments === 'string' ? event.data.arguments : JSON.stringify(event.data.arguments ?? {});
      if (showWork) {
        if (id !== '') calls.set(id, { seq: Number(event.seq) || 0, name });
        if (isCollapsibleCall(name, id, full)) {
          // Drop short intermediate filler chatter strictly before a collapsed exploration step.
          if (pendingAssistant && !pendingAssistant.full && pendingAssistant.value.length < 240 && !pendingAssistant.value.includes('`')) {
            pendingAssistant = null;
          } else {
            flushPendingAssistant();
          }
          recordCollapsed(Number(event.seq) || 0, event.time, name, true);
          continue;
        }
        flushCollapsed();
        flushPendingAssistant();
        const piece = full ? { text: rawArgs, clipped: false } : clipWork(rawArgs, WORK_ARGS_CLIP);
        text(event, 'tool-call', `${workName(name)} ${piece.text}`, piece.clipped);
        continue;
      }
      // A call only appears in the transcript if it fails.
      if (id !== '') {
        calls.set(id, {
          seq: Number(event.seq) || 0,
          name,
          call: `[tool-call] ${name} ${escapeToolText(clip(rawArgs, TOOL_ARGS_CLIP))}`,
        });
      }
    } else if (event.type === 'tool/result' && event.data && typeof event.data === 'object') {
      if (showWork) {
        const error = event.data.error;
        const value = contentToText(event.data.message?.content).trim()
          || [error?.name, error?.code].filter((part) => typeof part === 'string' && part !== '').join(' ');
        if (value === '') continue;
        const id = toolCallIdOf(event);
        const toolName = (id !== '' && (calls.get(id)?.name ?? callNamesById.get(id))) || 'tool';
        const failed = isFailedResult(event);
        if (!failed && isCollapsibleCall(toolName, id, full)) {
          recordCollapsed(Number(event.seq) || 0, event.time, toolName, !collapsed);
          continue;
        }
        flushCollapsed();
        const folded = !full && !failed && isReadOnlyExplorationTool(toolName) && value.length > 200 && scanSecrets(value).matches.length === 0;
        const body = full
          ? value
          : folded
            ? `[ok, ${value.length} chars read-only output folded]`
            : clipEnds(value, WORK_RESULT_HEAD, WORK_RESULT_TAIL);
        const clipped = !full && (folded || value.length > WORK_RESULT_HEAD + WORK_RESULT_TAIL);
        text(event, failed ? 'tool-error' : 'tool-result', `${workName(toolName)}: ${body}`, clipped);
        continue;
      }
      if (!(includeFailedExitCodes ? isFailedResult(event) : isErrorResult(event))) continue;
      const value = contentToText(event.data.message?.content).trim();
      if (value === '') continue;
      const id = toolCallIdOf(event);
      const owner = id !== '' ? calls.get(id) : undefined;
      blocks.push({
        kind: 'tool',
        callSeq: owner?.seq ?? (Number(event.seq) || 0),
        resultSeq: Number(event.seq) || 0,
        seq: Number(event.seq) || 0,
        time: Number(event.time) || 0,
        name: owner?.name ?? 'tool',
        call: owner?.call ?? '',
        result: `[tool-error] ${owner?.name ?? 'tool'}: ${escapeToolText(clip(value, TOOL_RESULT_CLIP))}`,
        error: true,
      });
    }
  }
  if (digest) {
    flushCollapsed();
    flushPendingAssistant();
  }
  return { blocks, userMessages, userChars, maxSeq, lastAt };
}

const toolCost = (block) => block.call.length + block.result.length + 2;

/** Pick tool blocks for one chunk: errors first (60% of the budget), then evenly spread. */
function selectToolBlocks(blocks, budget) {
  const selected = new Set();
  if (!(budget > 0) || blocks.length === 0) return selected;
  let spent = 0;
  for (const block of blocks) {
    if (!block.error) continue;
    const cost = toolCost(block);
    if (spent + cost > budget * 0.6) continue;
    selected.add(block);
    spent += cost;
  }
  const others = blocks.filter((block) => !block.error);
  if (others.length === 0 || spent >= budget) return selected;
  const average = others.reduce((sum, block) => sum + toolCost(block), 0) / others.length;
  const slots = Math.max(1, Math.min(others.length, Math.floor((budget - spent) / Math.max(1, average))));
  const step = Math.max(1, Math.floor(others.length / slots));
  for (let index = 0; index < others.length; index += step) {
    const cost = toolCost(others[index]);
    if (spent + cost > budget) continue;
    selected.add(others[index]);
    spent += cost;
  }
  return selected;
}

/** Cut a long string without splitting a surrogate pair. */
function splitText(text, size) {
  const pieces = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + size);
    const code = text.charCodeAt(end - 1);
    if (end < text.length && code >= 0xd800 && code <= 0xdbff) end -= 1;
    pieces.push(text.slice(start, end));
    start = end;
  }
  return pieces;
}

/** Host-owned event locations for exactly the text a chunk renders. */
export function transcriptEvidenceBlocks(items) {
  return items.flatMap((item) => item.kind === 'text' ? [item] : [
    ...(item.call ? [{ tag: 'tool-call', seq: item.callSeq ?? item.seq, text: item.call }] : []),
    ...(item.result ? [{ tag: item.error ? 'tool-error' : 'tool-result', seq: item.resultSeq ?? item.seq, text: item.result }] : []),
  ]);
}

function renderChunk(items, toolBudget) {
  const selected = selectToolBlocks(items.filter((item) => item.kind === 'tool'), toolBudget);
  const lines = [];
  let date = '';
  for (const item of items) {
    if (item.kind === 'tool' && !selected.has(item)) continue;
    const day = localDate(item.time);
    if (day !== '' && day !== date) {
      lines.push(`--- ${day} ---`);
      date = day;
    }
    if (item.kind === 'text') {
      lines.push(item.text);
    } else {
      if (item.call !== '') lines.push(item.call);
      if (item.result !== '') lines.push(item.result);
    }
  }
  return lines.join('\n');
}

/**
 * Split a transcript into bounded chunks, in order.
 * @param {ReturnType<typeof buildSessionTranscript>} transcript
 * @param {{chunkChars:number, toolCharsPerChunk:number}} options
 * @returns {Array<{text:string, firstSeq:number, lastSeq:number}>} `lastSeq` is the
 *   last event this chunk fully covers; a message split across chunks only counts
 *   as read in the chunk holding its final piece.
 */
export function chunkTranscript(transcript, { chunkChars, toolCharsPerChunk, resume }) {
  const blocks = Array.isArray(transcript?.blocks) ? transcript.blocks : [];
  if (blocks.length === 0) return [];
  const limit = Number.isFinite(chunkChars) && chunkChars > 0 ? chunkChars : Infinity;
  // Conversation comes first: tool evidence may use at most a third of a chunk.
  const toolBudget = Number.isFinite(toolCharsPerChunk) && toolCharsPerChunk > 0 && blocks.some((item) => item.kind === 'tool')
    ? Math.min(toolCharsPerChunk, limit / 3) : 0;
  // Date markers and tags live inside the text budget.
  const textLimit = Math.max(200, limit - toolBudget - 32);
  const chunks = [];
  let items = [];
  let textChars = 0;
  let firstSeq = 0;
  let lastSeq = 0;
  const close = (nextOffset) => {
    if (items.length === 0) return;
    chunks.push({ text: renderChunk(items, toolBudget), firstSeq, lastSeq, evidenceBlocks: transcriptEvidenceBlocks(items),
      ...(nextOffset ? { nextOffset } : {}) });
    items = [];
    textChars = 0;
    firstSeq = 0;
  };
  const add = (item, coveredSeq) => {
    items.push(item);
    if (firstSeq === 0) firstSeq = Number(item.seq) || 0;
    lastSeq = Math.max(lastSeq, coveredSeq);
  };
  for (const original of blocks) {
    const prefix = original.kind === 'text' ? `[${original.tag}] ` : '';
    const offset = original.kind === 'text' && resume?.seq === original.seq ? resume.offset : 0;
    const block = offset > 0 ? { ...original, text: prefix + original.text.slice(prefix.length + offset) } : original;
    if (block.kind === 'tool') {
      add(block, block.seq);
      continue;
    }
    const length = block.text.length + 17;
    if (length <= textLimit) {
      if (textChars + length > textLimit) close();
      add(block, block.seq);
      textChars += length;
      continue;
    }
    // Longer than a whole chunk: split it. Continuation pieces repeat the tag so
    // a cut can never leave content sitting at a line start.
    close();
    const pieces = splitText(block.text.slice(prefix.length), textLimit - prefix.length - 17);
    let next = offset;
    pieces.forEach((piece, index) => {
      const isLast = index === pieces.length - 1;
      add({ ...block, text: `${prefix}${escapeToolText(piece)}` }, isLast ? block.seq : Math.max(lastSeq, block.seq - 1));
      textChars += piece.length + prefix.length + 17;
      next += piece.length;
      if (!isLast) close({ seq: block.seq, offset: next });
    });
  }
  close();
  chunks[chunks.length - 1].lastSeq = Math.max(chunks[chunks.length - 1].lastSeq, Number(transcript.maxSeq) || 0);
  return chunks;
}

const PAGE_BLOCKS = 40;
const PAGE_CHARS = 24_000;
/** One message longer than this is shown cut, with the omitted length stated. */
const BLOCK_CHARS = 12_000;

function shown(line) {
  if (scanSecrets(line).matches.length > 0) return { text: '[sensitive passage omitted]', clipped: false };
  if (line.length <= BLOCK_CHARS) return { text: line, clipped: false };
  return { text: `${line.slice(0, BLOCK_CHARS)} […${line.length - BLOCK_CHARS} more characters not shown]`, clipped: true };
}

/**
 * One page of a session transcript for a Dream worker: each block with the
 * `seq` of the event it came from, from `fromSeq` on, in event order. Secrets
 * are replaced; a text block keeps its `[user]` / `[user-pasted]` / `[assistant]`
 * label.
 * @param {ReturnType<typeof buildSessionTranscript>} transcript
 * @param {{fromSeq?:number, limit?:number}} [options]
 * @returns {{text:string, count:number, lastSeq:number, nextFromSeq:number|null, clipped:boolean}}
 *   `nextFromSeq` is the cursor for the rest, or null when the page reaches the end.
 */
export function renderTranscriptPage(transcript, { fromSeq = 0, limit = PAGE_BLOCKS } = {}) {
  const blocks = (Array.isArray(transcript?.blocks) ? transcript.blocks : [])
    .filter((block) => block.seq >= fromSeq)
    .sort((a, b) => a.seq - b.seq);
  const cap = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 100) : PAGE_BLOCKS;
  const lines = [];
  let date = '';
  let chars = 0;
  let count = 0;
  let lastSeq = fromSeq - 1;
  let clipped = false;
  for (const block of blocks) {
    let blockClipped = Boolean(block.clipped);
    const renderLine = (seq, value) => {
      const result = shown(value);
      if (result.clipped) blockClipped = true;
      return `[seq ${seq}] ${result.text}`;
    };
    const body = block.kind === 'text'
      ? [renderLine(block.seq, block.text)]
      : [
        ...(block.call ? [renderLine(block.callSeq ?? block.seq, block.call)] : []),
        renderLine(block.resultSeq ?? block.seq, block.result),
      ];
    const day = localDate(block.time);
    const marker = day !== '' && day !== date ? [`--- ${day} ---`] : [];
    const size = [...marker, ...body].reduce((sum, line) => sum + line.length + 1, 0);
    if (count > 0 && (count >= cap || chars + size > PAGE_CHARS)) {
      return { text: lines.join('\n'), count, lastSeq, nextFromSeq: block.seq, clipped };
    }
    lines.push(...marker, ...body);
    if (marker.length > 0) date = day;
    if (blockClipped) clipped = true;
    chars += size;
    count += 1;
    lastSeq = block.seq;
  }
  return { text: lines.join('\n'), count, lastSeq, nextFromSeq: null, clipped };
}
