/**
 * Optional DSH Session projection (`ctx.sessionProjections`) tracking pure
 * log-derived memory activity per session: turns, recall attachments,
 * non-zero tool failures, and memory tool writes.
 *
 * Follows `dsh-doc/references/practices.md`:
 * - pure synchronous `apply(state, event)` returning the exact same reference
 *   on ignored events so untouched state costs nothing downstream;
 * - plain JSON state with explicit `stateVersion` for incremental checkpoints;
 * - `wire.view` exposes the compact derived summary to browser clients without
 *   rescanning session logs.
 */
import { isMemoryToolName, toolResultExitCode } from './dream-session-text.js';
import { RECALL_SOURCE_KIND } from './recall.js';

export const MEMORY_PROJECTION_KEY = 'ccMemoryActivity';
export const MEMORY_PROJECTION_VERSION = 1;

export function initialMemoryProjectionState() {
  return {
    turns: 0,
    recalls: 0,
    toolFailures: 0,
    memoryWrites: 0,
    lastSeq: -1,
  };
}

/**
 * Pure synchronous fold over committed Session events.
 * Returns the exact input `state` reference when an event does not matter.
 */
export function applyMemoryProjectionEvent(state, event) {
  if (!event || typeof event !== 'object') return state;
  const seq = Number.isSafeInteger(event.seq) ? event.seq : state.lastSeq;
  if (event.type === 'turn/end') {
    return { ...state, turns: state.turns + 1, lastSeq: seq };
  }
  if (event.type === 'user/message') {
    const kind = event?.data?.message?.source?.kind ?? event?.data?.source?.kind;
    if (kind === RECALL_SOURCE_KIND) {
      return { ...state, recalls: state.recalls + 1, lastSeq: seq };
    }
    return state;
  }
  if (event.type === 'tool/call') {
    const name = event?.data?.name;
    if (name === 'memory_save' || name === 'memory_update') {
      return { ...state, memoryWrites: state.memoryWrites + 1, lastSeq: seq };
    }
    return state;
  }
  if (event.type === 'tool/result') {
    const name = event?.data?.name ?? event?.data?.toolName ?? event?.data?.message?.toolName;
    if (isMemoryToolName(name)) return state;
    const code = toolResultExitCode(event);
    if (Number.isSafeInteger(code) && code !== 0) {
      return { ...state, toolFailures: state.toolFailures + 1, lastSeq: seq };
    }
    return state;
  }
  return state;
}

export const MEMORY_PROJECTION_DEFINITION = Object.freeze({
  key: MEMORY_PROJECTION_KEY,
  stateVersion: MEMORY_PROJECTION_VERSION,
  init: initialMemoryProjectionState,
  apply: applyMemoryProjectionEvent,
  wire: {
    view: (state) => state,
  },
});

/**
 * Register the projection on `ctx.sessionProjections` when the host provides it.
 * Degrades to a no-op in headless or standalone test environments.
 */
export function registerMemoryProjection(ctx) {
  const projections = ctx?.get?.('sessionProjections');
  if (!projections || typeof projections.register !== 'function') return () => {};
  try {
    const dispose = projections.register(MEMORY_PROJECTION_DEFINITION);
    return typeof dispose === 'function' ? dispose : () => {};
  } catch (error) {
    // Some host builds validate stateSchema with zod; degrade cleanly without
    // disturbing the rest of the plugin.
    // eslint-disable-next-line no-console
    console.warn('[cc-memory] sessionProjections.register skipped:', error?.message ?? error);
    return () => {};
  }
}
