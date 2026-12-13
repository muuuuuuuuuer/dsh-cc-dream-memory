/** Decode host session messages and tool events without loading any workflow. */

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

/** This plugin's own tools: their arguments and output are memory text, not evidence. */
export const isMemoryToolName = (name) => typeof name === 'string' && /^memory_/u.test(name);

const READ_ONLY_TOOL_RE = /^(?:read|glob|grep)$/u;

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

/** Common read-only inspection tools whose large successful output can be folded in Dream's work view. */
export function isReadOnlyExplorationTool(name) {
  return typeof name === 'string' && READ_ONLY_TOOL_RE.test(name.trim());
}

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
export function isFailedResult(event) {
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
