import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { toolsEnv } from '../../test/v10-helpers.mjs';
import { buildInjectionText, buildMemoryContextText, memoryInstructions, openingDirectories } from '../../src/opening.js';
import { changePin } from '../../src/opening-pins.js';

const start = Date.UTC(2026, 11, 10);

function transcript(id, rows, cwd, createdAt) {
  const events = [];
  const add = (type, data) => events.push({ type, data, seq: events.length + 1, time: createdAt + events.length });
  for (const row of rows) {
    if (row.user) add('user/message', { role: 'user', source: { kind: 'user' }, content: row.user });
    else if (row.assistant) add('assistant/message', { message: { role: 'assistant', content: row.assistant } });
    else {
      const callId = id + '-' + events.length;
      add('tool/call', { callId, name: 'fixture', arguments: JSON.stringify({ command: row.command }) });
      add('tool/result', { message: { toolCallId: callId, content: row.output + '\n[exit code: ' + row.exit + ']' } });
    }
  }
  add('turn/end', {});
  return { session: { id, cwd, createdAt }, events };
}

export async function setup(t, data) {
  const env = await toolsEnv(t, { userMemory: 'project', recallMode: 'agent' });
  const { host, pctx, runtime, definitions, workspaceDir } = env;
  const sessions = new Map();
  const other = path.join(env.tmp, 'other');
  if (data.otherProject) await mkdir(other);
  for (const [group, cwd] of [[data.sessions, workspaceDir], [data.otherProject, other]]) {
    for (const [id, rows] of Object.entries(group ?? {})) {
      sessions.set(id, transcript(id, rows, cwd, start + sessions.size * 60000));
    }
  }
  host.services.sessionQuery = {
    filterSessions: async () => [...sessions.values()].map(({ session }) => ({ header: session })),
    readSession: async id => sessions.get(id),
  };
  for (const [i, { file, pin, ...note }] of (data.notes ?? []).entries()) {
    const modified = new Date(start + i * 1000).toISOString();
    await pctx.store.writeRawEntry(file, { type: 'project', modified, ...note });
    if (pin) await changePin(runtime, pctx, file, true);
  }
  const exec = { sessionId: 'reader', agent: { id: 'reader' } };
  const tool = (name, args) => definitions.get(name).execute(args, exec);
  const read = (file, extra) => tool('memory_read', { file, ...extra });
  const search = (query, extra) => tool('memory_search', { query, ...extra });
  const openingInput = async (session = 'reader') => ({
    ...await openingDirectories(runtime, pctx, 'agent'),
    userMemory: runtime.config.userMemory,
    readOnly: (await runtime.sessionFlags(pctx, session)).learn === false,
    recallMode: 'agent',
  });
  const opening = async (session = 'reader') => buildInjectionText(await openingInput(session));
  const prompt = async (session = 'reader') => {
    const input = await openingInput(session);
    return { system: memoryInstructions(input), context: buildMemoryContextText(input) };
  };
  return { ...env, read, search, opening, prompt, tool, sessions };
}
