// Decode host session messages and tool events without loading any workflow.
import { isDeepStrictEqual } from 'node:util';

// A PTC program can print arbitrary text or no text. Only paired dispatch
// events identify the actual command and its result. Keep both original seqs.
export function evidenceEvents(events) {
  if (!events.some(e => e?.type === 'tool/ptc-dispatch' || e?.type === 'tool/ptc-dispatch-start'
    || (e?.type === 'tool/call' && ['run_code', 'cua_run_code'].includes(e.data?.name)))) return events;
  const programs = new Set();
  const starts = new Map();
  const rows = [];
  for (const event of events) {
    if (!event) continue;
    const { type, data } = event;
    if (type === 'tool/call' && ['run_code', 'cua_run_code'].includes(data?.name)) {
      programs.add(data.callId);
      continue;
    }
    if (type === 'tool/result' && programs.delete(toolCallIdOf(event))) continue;
    if (type !== 'tool/ptc-dispatch-start' && type !== 'tool/ptc-dispatch') {
      rows.push(event);
      continue;
    }
    const { rootCallId, parentCallId, subCallId, name } = data ?? {};
    if (![rootCallId, parentCallId, subCallId, name].every(s => typeof s === 'string' && s)
      || !programs.has(rootCallId) || !Number.isSafeInteger(event.seq)) continue;
    if (type === 'tool/ptc-dispatch-start') {
      starts.set(subCallId, starts.has(subCallId) ? null : { event, index: rows.length });
      rows.push(null);
      continue;
    }
    const pending = starts.get(subCallId);
    const start = pending?.event;
    starts.set(subCallId, null);
    if (!start || start.seq >= event.seq || start.data.rootCallId !== rootCallId
      || start.data.parentCallId !== parentCallId || start.data.name !== name
      || !isDeepStrictEqual(start.data.arguments, data.arguments) || typeof data.isError !== 'boolean') continue;
    rows[pending.index] = { ...start, type: 'tool/call', data: { ...start.data, callId: subCallId } };
    rows.push({ ...event, type: 'tool/result', data: { message: { toolCallId: subCallId,
        content: data.content, isError: data.isError }, error: data.error } });
  }
  return rows.filter(Boolean);
}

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

// This plugin's own tools: their arguments and output are memory text, not evidence.
export const isMemoryToolName = (name) => typeof name === 'string' && /^memory_/u.test(name);

// Tools that change files; a note's `edit` field names the files its remedy changes.
export const EDIT_TOOL_RE = /^(?:edit|write|apply_patch)$/u;
const PATCH_FILE = /^\*\*\* (?:Update|Add) File:\s*(.+?)\s*$/gmu;

export const editPath = (file) => String(file ?? '').trim().replace(/\\/gu, '/').replace(/^(?:\.\/)+/u, '');

// The files one edit tool call changes.
export function editedPaths(name, args) {
  if (!EDIT_TOOL_RE.test(name ?? '') || !args || typeof args !== 'object') return [];
  const direct = typeof args.file_path === 'string' && args.file_path.trim() ? [args.file_path] : [];
  const patched = typeof args.input === 'string' ? [...args.input.matchAll(PATCH_FILE)].map((match) => match[1]) : [];
  return [...new Set([...direct, ...patched].map(editPath).filter(Boolean))];
}

// The arguments of a stored `tool/call`: the host stores them as a JSON string; null when they are not JSON.
export function parseToolArguments(call) {
  const raw = call?.data?.arguments;
  if (typeof raw !== 'string') return raw ?? null;
  const text = raw.trimStart();
  if (!text.startsWith('{')) return raw;
  try { return JSON.parse(text); } catch { return null; }
}

export function toolCommandOf(args) {
  const command = typeof args === 'string' ? args : args?.command;
  return typeof command === 'string' ? command : '';
}

export function messageOf(event) {
  return (event?.type === 'user/message' ? event.data : event?.data?.message) ?? {};
}

export function toolCallIdOf(event) {
  const data = event?.data ?? {};
  const id = event?.type === 'tool/result' ? data.message?.toolCallId : data.callId;
  return typeof id === 'string' ? id : '';
}

// A stored tool result failed in the tool itself: the host's `isError`, or an `error` beside the message.
export function isErrorResult(event) {
  const data = event?.data ?? {};
  return data.message?.isError === true || data.message?.error != null || data.error != null;
}

const HOST_EXIT_MARKER = /\[exit code: (-?\d+)\]\s*$/u;

// Native and PTC logs retain the rendered shell text but omit the live value.
// Only a whole acknowledgement or a terminal marker identifies an unfinished job.
function incompleteShellOutput(text) {
  const output = text.trimEnd();
  if (/^started background job \S+$/u.test(output)) return true;
  if (/(?:^|\n)\[still running after \d+(?:\.\d+)?(?:e-\d+)?ms; moved to background job [^\s\]]+\]$/u.test(output)) return true;
  if (/(?:^|\n)\[exit code: null\]$/u.test(output)) return true;
  // A timeout or stop can precede a numeric process exit code.
  return /(?:^|\n)\[(?:timed out after \d+(?:\.\d+)?(?:e-\d+)?ms|stopped: [^\r\n]+)\](?:\r?\n\[exit code: -?\d+\])?$/u.test(output);
}

// The one exit-status reader.
export function exitCodeOf(result) {
  const value = result?.value;
  if (value?.kind === 'background' || value?.kind === 'promoted' || value?.timedOut || value?.aborted
    || value?.stopped != null || value?.signal || value?.sandbox?.denied || value?.sandbox?.runnerFailed) return undefined;
  if (value?.kind === 'foreground') return Number.isSafeInteger(value.exitCode) ? value.exitCode : undefined;
  const marker = contentToText(result?.content).match(HOST_EXIT_MARKER);
  return marker ? Number(marker[1]) : undefined;
}

export const isShellTool = name => ['bash', 'pwsh', 'powershell', 'shell'].includes(name);

// Only a completed host shell call can imply zero from a missing exit marker.
export function toolResultExitCode(event, { commandTool } = {}) {
  if (isErrorResult(event)) return undefined;
  const message = event?.data?.message;
  if (!message) return undefined;
  const output = contentToText(message.content);
  if (/\[killed by signal:|\[sandbox:|\[timed out\]/iu.test(output)) return undefined;
  const renderedShell = message.value == null && message.content != null && isShellTool(commandTool);
  if (renderedShell && incompleteShellOutput(output)) return undefined;
  return exitCodeOf(message) ?? (renderedShell ? 0 : undefined);
}

// A long, structured message is forwarded material rather than the user's own words.
export function looksPasted(value) {
  if (value.length < PASTE_MIN_CHARS) return false;
  const lines = value.split(/\r\n|\r|\n/);
  if (lines.length >= PASTE_MIN_LINES) return true;
  const structured = lines.filter((line) => /^\s*(#{1,6}\s|\||```|[-*]\s|\d+\.\s|>)/.test(line)).length;
  return structured >= PASTE_MIN_STRUCTURED_LINES;
}

export function localDate(time) {
  const value = Number(time);
  if (!Number.isFinite(value) || value <= 0) return '';
  const date = new Date(value);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
