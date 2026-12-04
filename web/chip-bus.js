/**
 * Lightweight in-browser event bus so composer status chips refresh right away
 * after memory writes, toggles, Dream reviews, or recall dismissals instead of
 * waiting for the 60s background poll.
 */

const listeners = new Set();

/**
 * Subscribe to memory status invalidation notifications.
 * @param {(sessionId?: string) => void} listener
 * @returns {() => void} unsubscribe
 */
export function subscribeMemoryStatusChanged(listener) {
  if (typeof listener !== 'function') return () => {};
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Notify mounted memory chips that status may have changed.
 * Omit `sessionId` (or pass empty string) to refresh every mounted chip.
 * @param {string} [sessionId]
 */
export function notifyMemoryStatusChanged(sessionId = '') {
  const sid = typeof sessionId === 'string' ? sessionId : '';
  for (const listener of [...listeners]) {
    try {
      listener(sid);
    } catch {
      /* one listener error must never block other subscribers */
    }
  }
}
