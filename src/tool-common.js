export const OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    ok: { type: 'boolean', description: 'Whether the operation succeeded.' },
    error: { type: 'string', description: 'Stable error code when ok is false.' },
  },
  required: ['ok'],
  additionalProperties: true,
});
export function autoMemoryOn(config) {
  return !(config && (config.enabled === false || config.autoMemoryEnabled === false));
}

export function autoMemoryDisabled(config) {
  if (config && config.enabled === false) {
    return {
      ok: false,
      error: 'plugin-disabled',
      message: 'the memory plugin is disabled; enable it in the Memory panel (Settings) or plugin config',
    };
  }
  return {
    ok: false,
    error: 'auto-memory-disabled',
    message: 'auto memory is off; enable it in the Memory panel (Settings) or plugin config',
  };
}

export function argsOf(args) {
  return args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {};
}

export function toolError(error) {
  const rawCode = typeof error?.code === 'string' && error.code !== '' ? error.code : 'INTERNAL';
  const result = {
    ok: false,
    error: rawCode,
    message: String(error?.message ?? error ?? rawCode),
  };
  if (Array.isArray(error?.warnings)) result.warnings = error.warnings;
  if (Array.isArray(error?.matches)) result.matchers = error.matches.map((match) => match.rule);
  if (typeof error?.existingFile === 'string' && error.existingFile !== '') result.existingFile = error.existingFile;
  return result;
}

export function sessionIdOf(exec) {
  if (typeof exec?.sessionId === 'string' && exec.sessionId !== '') return exec.sessionId;
  return typeof exec?.agent?.id === 'string' ? exec.agent.id : '';
}

// Render a JSON tool value as one text content block.
export function renderValue(_args, value) {
  let text;
  if (typeof value === 'string') text = value;
  else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }
  return [{ type: 'text', text: text ?? 'null' }];
}

// Resolve the calling agent's project context, or a structured error.
export async function projectFor(runtime, exec) {
  const agent = exec?.agent;
  if (!agent || typeof agent.id !== 'string' || agent.id === '') {
    return { error: { ok: false, error: 'no-agent', message: 'memory tools require a live agent context' } };
  }
  let projectContext;
  try {
    projectContext = await runtime.forAgent(agent);
  } catch (error) {
    return { error: toolError(error) };
  }
  if (!projectContext || !projectContext.store || !projectContext.paths) {
    return {
      error: {
        ok: false,
        error: 'no-project',
        message: "could not resolve this project's memory directory",
      },
    };
  }
  return { agent, projectContext };
}

export async function userLayer(runtime, projectContext) {
  const user = await runtime.userContext?.(projectContext);
  return user ? { ...projectContext, ...user } : undefined;
}

export async function sessionIsolated(runtime, projectContext, exec) {
  await projectContext.state?.read?.().catch(() => {});
  const sessionId = sessionIdOf(exec);
  const flags = sessionId ? await runtime.sessionFlags?.(projectContext, sessionId) : null;
  if (flags?.flagsUnavailable === true) {
    return {
      ok: false,
      error: 'session-flags-unavailable',
      message: 'Session privacy settings cannot be read right now; memory tools are paused until the flags file can be read.',
    };
  }
  if (flags?.isolate === true) {
    return {
      ok: false,
      error: 'session-isolated',
      message: 'This session is isolated from memory; read and write memory tools are disabled. Run /memory session isolate off to re-enable.',
    };
  }
  return null;
}

// Find a note by file name: the project store first, then the user store.
export async function locate(runtime, projectContext, file, allowEntry) {
  const user = await userLayer(runtime, projectContext);
  const raw = typeof file === 'string' ? file.trim() : '';
  if (raw.startsWith('user/') && user) {
    const name = raw.slice('user/'.length);
    return { ctx: user, label: 'user', entry: await user.store.readEntry(name, 'project', { allowEntry }) };
  }
  const bare = raw.startsWith('project/') ? raw.slice('project/'.length) : raw;
  let missing;
  for (const [label, ctx] of [['project', projectContext], ...(user && !raw.startsWith('project/') ? [['user', user]] : [])]) {
    try {
      return { ctx, label, entry: await ctx.store.readEntry(bare, 'project', { allowEntry }) };
    } catch (error) {
      if (error?.code !== 'NOT_FOUND') throw error;
      missing ??= error;
    }
  }
  throw missing;
}
