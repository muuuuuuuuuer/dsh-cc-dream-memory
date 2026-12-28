// A fork inherits privacy even when its intermediate agents have been unloaded.
import { untilAborted } from './async-io.js';
import { sessionHints } from './session-cwd.js';

export async function parentIds(ctx, header, lookup) {
  const seen = new Set([header?.id]);
  const ids = [];
  let next = header?.parentSession;
  const query = ctx?.get?.('sessionQuery');
  while (next) {
    if (typeof next !== 'string' || seen.has(next)) throw Error('Invalid session lineage');
    seen.add(next);
    ids.push(next);
    let parent = lookup(next);
    if (!parent && typeof query?.traceSession === 'function') {
      const signal = AbortSignal.timeout(1500);
      const trace = await untilAborted(query.traceSession(next, signal), signal);
      if (!trace?.complete || trace.target?.header?.id !== next) throw Error('Incomplete session lineage');
      for (const { header: item } of trace.ancestors) {
        if (!item?.id || seen.has(item.id)) throw Error('Invalid session lineage');
        seen.add(item.id);
        ids.push(item.id);
      }
      break;
    }
    if (!parent && typeof query?.filterSessions === 'function') {
      const signal = AbortSignal.timeout(1500);
      const rows = await untilAborted(query.filterSessions([{ kind: 'id', values: [next] }], signal), signal);
      parent = rows?.find(row => row.header?.id === next)?.header;
    }
    next = parent?.parentSession;
  }
  return ids;
}

// One host corpus observation per privacy check, regardless of fork depth.
export async function inheritWithdrawals(ctx, flags, live) {
  const query = ctx?.get?.('sessionQuery');
  if (!Object.values(flags).some(row => row?.learn === false || row?.isolate)) return flags;
  if (typeof query?.filterSessions !== 'function') {
    const header = live?.header;
    if (header?.isSeeded && !header.parentSession) flags[header.id] = { isolate: true, learn: false };
    return flags;
  }
  const signal = AbortSignal.timeout(1500);
  const rows = await untilAborted(query.filterSessions([], signal), signal);
  const headers = new Map(rows.map(({ header }) => [header.id, header]));
  if (live?.header?.id) headers.set(live.header.id, live.header);
  const children = new Map();
  const link = (parent, child) => {
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(child);
  };
  const forks = new Map();
  const hints = header => sessionHints(ctx, header, live?.header?.id === header.id ? live : undefined);
  for (const header of headers.values()) {
    if (header.parentSession) link(header.parentSession, header.id);
    else if (header.isSeeded) forks.set(header.id, hints(header)?.inherited);
  }
  // Attach restrictions only. A collision can narrow access, never grant it.
  // A cold projection must not turn an anonymous fork into an independent source.
  if (forks.size) {
    const owners = new Map();
    for (const header of headers.values()) {
      const key = hints(header)?.first;
      if (!key) continue;
      if (!owners.has(key)) owners.set(key, []);
      owners.get(key).push(header.id);
    }
    for (const [id, inherited] of forks) {
      if (!inherited?.length || inherited.some(key => !key || !owners.has(key))) {
        flags[id] = { ...flags[id], isolate: true, learn: false };
        continue;
      }
      for (const key of inherited) for (const parent of owners.get(key)) link(parent, id);
    }
  }
  const queue = Object.keys(flags).filter(id => flags[id]?.learn === false || flags[id]?.isolate);
  for (const parent of queue) {
    for (const id of children.get(parent) ?? []) {
      if (flags[id]?.learn === false && (!flags[parent].isolate || flags[id].isolate)) continue;
      flags[id] = { ...flags[id], learn: false, ...(flags[parent].isolate ? { isolate: true } : {}) };
      queue.push(id);
    }
  }
  return flags;
}
