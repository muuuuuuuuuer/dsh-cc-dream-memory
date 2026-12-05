/** Session-log projection of completed writes, recall and tool activity. */
import { z } from 'zod';
import { contentToText, isMemoryToolName, toolCallIdOf, toolResultExitCode } from './dream-session-text.js';
import { RECALL_SOURCE_KIND } from './recall.js';

export const MEMORY_PROJECTION_KEY = 'ccMemoryActivity';
export const MEMORY_PROJECTION_VERSION = 2;

const viewSchema = z.object({
  turns: z.int().nonnegative(),
  recalls: z.int().nonnegative(),
  toolFailures: z.int().nonnegative(),
  memoryWrites: z.int().nonnegative(),
  lastWriteFile: z.string().max(160),
  lastRecallSeq: z.int().min(-1),
  lastSeq: z.int().min(-1),
});
const stateSchema = z.object({ activity: viewSchema, pendingTools: z.array(z.tuple([z.string(), z.string()])).max(128) });

export function initialMemoryProjectionState() {
  return {
    activity: {
      turns: 0, recalls: 0, toolFailures: 0, memoryWrites: 0, lastWriteFile: '', lastRecallSeq: -1, lastSeq: -1,
    },
    pendingTools: [],
  };
}

function committedWrite(result) {
  if (result?.isError) return null;
  try {
    const value = JSON.parse(contentToText(result?.content));
    return value?.ok === true && (value.written === true || value.deleted === true || value.renamed === true)
      && typeof value.file === 'string' && value.file !== ''
      ? value.file.slice(0, 160) : null;
  } catch {
    return null;
  }
}

export function applyMemoryProjectionEvent(state, event) {
  if (!event || typeof event !== 'object') return state;
  const { activity, pendingTools } = state;
  const seq = Number.isSafeInteger(event.seq) ? event.seq : activity.lastSeq;
  if (event.type === 'turn/end') {
    return { activity: { ...activity, turns: activity.turns + 1, lastSeq: seq }, pendingTools: [] };
  }
  const data = event.data ?? {};
  if (event.type === 'user/message') {
    const kind = data.message?.source?.kind ?? data.source?.kind;
    if (kind === RECALL_SOURCE_KIND) {
      return { ...state, activity: { ...activity, recalls: activity.recalls + 1, lastRecallSeq: seq, lastSeq: seq } };
    }
  }
  if (event.type === 'tool/call' && isMemoryToolName(data.name)) {
    const id = toolCallIdOf(event) || data.id;
    if (typeof id !== 'string' || id === '') return state;
    return { ...state, pendingTools: [...pendingTools.filter(([key]) => key !== id), [id, data.name]].slice(-128) };
  }
  if (event.type === 'tool/result') {
    const id = toolCallIdOf(event);
    const entry = pendingTools.find(([key]) => key === id);
    const name = entry?.[1] ?? data.name ?? data.toolName ?? data.message?.toolName;
    if (isMemoryToolName(name)) {
      const remaining = entry ? pendingTools.filter(([key]) => key !== id) : pendingTools;
      const file = !data.isError && !data.error && (name === 'memory_save' || name === 'memory_update')
        ? committedWrite(data.message ?? data) : null;
      if (file) return { activity: { ...activity, memoryWrites: activity.memoryWrites + 1, lastWriteFile: file, lastSeq: seq }, pendingTools: remaining };
      return entry ? { ...state, pendingTools: remaining } : state;
    }
    const code = toolResultExitCode(event);
    if (Number.isSafeInteger(code) && code !== 0) {
      return { ...state, activity: { ...activity, toolFailures: activity.toolFailures + 1, lastSeq: seq } };
    }
  }
  return state;
}

export const MEMORY_PROJECTION_DEFINITION = Object.freeze({
  key: MEMORY_PROJECTION_KEY,
  stateVersion: MEMORY_PROJECTION_VERSION,
  stateSchema,
  init: initialMemoryProjectionState,
  apply: applyMemoryProjectionEvent,
  wire: { viewSchema, view: (state) => state.activity },
});

/** Await the Host handle even when the plugin is disposed during registration. */
export function registerMemoryProjection(ctx) {
  const projections = ctx?.get?.('sessionProjections');
  if (typeof projections?.register !== 'function') return () => {};
  const registration = Promise.resolve().then(() => projections.register(MEMORY_PROJECTION_DEFINITION))
    .catch((error) => {
      console.warn('[cc-memory] sessionProjections.register skipped:', error?.message ?? error);
    });
  return async () => {
    const handle = await registration;
    if (typeof handle?.dispose === 'function') await handle.dispose();
    else if (typeof handle === 'function') await handle();
  };
}
