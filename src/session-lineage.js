// A fork inherits privacy even when its intermediate agents have been unloaded.
import { untilAborted } from './async-io.js';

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
export async function inheritWithdrawals(ctx, flags) {
  const query = ctx?.get?.('sessionQuery');
  if (!Object.values(flags).some(row => row?.learn === false || row?.isolate)
    || typeof query?.filterSessions !== 'function') return flags;
  const signal = AbortSignal.timeout(1500);
  const rows = await untilAborted(query.filterSessions([], signal), signal);
  const children = new Map();
  for (const { header } of rows) {
    if (!header?.parentSession) continue;
    if (!children.has(header.parentSession)) children.set(header.parentSession, []);
    children.get(header.parentSession).push(header.id);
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
