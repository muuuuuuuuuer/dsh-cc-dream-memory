// Drive the plugin's real bounded Dream subagent tools with a separate model conversation.
import { createStatusService } from '../../src/status.js';

function mount(host, spec) {
  const defs = [];
  host.emit('agent/created', { agent: { id: spec.childId, session: { append() {} },
    ctx: { tools: { restrict() {}, register(d) {
      defs.push({ ...d, run: async args => {
        const exec = { arguments: args, signal: spec.signal };
        const result = await d.execute(args, exec);
        const content = d.output.render(args, result);
        d.finalizeContent?.(exec, { content, isError: false });
        return content[0].text;
      } });
      return () => {};
    } } } } });
  defs.push({ name: 'structured_output', description: 'Finish after all submissions.', parameters: spec.outputSchema,
    run: async args => args.finished === true ? 'OK' : 'ERROR: not finished' });
  return defs;
}

export async function draft(env, focus, trace, drive) {
  const { host, runtime, pctx } = env;
  host.services.subagents.startActivation = async spec => {
    const defs = mount(host, spec);
    const result = drive(trace, spec.prompt[0].text, defs).then(() => ({
      stopReason: 'completed', structured: { finished: true },
    })).catch(e => {
      trace.error = e.message;
      return { stopReason: 'error', diagnostic: e.message };
    });
    return { childId: spec.childId, result, dispose: async () => {} };
  };
  const run = await runtime.dream({ pctx, focus });
  const batch = pctx.state.snapshot().dreamPending[0];
  const diffs = [];
  if (batch) for (const { file } of batch.files) {
    const diff = await createStatusService(runtime).dreamDiff(pctx, batch.runId, file);
    diffs.push({ file, after: diff.after, evidence: diff.evidence });
  }
  return { ready: !!run.ready, error: run.error ?? run.skipReason, diffs, beforeReview: await env.snapshot() };
}

// Only approved synthetic drafts are replayed. Check the actual bytes (apart from
// the new creation/edit timestamps) and verified sources before publishing.
export async function applyReviewed(env, focus, prior) {
  if (!prior.draft?.ready || !prior.draft.diffs.length) throw Error('No completed proposal');
  const result = await draft(env, focus, {}, async (_, question, defs) => {
    if (question !== prior.trace.question) throw Error('Dream prompt drift');
    // A second edit can cite an intermediate draft hash. Its modified time
    // changes on replay. Rebind that hash only after an otherwise identical
    // full read of a page already written by this same worker.
    const written = new Set();
    const versions = new Map();
    for (const { name, args, output } of prior.trace.steps.flatMap(s => s.calls)) {
      const d = defs.find(d => d.name === name);
      if (!d || !args) continue;
      const input = structuredClone(args);
      if (name === 'dream_submit') for (const edit of input.changes ?? []) {
        const seen = versions.get(edit.file);
        if (seen && edit.version === seen.original) edit.version = seen.current;
      }
      const actual = await d.run(input);
      if (name === 'dream_submit' && !actual.startsWith('ERROR')) {
        for (const edit of input.changes ?? []) {
          written.add(edit.file);
          versions.delete(edit.file);
        }
      }
      if (name === 'dream_read_note' && written.has(args.file) && !args.offset && !output.startsWith('ERROR')) {
        const unpack = text => {
          const [head, ...body] = text.split('\n');
          const { version, ...rest } = JSON.parse(head);
          return { version, rest, body };
        };
        const before = unpack(output);
        const after = unpack(actual);
        if (!before.rest.next && before.version && after.version &&
            JSON.stringify([before.rest, before.body]) === JSON.stringify([after.rest, after.body])) {
          versions.set(args.file, { original: before.version, current: after.version });
        }
      }
    }
  });
  const normalize = list => JSON.stringify(list.map(d => ({ ...d, after: d.after?.replace(/^(created|modified): .+$/gm, '$1') })));
  if (!result.ready || normalize(result.diffs) !== normalize(prior.draft.diffs)) throw Error('Draft replay mismatch');
  const [batch] = env.pctx.state.snapshot().dreamPending;
  const decision = await env.runtime.switchDream({ pctx: env.pctx, runId: batch.runId, confirm: batch.files.map(f => f.file) });
  if (!decision.ok || decision.discarded) throw Error('Could not apply reviewed draft');
}
