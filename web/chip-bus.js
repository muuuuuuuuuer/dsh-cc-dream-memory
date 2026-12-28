/**
 * Lightweight in-browser + cross-window event bus so composer status chips
 * refresh right away after memory writes, toggles, Dream reviews, or recall
 * dismissals across every open DSH tab/window instead of waiting for 60s polls.
 */

const CHANNEL_NAME = 'dsh-cc-dream-memory-sync';
const listeners = new Set();
let channel = null;

function dispatchLocal(sessionId) {
  for (const listener of [...listeners]) {
    try {
      listener(sessionId);
    } catch {
      /* one listener error must never block other subscribers */
    }
  }
}

function ensureChannel() {
  if (channel !== null) return channel;
  if (typeof window === 'undefined' || typeof BroadcastChannel !== 'function') return null;
  try {
    channel = new BroadcastChannel(CHANNEL_NAME);
    channel.onmessage = (event) => {
      const sid = typeof event?.data?.sessionId === 'string' ? event.data.sessionId : '';
      dispatchLocal(sid);
    };
  } catch {
    channel = null;
  }
  return channel;
}

/**
 * Subscribe to memory status invalidation notifications.
 * @param {(sessionId?: string) => void} listener
 * @returns {() => void} unsubscribe
 */
export function subscribeMemoryStatusChanged(listener) {
  if (typeof listener !== 'function') return () => {};
  ensureChannel();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Notify mounted memory chips (in this window and any other open DSH window)
 * that status may have changed.
 * Omit `sessionId` (or pass empty string) to refresh every mounted chip.
 * @param {string} [sessionId]
 */
export function notifyMemoryStatusChanged(sessionId = '') {
  const sid = typeof sessionId === 'string' ? sessionId : '';
  dispatchLocal(sid);
  const bc = ensureChannel();
  if (bc) {
    try {
      bc.postMessage({ sessionId: sid });
    } catch {
      /* ignore closed or restricted channel */
    }
  }
}
