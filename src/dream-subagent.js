// Dream as a host subagent.

import { USE_ENVIRONMENTS, USE_KINDS } from './memory-applicability.js';
import { randomUUID } from 'node:crypto';
import { untilAborted } from './async-io.js';

// Fallback preset when the host does not mount the lighter `minimal` preset.
export const DREAM_CHILD_PRESET = 'standard';
export const DREAM_PREFERRED_PRESET = 'minimal';
const RETRY_WAIT_MS = 30_000;

/**
 * Prefer the host's `minimal` preset for Dream children when mounted: it omits
 * the up-to-64KB coding AGENTS.md instructions, skills catalog, and unrelated
 * runtime context while `SubagentTracker.confine` still locks tools to `dream_*`.
 */
export async function resolveDreamPreset(ctx) {
  try {
    const presets = ctx?.get?.('agentPresets');
    if (typeof presets?.list !== 'function') return DREAM_CHILD_PRESET;
    const listed = await presets.list();
    const ids = Array.isArray(listed) ? listed.map((item) => (typeof item === 'string' ? item : item?.id)) : [];
    return ids.includes(DREAM_PREFERRED_PRESET) ? DREAM_PREFERRED_PRESET : DREAM_CHILD_PRESET;
  } catch {
    return DREAM_CHILD_PRESET;
  }
}

/**
 * Resolve a host subagent provider for Dream without hard-coding the backend.
 * The default `spawn` provider is used only when it actually supports the
 * lifetime and tool isolation Dream needs. A configured provider
 * must be present; older hosts without provider discovery keep the legacy
 * fallback.
 */
export function resolveDreamProvider(ctx, configured = '', { needsAgentOptions = false } = {}) {
  const subagents = ctx?.get?.('subagents');
  if (typeof subagents?.startActivation !== 'function') return { error: 'subagent-unavailable' };
  if (typeof subagents.getProvider !== 'function') {
    return { provider: configured || 'spawn' };
  }
  const names = configured ? [configured] : ['spawn'];
  const reasons = [];
  for (const name of names) {
    const provider = subagents.getProvider(name);
    if (!provider) {
      reasons.push(`${name}: not registered`);
      continue;
    }
    const missing = [];
    if (provider.continuable !== true) missing.push('continuable');
    if (provider.inheritsParentContext !== false) missing.push('fresh context');
    // Newer DSH removed the whole structured-output protocol. An explicit
    // refusal from a host that still declares the capability is different.
    const finishWithSubmit = !('outputSchema' in (provider.capabilities ?? {}));
    if (!finishWithSubmit && provider.capabilities.outputSchema !== true) missing.push('outputSchema');
    if (!provider.capabilities?.agentPreset) missing.push('agentPreset');
    if (needsAgentOptions && !provider.capabilities?.agentOptions) missing.push('agentOptions');
    if (missing.length > 0) {
      reasons.push(`${name}: missing ${missing.join(', ')}`);
      continue;
    }
    return { provider: name, finishWithSubmit };
  }
  return {
    error: configured ? 'dream-provider-unavailable' : 'subagent-provider-unavailable',
    detail: reasons.join('; '),
  };
}

const RESULT_GRACE_MS = 15_000;
const DISPOSE_WAIT_MS = 5_000;

const later = (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms).unref?.());
const citation = {
  type: 'object',
  properties: {
    session_id: { type: 'string', description: 'The session of a cited event. Use with seq.' },
    seq: { type: 'integer', description: 'The seq shown in dream_read_session for the cited event.' },
    memory_file: { type: 'string', description: 'A note filename (never a wiki page), to cite a note instead of a session event.' },
    quote: { type: 'string', description: 'Text copied verbatim from that event or note. The host checks that it is there and records who said it.' },
  },
  required: ['quote'],
  additionalProperties: false,
};

const submitSchema = {
  type: 'object',
  properties: {
    done: { type: 'boolean', description: 'Request completion after changes. Follow the reply and resubmit done if asked.' },
    changes: {
      type: 'array',
      description: 'One or more related changes per call. Quote the exact original session event or live note.',
      items: {
        type: 'object',
        properties: {
          file: { type: 'string' },
          op: { type: 'string', enum: ['write', 'add', 'edit', 'delete'], description: 'write creates a file or replaces a whole page. add inserts a fact into an EXISTING note. edit replaces one passage in an EXISTING note and saves the old passage in history. delete removes a note.' },
          name: { type: 'string' },
          type: { type: 'string', enum: ['project', 'feedback', 'reference', 'user', 'wiki'], description: 'wiki only for files named wiki_<slug>.md.' },
          description: { type: 'string', description: 'One-line index entry. For a Wiki guide, name the task or symptom that should make the reader open it.' },
          category: { type: 'string', maxLength: 40, description: 'Wiki pages only: the topic group the page is listed under in wiki_index.md. Keep one name per topic.' },
          hub: { type: 'boolean', description: 'Wiki pages only: true for an entry page that is always listed in MEMORY.md and counts as linked.' },
          body: { type: 'string', description: 'Required for add (new fact only), edit (replacement passage), and write (complete page).' },
          old_text: { type: 'string', description: 'For edit, the exact unique passage to replace.' },
          version: { type: 'string', description: 'The short version dream_read_note returned (16+ hex chars), required for add, edit and replacing an existing note.' },
          citations: { type: 'array', items: citation },
          sources: { type: 'array', items: { type: 'string' }, description: 'Repo-relative paths or path#symbol (max 10) the note depends on: anchors that say where to look, not a copy of the file. Replaces the sources of the note; leave it out to keep them.' },
          use: {
            type: 'object',
            description: 'Notes only. Replaces all use fields shown by dream_read_note. Omit to preserve them. Ground limits and reusable actions in the cited sources.',
            properties: {
              kind: { type: 'string', enum: USE_KINDS },
              env: { type: 'array', items: { type: 'string', enum: USE_ENVIRONMENTS }, description: 'Explicit applicability limits. Omit when only the environment of past runs is known.' },
              not_env: { type: 'array', items: { type: 'string', enum: USE_ENVIRONMENTS }, description: 'Environments it must not be used in.' },
              run: { type: 'array', items: { type: 'string' }, description: 'Required every time, even with all inputs known. Exact commands or "<tool> <action>". Omit uncertain steps.' },
              lookup: { type: 'array', maxItems: 3, items: { type: 'string' }, description: 'Optional. Name the missing decision-changing fact, its trigger and a source that supplies it. Skip resolved exceptions.' },
              verify: { type: 'array', items: { type: 'string' }, description: 'Outcome checks after the action, in the same form.' },
              edit: { type: 'array', items: { type: 'string' }, description: 'Repo-relative files the remedy changes.' },
              avoid: { type: 'array', items: { type: 'string' }, description: 'Commands the user ruled out, as they wrote them. Leave out unless the user said so.' },
            },
            additionalProperties: false,
          },
          merges: { type: 'array', items: { type: 'string' }, description: 'Notes whose facts this change takes over.' },
          moved_to: { type: 'string', description: 'For delete, the note or wiki page the facts moved into.' },
          status: { type: 'string', enum: ['current', 'superseded', 'retired', 'historical'], description: 'Leave out to keep the page status. Anything but current hides the page and needs retire: true.' },
          valid_from: { type: 'string', description: 'Date the value took effect, from the evidence.' },
          superseded_by: { type: 'string', description: 'The note that replaces this one.' },
          retire: { type: 'boolean', description: 'Set true only to hide this whole page from the index and recall with a status other than current. To retire a page, prefer delete.' },
          rationale: { type: 'string', maxLength: 240, description: 'One short line for the reviewer. Say when the change applies and what the agent will do differently or verify next time.' },
        },
        required: ['file', 'op', 'citations'],
        additionalProperties: false,
      },
    },
  },
  required: ['changes', 'done'],
  additionalProperties: false,
};

const finishSchema = {
  type: 'object',
  properties: { finished: { type: 'boolean' } },
  required: ['finished'],
  additionalProperties: false,
};

const textOutput = {
  schema: { type: 'string' },
  render: (_args, text) => [{ type: 'text', text }],
};

// Some host/model combinations deliver an integer field as a decimal string.
// Normalize the read and its delivery receipt identically.
function sessionArgs(args) {
  const integer = (value) => typeof value === 'string' && /^(?:0|[1-9]\d*)$/u.test(value) ? Number(value) : value;
  const mode = args.mode === 'dialogue' ? 'dialogue' : args.mode === 'digest' ? 'digest' : 'work';
  return { ...args, from_seq: integer(args.from_seq), limit: integer(args.limit), mode };
}

export function dreamWorkerTools({ readSession, readNote, noteDelivered, listNotes, submit, scope, allowDelete = true, finishWithSubmit = false }) {
  // Match the advertised operations to this run without mutating other workers.
  const parameters = structuredClone(submitSchema);
  const changes = parameters.properties.changes;
  if (finishWithSubmit) changes.description += ' For a final submission without edits use changes: [] and done: true.';
  const fields = changes.items.properties;
  if (scope === 'notes') {
    fields.type = { type: 'string', enum: fields.type.enum.filter(type => type !== 'wiki') };
    delete fields.category;
    delete fields.hub;
  } else if (scope === 'wiki') {
    fields.type.enum = ['wiki'];
    delete fields.use;
  }
  if (!allowDelete) {
    fields.op = { type: 'string', enum: ['write', 'add', 'edit'] };
    delete fields.moved_to;
    fields.retire.description = 'Set true only to hide the entire page with a non-current status.';
  }
  return [
    {
      name: 'dream_read_session',
      description: 'Read user statements and actual tool results by sequence. Pass next_from_seq as from_seq to continue.',
      parameters: {
        type: 'object',
        properties: {
          session_id: { type: 'string' },
          from_seq: { type: 'integer', minimum: 0 },
          limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Most messages in one reply. Default 40.' },
        },
        required: ['session_id'],
        additionalProperties: false,
      },
      execute: async (args) => readSession(sessionArgs(args)),

    },
    {
      name: 'dream_list_notes',
      description: 'Find project notes by topic. Read a known filename directly. If empty_catalog is true, stop looking. Otherwise use include_body to widen, omit query to browse, or follow next_offset with the same query.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', maxLength: 240 }, offset: { type: 'integer', minimum: 0 }, include_body: { type: 'boolean' } },
        additionalProperties: false,
      },
      execute: listNotes,
    },
    {
      name: 'dream_read_note',
      description: 'Read a project note. Follow next with the same page version to read the whole note.',
      parameters: {
        type: 'object',
        properties: { file: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, version: { type: 'string' } },
        required: ['file'],
        additionalProperties: false,
      },
      execute: readNote,
      finalizeContent({ arguments: args }, result) {
        const [block] = result.content;
        noteDelivered(args, !result.isError && result.content.length === 1 && block.type === 'text' ? block.text : null);
      },
    },
    {
      name: 'dream_submit',
      description: 'Submit related cited edits together. Each call succeeds or rolls back as a unit. ' +
        (finishWithSubmit ? 'Set done: true on the final submission, then reply briefly.' : 'Finish with structured_output.'),
      parameters, execute: submit,
    },
  ].map((tool) => ({ ...tool, output: textOutput }));
}

// DSH restrict() masks inherited tools only. A scoped root also filters tools
// other plugins attach to this very agent, including after agent/created.
// Keep the live source: structured_output is installed by the host later.
export function limitAgentTools(tools, names, disposers) {
  const allowed = new Set(names);
  if (typeof tools.guard === 'function') {
    disposers.push(tools.guard(({ name }) => allowed.has(name) ? undefined : 'Tool outside the agent allowlist'));
  }
  if (typeof tools.setRoot !== 'function') return;
  let source;
  disposers.push(tools.setRoot({
    register() { throw Error('Register through the scoped tools service'); },
    include(registry) {
      source = registry;
      return () => { source = undefined; };
    },
    get: (name, scope) => allowed.has(name) ? source?.get(name, scope) : undefined,
    getAll: scope => (source?.getAll(scope) ?? []).filter(tool => allowed.has(tool.name)),
  }));
}

// A new step and a host-approved retry each admit one model request. Scope
// both hooks to this child and leave the normal retry policy in control.
function limitRequests(agent, worker) {
  const admit = () => {
    if (worker.budget.used >= worker.budget.requests) {
      worker.error = Error('schedule-request-limit');
      throw worker.error;
    }
    worker.budget.used++;
  };
  worker.disposers.push(agent.ctx.on('agent/pre-step', async ({ agent: caller }, next) => {
    const decision = await next();
    if (caller === agent && decision.kind === 'enter') admit();
    return decision;
  }));
  // DSH replaced request-error with request-finish. A retry may now discard
  // even a successful attempt. Only the host's final action admits a resend.
  const countRetry = async ({ agent: caller }, next) => {
    const action = await next();
    if (caller === agent && action?.kind === 'retry') admit();
    return action;
  };
  for (const event of ['agent/request-error', 'agent/request-finish']) {
    worker.disposers.push(agent.ctx.on(event, countRetry, { prepend: true }));
  }
}

// Live subagent runs, from the host lifecycle events.
export class SubagentTracker {
  constructor() {
    // runId -> child session id, for runs Dream did not start.
    this.active = new Map();
    this.own = new Set();
    this.workers = new Map();
    this.waiters = new Set();
    this.turnWaiters = new Map();
    // Child session id -> the error its last turn ended with ({code, message}).
    this.failures = new Map();
  }

  // Resolve when this child's turn ends (normally, or paused or interrupted from the host).
  turnEnded(id) {
    return new Promise((resolve) => {
      this.turnWaiters.set(id, [...(this.turnWaiters.get(id) ?? []), resolve]);
    });
  }

  endedTurn(session, event) {
    if (event?.type !== 'turn/end' || !this.own.has(session?.id)) return;
    const failure = event.data?.reason?.kind === 'error' ? event.data.reason.error : undefined;
    if (failure) this.failures.set(session.id, { code: String(failure.code ?? ''), message: String(failure.message ?? '') });
    for (const resolve of this.turnWaiters.get(session.id) ?? []) resolve();
    this.turnWaiters.delete(session.id);
  }

  attach(ctx) {
    if (typeof ctx?.on !== 'function') return () => {};
    const offs = [
      ctx.on('subagent/start', (info) => this.started(info)),
      ctx.on('subagent/end', (info) => this.ended(info)),
      ctx.on('agent/created', (payload) => this.confine(payload?.agent)),
      ctx.on('session/event', (session, event) => this.endedTurn(session, event)),
    ];
    return () => {
      for (const off of offs) if (typeof off === 'function') off();
      for (const worker of this.workers.values()) this.release(worker);
      this.wake();
    };
  }

  started(info) {
    const key = String(info?.runId ?? '');
    if (key === '' || this.own.has(info?.id)) return;
    this.active.set(key, info?.id);
  }

  ended(info) {
    this.active.delete(String(info?.runId ?? ''));
    this.wake();
  }

  confine(agent) {
    const worker = this.workers.get(agent?.id);
    if (!worker || worker.mounted || worker.error) return;
    try {
      const tools = agent.ctx?.tools;
      if (typeof tools?.restrict !== 'function' || typeof tools.register !== 'function') {
        throw new Error('Dream requires scoped host tools');
      }
      agent.session.append('sandbox/mode', { mode: 'workspace-write' });
      worker.disposers.push(tools.restrict({ allow: [] }));
      const allowed = worker.tools.map(tool => tool.name);
      if (!worker.finishWithSubmit) allowed.push('structured_output');
      limitAgentTools(tools, allowed, worker.disposers);
      if (worker.budget) limitRequests(agent, worker);
      for (const definition of worker.tools) worker.disposers.push(tools.register(definition));
      worker.mounted = true;
    } catch (error) {
      worker.error = error;
      this.release(worker);
      throw error;
    }
  }

  release(worker) {
    for (const dispose of worker.disposers.splice(0).reverse()) {
      try { dispose?.(); } catch { /* the host also disposes the child scope */ }
    }
  }

  isOwn(id) {
    return typeof id === 'string' && this.own.has(id);
  }

  busy() {
    return this.active.size > 0;
  }

  wake() {
    for (const resolve of [...this.waiters]) resolve();
  }

  // Resolve on the next subagent end, after `ms`, or when `signal` aborts.
  next(signal, ms = RETRY_WAIT_MS) {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        this.waiters.delete(done);
      };
      const done = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => {
        cleanup();
        reject(signal.reason ?? new DOMException('aborted', 'AbortError'));
      };
      const timer = setTimeout(done, ms);
      this.waiters.add(done);
      if (signal?.aborted) onAbort();
      else signal?.addEventListener?.('abort', onAbort, { once: true });
    });
  }

  async idle(signal) {
    while (this.busy()) await this.next(signal);
  }
}

// The raw error a failed child ended with: the host's turn/end error, or the result's own diagnostic when no turn error was seen.
function failureOf(result, seen) {
  if (seen) return seen;
  if (result?.stopReason !== 'error') return undefined;
  const message = String(result.diagnostic ?? '');
  return { code: /\bMALFORMED_RESPONSE\b/u.exec(message)?.[0] ?? '', message };
}

// Start one child and wait for its result.
export async function runDreamChild({ subagents, tracker, parent, provider = 'spawn', finishWithSubmit = false, cwd, prompt, tools, onChildId, agentOptions, agentPreset = DREAM_CHILD_PRESET, signal, budget, graceMs = RESULT_GRACE_MS }) {
  const childId = randomUUID();
  const worker = tools && { tools, budget, finishWithSubmit, disposers: [] };
  tracker.own.add(childId);
  if (worker) tracker.workers.set(childId, worker);
  try {
    onChildId?.(childId);
    const turnEnded = tracker.turnEnded(childId);
    let activation;
    for (;;) {
      signal.throwIfAborted();
      try {
        activation = await subagents.startActivation({
          provider,
          label: 'Dream',
          name: 'dream-' + childId.slice(0, 8),
          delivery: 'caller',
          signal,
          childId,
          parent,
          agentPreset,
          cwd,
          prompt: [{ type: 'text', text: prompt }],
          ...(finishWithSubmit ? {} : { outputSchema: finishSchema }),
          ...(agentOptions ? { agentOptions } : {}),
        });
        break;
      } catch (error) {
        if (error?.code !== 'ACTIVATION_LIMIT_REACHED') throw error;
        await tracker.next(signal);
      }
    }
    let disposing;
    const stop = () => {
      disposing ??= activation.dispose();
      void disposing.catch(() => {});
    };
    signal.addEventListener('abort', stop, { once: true });
    try {
      if (signal.aborted) stop();
      if (worker && !worker.mounted) throw worker.error ?? new Error('Dream worker tools were not mounted');
      // A cancelled run stops waiting even if the host never settles the result,
      // and a child paused or interrupted from the host ends its turn without one.
      const stalled = turnEnded.then(() => later(graceMs,
        { stopReason: 'aborted', output: [], diagnostic: 'the child ended its turn without a result' }));
      const result = await untilAborted(Promise.race([activation.result, stalled]), signal);
      if (worker?.error) throw worker.error;
      return { childId, result, failure: failureOf(result, tracker.failures.get(childId)) };
    } finally {
      signal.removeEventListener('abort', stop);
      await Promise.race([(disposing ?? activation.dispose()).catch(() => {}), later(DISPOSE_WAIT_MS)]);
    }
  } finally {
    if (worker) tracker.release(worker);
    tracker.workers.delete(childId);
    tracker.own.delete(childId);
    tracker.turnWaiters.delete(childId);
    tracker.failures.delete(childId);
  }
}
