import { currentHostKey, currentSessionCwd } from './session-cwd.js';
import { buildPaths } from './paths.js';
import { ProjectState } from './state.js';
import { mapNoteFiles, untilAborted } from './async-io.js';

// A list render must not resume agents, create stores or read transcripts.
// Use only the requested rows, grouping by project for state reads.
export async function sidebarMarkers(runtime, ids) {
  const markers = Object.create(null);
  const query = runtime.ctx?.get?.('sessionQuery');
  if (!runtime.config.enabled || !query?.filterSessions || !ids.length) return markers;
  const signal = AbortSignal.timeout(1500);
  const rows = await untilAborted(query.filterSessions([{ kind: 'id', values: ids }], signal), signal);
  const groups = new Map();
  for (const { header } of rows) {
    if (!ids.includes(header?.id)) continue;
    const { id } = header;
    const project = runtime.bySession.get(id);
    let paths = project?.paths;
    if (!paths) {
      const cwd = currentSessionCwd(runtime.ctx, header);
      if (!cwd || currentHostKey(runtime.ctx, header) !== '' || runtime.isMemoryWorkspace(id, cwd)) continue;
      paths = buildPaths({ memoryRoot: runtime.config.memoryRoot, homeDir: runtime.homeDir,
        workspaceDir: cwd, projectId: runtime.identityFor(cwd).projectId });
    }
    if (!groups.has(paths.projectDir)) groups.set(paths.projectDir, { paths, sessions: [] });
    groups.get(paths.projectDir).sessions.push(id);
  }
  await mapNoteFiles([...groups.values()], async ({ paths, sessions }) => {
    const state = new ProjectState(paths);
    const snapshot = await state.read();
    const flags = await runtime.readEvidenceFlags({ state });
    for (const id of sessions) {
      if (flags[id]?.isolate) markers[id] = 'isolated';
      else if (flags[id]?.learn === false) markers[id] = 'private';
      else if (snapshot.dreamPending?.length) markers[id] = 'review';
    }
  });
  return markers;
}
