import { React, h } from './react.js';
import { subscribeMemoryStatusChanged } from './chip-bus.js';

const paths = {
  isolated: 'M4 7h8v7H4z M5 7V5a3 3 0 0 1 6 0v2',
  private: 'M2 2l12 12 M3 6v7h7 M6 3h7v7',
  review: 'M8 2a6 6 0 1 0 .01 0 M8 5v3l2 1',
};

export function SidebarMarker({ memSessionId, memT, subscribe }) {
  const [state, set] = React.useState(null);
  React.useEffect(() => subscribe(memSessionId, set), [memSessionId, subscribe]);
  const mark = state?.id === memSessionId && state?.mark;
  if (!Object.hasOwn(paths, mark)) return null;
  const label = memT('sidebar.' + mark);
  return h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', role: 'img',
    stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
    'data-cc-memory-mark': mark, 'aria-label': label },
  h('title', null, label), h('path', { d: paths[mark] }));
}

// One debounced request per visible batch, with a single refresh timer.
// No Session objects or note content are bound to sidebar rows.
export function markerSubscription(backend) {
  const rows = new Map();
  let refresh, timer, off, revision = 0;
  const schedule = () => {
    clearTimeout(refresh);
    const version = ++revision;
    refresh = setTimeout(async () => {
      const ids = [...rows.keys()];
      for (let i = 0; i < ids.length; i += 48) {
        const batch = ids.slice(i, i + 48);
        const data = await backend.sidebar(batch).catch(() => null);
        if (version !== revision) return;
        for (const id of batch) for (const set of rows.get(id) ?? []) set({ id, mark: data?.markers?.[id] });
      }
    }, 80);
  };
  return (id, set) => {
    if (!id) return;
    if (!rows.size) {
      off = subscribeMemoryStatusChanged(schedule);
      timer = setInterval(() => { if (document.visibilityState !== 'hidden') schedule(); }, 60000);
    }
    if (!rows.has(id)) rows.set(id, new Set());
    rows.get(id).add(set);
    schedule();
    return () => {
      rows.get(id)?.delete(set);
      if (!rows.get(id)?.size) rows.delete(id);
      if (!rows.size) {
        revision++;
        clearTimeout(refresh);
        clearInterval(timer);
        off();
      }
    };
  };
}
