export function isDelegated(value) {
  const session = value?.session ?? value;
  const header = session?.header ?? value?.header ?? session;
  const origin = header?.origin ?? session?.origin ?? value?.origin;
  if (origin === 'subagent') return true;
  const depth = header?.delegationDepth ?? session?.delegationDepth ?? value?.delegationDepth;
  if (typeof depth === 'number' && depth > 0) return true;
  if (origin === 'rewind' || origin === 'side') return false;
  // DSH 0.3 (session format v4+) stamps origin/delegationDepth on subagents;
  // parentSession alone may belong to a historical ordinary fork.
  if (typeof header?.version === 'number' && header.version >= 4) return false;
  return Boolean(header?.parentSession);
}
