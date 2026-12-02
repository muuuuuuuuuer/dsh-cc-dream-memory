/**
 * Auto-extraction (v24, official shape).
 *
 * A bounded in-process agent looks at the fresh transcript and memory index,
 * including facts that a main-agent write from the same turn did not cover, then
 * uses the same `memory_read` / `memory_search` / `memory_save` tools the main
 * model has. Writes go through the normal save gates (policy, secrets, index
 * budget); there is no second "proposal" pipeline.
 *
 * The loop is capped (turns, items, wall clock) and runs without creating a
 * live Agent/session, so `turn/end` cannot recurse into the scheduler.
 */
import { runToolLoop } from './tool-loop.js';
import { MEMORY_SELECTION } from './rules.js';
import { checkCitations, eventRole, eventText, isInjectedEvent } from './citation.js';
import { normalizeForMatch } from './dream-evidence.js';
import { committedCorrectionEvidence, correctionCovered } from './correction-coverage.js';
import { resolveModel, describeLlmError } from './llm-call.js';
import { buildSessionTranscript, chunkTranscript } from './dream-session-text.js';
import { detectExplicitCorrections, isDirectMemoryEvent } from './dream-topics.js';

export { isDirectMemoryEvent };

const CONTENT_MAX = 4_000;
/** Failed tool calls may use at most this much of one extraction window. */
const TOOL_CHARS = 4_000;
const DESCRIPTION_MAX = 240;
const NAME_MAX = 120;
const TOOL_NAMES = ['memory_read', 'memory_search', 'memory_save', 'memory_update'];
/** Tools that reach outside the project: MCP servers and the web tools. */
const EXTERNAL_TOOL_RE = /^(mcp__|web_search$|web_fetch$)/;

function warn(scope, error) {
  // eslint-disable-next-line no-console
  console.warn(`[cc-memory] ${scope}:`, error?.message ?? error);
}

function oneLine(value, max = DESCRIPTION_MAX) {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, Math.max(0, max - 1))}…` : flat;
}

const SOCIAL_MESSAGE = /^(?:hi|hello|hey|good (?:morning|evening)|thanks|thank you|you're welcome|你好|您好|早上好|晚上好|谢谢|多谢|不客气)[\s.!！。]*$/iu;

const EXTRACT_SYSTEM_PROMPT = [
  'You maintain durable memory for an assistant working in this workspace after one conversation turn.',
  '',
  'You have memory_read, memory_search, memory_save and memory_update. Use them like the main assistant does:',
  '- Read or search an existing note before writing; update or merge it instead of creating a near-duplicate.',
  '- Corrections first: read the matching note (call memory_read directly if the index names it), then call memory_update. Copy only the smallest unique text containing the wrong value into old_text, preferably one sentence or list item. Give only its current replacement as content. Omit correction dates and old values from the replacement and index description: the host records the old text in the note. Leave adjacent environments and instructions intact.',
  '- When one message corrects several passages of the same note, send them in one memory_update call using edits: [{old_text, content}, ...]. Copy each old_text from memory_read. Cite each changed value. Omit expectedHash: the extractor uses the exact version from memory_read.',
  '- Correct existing current notes before saving unrelated facts. If an old value is archived, leave that note alone and save the new decision in a current note. When the user explicitly asks to remember old or retired facts, save them separately as STATUS: historical even when they no longer apply. Keep them out of current notes. If the current description exposes an old value, update it too.',
  MEMORY_SELECTION,
  'If the transcript has no candidate, finish without reading the index entries or calling tools.',
  '- Types: user (role, expertise or durable background), feedback (how the user wants you to work, a correction or confirmed approach), project (goals, decisions, deadlines or run facts absent from the repo), reference (where external information lives). Keep a simple preference to one sentence. Add **Why:** or **How to apply:** only for a stated reason or a non-obvious application the user confirmed.',
  '- Leave unverified troubleshooting lessons and assistant "fixed"/"done" claims to Dream: record only explicit user statements, confirmed approaches, decisions, constraints, and references.',
  '- Every write must cite the user’s own words from this excerpt: citations:[{quote:"<exact words>"}]. Cite the specific statement that supports it. A correction needs old_text and must preserve any environment still in scope.',
  '- Never save secrets, credentials, one-off task chatter, or generic debugging recipes.',
  '- Write dates as absolute dates. Do not invent facts: use only the transcript and the notes you read.',
  '- At most ' + '{{MAX_ITEMS}}' + ' memory_save/memory_update calls. If nothing is durable, save nothing and reply DONE.',
  '',
  'Reply with a one-line summary when finished; do not print JSON.',
].join('\n');

function toolsFrom(runtime) {
  const map = runtime?.memoryTools;
  if (!map || typeof map.get !== 'function') return [];
  const tools = [];
  for (const name of TOOL_NAMES) {
    const definition = map.get(name);
    if (!definition || typeof definition !== 'object') continue;
    if (typeof definition.name !== 'string' || typeof definition.parameters !== 'object') continue;
    const parameters = name === 'memory_update' ? { ...definition.parameters, properties: {
      ...definition.parameters.properties,
      edits: { type: 'array', description: 'Independent edits to the same memory. Use instead of top-level old_text and content.',
        items: { type: 'object', required: ['old_text', 'content'], properties: {
          old_text: { type: 'string', description: 'Exact unique passage copied from memory_read.' },
          content: { type: 'string', description: 'Replacement for this passage only.' },
        } } },
    } } : definition.parameters;
    tools.push({
      name: definition.name,
      description: String(definition.description ?? ''),
      parameters,
    });
  }
  return tools;
}

function execFor(agent, sessionId, internal = false) {
  const execAgent = agent && typeof agent.id === 'string' ? agent : { id: sessionId };
  return { agent: execAgent, sessionId, ...(internal ? { internal: true } : {}) };
}

/**
 * Execute one tool call. The extractor is the same model with the same tools
 * and the same citation check as the main session; the one limit it keeps is
 * that it never deletes.
 */
async function executeTool(runtime, sessionId, agent, call, memoryReadHashes, extractionEvidence) {
  if (!TOOL_NAMES.includes(call.name)) {
    return { ok: false, error: 'unknown-tool', message: call.name };
  }
  const definition = runtime?.memoryTools?.get?.(call.name);
  if (!definition || typeof definition.execute !== 'function') {
    return { ok: false, error: 'no-tool', message: `${call.name} is not registered` };
  }
  const args = { ...(call.arguments && typeof call.arguments === 'object' ? call.arguments : {}) };
  let exec;
  if (call.name === 'memory_save') {
    exec = execFor(agent, sessionId, true);
    args.name = oneLine(args.name, NAME_MAX);
    args.description = oneLine(args.description || args.content, DESCRIPTION_MAX);
    args.content = String(args.content ?? '');
    // Refuse instead of cutting: a cut note saves fine and the tail is lost
    // without anyone knowing. The model gets the reason and can retry.
    if (args.content.length > CONTENT_MAX) {
      return {
        ok: false,
        error: 'TOO_LONG',
        message: `content is ${args.content.length} characters; the limit is ${CONTENT_MAX}. Nothing was saved. Shorten it, or split it into separate notes, and save again.`,
      };
    }
  } else if (call.name === 'memory_update') {
    exec = execFor(agent, sessionId, true);
    // Auto-extraction may update a note; it must never delete one.
    delete args.delete;
    delete args.expectedHash;
  } else {
    exec = execFor(agent, sessionId);
  }
  try {
    return await definition.execute(args, { ...exec, internal: true, memoryReadHashes, extractionEvidence });
  } catch (error) {
    return { ok: false, error: 'TOOL_FAILED', message: String(error?.message ?? error) };
  }
}

/**
 * One turn-end extraction attempt. Returns a structured result so the caller
 * can record it; never throws.
 */
export async function runAutoExtract({ ctx, runtime, pctx, sessionId, agent, trigger = 'auto', throughSeq = Infinity }) {
  const config = runtime.config;
  if (config.enabled === false || !config.autoExtract || !config.autoMemoryEnabled) return { ok: false, reason: 'disabled' };
  if (pctx?.state?.flagsOf?.(sessionId)?.learn === false) return { ok: false, reason: 'learn-off' };
  const hostCtx = runtime.ctx ?? ctx;
  const sessionQuery = hostCtx && typeof hostCtx.get === 'function' ? hostCtx.get('sessionQuery') : undefined;
  if (!sessionQuery || typeof sessionQuery.readSession !== 'function') return { ok: false, reason: 'no-session-query' };
  let log;
  try {
    log = await sessionQuery.readSession(sessionId);
  } catch (error) {
    warn('auto-extract readSession', error);
    return { ok: false, reason: 'read-failed' };
  }
  const checkpoint = pctx?.state?.snapshot?.();
  const since = Math.max(runtime.extractCursors?.get(sessionId) ?? -1, checkpoint?.extractSeqs?.[sessionId] ?? -1);
  const fresh = Array.isArray(log?.events)
    ? log.events.filter(({ seq }) => Number.isSafeInteger(seq) && seq > since && seq <= throughSeq)
    : [];
  if (fresh.length === 0) return { ok: false, reason: 'no-new-events' };
  // Oldest unread part first: a backlog longer than the budget is read over
  // the next turns instead of losing its head to the cursor.
  const transcript = buildSessionTranscript(fresh);
  const [chunk] = chunkTranscript(transcript, {
    chunkChars: config.autoExtractMaxChars,
    toolCharsPerChunk: TOOL_CHARS,
    resume: checkpoint?.extractOffsets?.[sessionId],
  });
  const tail = chunk?.text ?? '';
  if (!tail.trim()) return { ok: false, reason: 'empty-transcript' };
  const maxSeq = Math.max(since, chunk.lastSeq);
  // `autoExtractSkipExternal`: a window that called outside tools is not mined.
  // The cursor still moves, so the same window is not offered again.
  if (config.autoExtractSkipExternal === true && fresh.some((event) => (Number(event?.seq) || 0) <= maxSeq
    && event?.type === 'tool/call' && EXTERNAL_TOOL_RE.test(String(event.data?.name ?? '')))) {
    await pctx?.state?.noteExtractSeq?.(sessionId, maxSeq, chunk.nextOffset);
    runtime.extractCursors?.set(sessionId, maxSeq);
    return { ok: false, reason: 'external-tools', maxSeq };
  }

  const userBlocks = new Map((chunk.evidenceBlocks ?? []).filter(({ tag }) => tag === 'user')
    .map(({ seq, text }) => [seq, normalizeForMatch(text.replace(/^\[user\]\s*/u, ''))]));
  if (userBlocks.size === 0 || (fresh.every((event) => !event.type.startsWith('tool/'))
    && transcript.userMessages.every((message) => SOCIAL_MESSAGE.test(message.trim())))) {
    await pctx?.state?.noteExtractSeq?.(sessionId, maxSeq, chunk.nextOffset);
    runtime.extractCursors?.set(sessionId, maxSeq);
    return { ok: false, reason: 'no-user-material', maxSeq };
  }
  const evidenceEvents = new Map(fresh.filter(({ seq }) => userBlocks.has(seq)).map((event) => [event.seq, event]));
  const corrections = detectExplicitCorrections([...evidenceEvents.values()]);
  const savedQuotesByEvent = new Map();
  const previousWrites = pctx.state?.snapshot?.().extractWrittenSessions?.[sessionId];
  let userContext;
  for (const { seq } of corrections) {
    const request = eventText(evidenceEvents.get(seq));
    const projectFiles = runtime.memoryWritesFor?.(sessionId, 'project', [seq]) ?? [];
    const userFiles = runtime.memoryWritesFor?.(sessionId, 'user', [seq]) ?? [];
    if (previousWrites?.lastSeq >= seq) projectFiles.push(...previousWrites.files);
    if (userFiles.length) userContext ??= await runtime.userContext?.(pctx);
    const evidence = await Promise.all([
      committedCorrectionEvidence(pctx.store, projectFiles, request),
      committedCorrectionEvidence(userContext?.store, userFiles, request),
    ]);
    if (evidence.some((items) => items.length)) savedQuotesByEvent.set(seq, evidence.flat());
  }
  const coveredCorrections = () => corrections.filter(({ seq }) =>
    correctionCovered(eventText(evidenceEvents.get(seq)), savedQuotesByEvent.get(seq) ?? []));
  const queueCorrections = async () => {
    if (pctx?.state?.flagsOf?.(sessionId)?.learn === false) return false;
    const settled = coveredCorrections();
    const covered = new Set(settled.map(({ seq }) => seq));
    const stillOpen = corrections.filter(({ seq }) => !covered.has(seq));
    await pctx?.state?.settleExtractCorrections?.(settled.map((item) => ({ sessionId, ...item })));
    for (const item of stillOpen.slice(0, 5)) {
      await pctx?.state?.noteExplicitCorrection?.({ sessionId, ...item });
    }
    return covered.size > 0 && covered.size === userBlocks.size;
  };
  if (savedQuotesByEvent.size === userBlocks.size && await queueCorrections()) {
    await pctx.state?.noteExtractSeq?.(sessionId, maxSeq, chunk.nextOffset);
    runtime.extractCursors?.set(sessionId, maxSeq);
    return { ok: true, reason: 'already-committed', written: 0, maxSeq };
  }

  const model = resolveModel(hostCtx, {
    provider: config.autoExtractProvider,
    model: config.autoExtractModel,
  });
  if (!model) return { ok: false, reason: 'no-model' };
  const tools = toolsFrom(runtime);
  if (tools.length === 0) return { ok: false, reason: 'no-tools' };

  let indexText = '';
  let userIndexText = '';
  try {
    indexText = (await pctx.store.injectedIndex('project')).text || '';
    userIndexText = (await (await runtime.userContext?.(pctx))?.store.injectedIndex('project'))?.text || '';
  } catch {
    /* an unreadable index only means less context for the extractor */
  }

  const maxItems = Math.max(1, Number(config.autoExtractMaxItems) || 5);
  const rules = runtime.rulesFor?.(pctx)?.text || '';
  const evidenceSeqs = [...evidenceEvents.keys()];
  const savedRefs = ['project', 'user'].flatMap((scope) =>
    (runtime.memoryWritesFor?.(sessionId, scope, evidenceSeqs) ?? []).map((file) => scope + '/' + file));
  const prompt = [
    'Extract durable memories from the turn transcript below.',
    rules.trim() === '' ? '' : `Project memory rules (follow these over your defaults):\n${rules}`,
    '',
    indexText.trim() === ''
      ? 'The existing index is empty.'
      : `Existing memory index (read a note before editing it):\n<existing-index>\n${indexText.slice(0, 4_000)}\n</existing-index>`,
    userIndexText.trim() === ''
      ? ''
      : `User notes shared by every project (type user is saved there):
<user-index>
${userIndexText.slice(0, 2_000)}
</user-index>`,
    '',
    savedRefs.length ? `Some facts in this window were already saved to: ${JSON.stringify([...new Set(savedRefs)])}. Check these notes before repeating their facts and consider any other durable facts in the window.` : '',
    '<transcript>',
    tail,
    '</transcript>',
    '',
    `Save at most ${maxItems} notes. If nothing is durable, reply DONE.`,
  ].join('\n');

  const controller = new AbortController();
  const timeoutMs = Math.max(1_000, Number(config.autoExtractTimeoutMs) || 30_000);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let saved = 0;
  const results = [];
  const memoryReadHashes = new Map();
  const pendingWrites = new Set();
  try {
    const loop = await runToolLoop({
      ctx: hostCtx,
      model,
      system: EXTRACT_SYSTEM_PROMPT.replace('{{MAX_ITEMS}}', String(maxItems)),
      prompt,
      tools,
      maxTurns: 5,
      maxTokens: 2_000,
      purpose: 'cc-memory-extract',
      signal: controller.signal,
      isComplete: () => saved >= maxItems && pendingWrites.size === 0,
      executeTool: async (call) => {
        const write = call.name === 'memory_save' || call.name === 'memory_update';
        if (pctx?.state?.flagsOf?.(sessionId)?.learn === false) {
          controller.abort('learn-off');
          return { ok: false, error: 'learn-off' };
        }
        const key = String(call.arguments?.file ?? call.arguments?.name ?? call.name);
        if (write && saved >= maxItems) {
          return { ok: false, error: 'limit-reached', message: `at most ${maxItems} writes per turn` };
        }
        let extractionEvidence;
        if (write) {
          const citations = Array.isArray(call.arguments?.citations) ? call.arguments.citations : [];
          const { evidence } = await checkCitations(citations.map((item) => ({ session_id: sessionId, seq: item?.seq, quote: item?.quote })),
            { session: () => evidenceEvents });
          extractionEvidence = evidence.filter(({ seq, role, quote }) => role === 'user' && userBlocks.get(seq)?.includes(normalizeForMatch(quote)));
          if (extractionEvidence.length === 0) {
            pendingWrites.add(key);
            return { ok: false, error: 'EVIDENCE_REQUIRED', message: 'Cite the user’s own words supporting this change from the current excerpt.' };
          }
        }
        const result = await executeTool(runtime, sessionId, agent, call, memoryReadHashes, extractionEvidence);
        if (write) {
          const target = result?.existingFile ?? key;
          if (result?.ok === true || result?.written === true) {
            pendingWrites.delete(key);
            pendingWrites.delete(result.file);
            if (result.written === false) return result;
            if (result.heldEdits?.length) pendingWrites.add(result.file ?? key);
            saved += 1;
            const content = result.appliedEdits?.map((edit) => edit.content).join('\n') ?? call.arguments?.content ?? '';
            for (const { seq, quote } of extractionEvidence) {
              if (!savedQuotesByEvent.has(seq)) savedQuotesByEvent.set(seq, []);
              savedQuotesByEvent.get(seq).push({ quote, content });
            }
            results.push({ name: call.arguments?.name ?? call.arguments?.file ?? '', ...result });
          } else if (result?.error !== 'SECRET_DETECTED') {
            pendingWrites.add(target);
          }
        }
        return result;
      },
    });
    if (pctx?.state?.flagsOf?.(sessionId)?.learn === false) return { ok: false, reason: 'learn-off', written: saved };
    const covered = await queueCorrections();
    const failure = covered ? '' : loop.stopped !== 'stop' ? loop.stopped : pendingWrites.size > 0 ? 'write-incomplete' : '';
    const capped = saved >= maxItems && !covered;
    const lastUserSeq = fresh.findLast((event) => event.type === 'user/message' && Number(event.seq) <= maxSeq)?.seq;
    const incompleteAt = capped || failure ? Number(lastUserSeq ?? maxSeq) : undefined;
    const writtenFiles = results.map((item) => item?.file).filter((file) => typeof file === 'string' && file !== '');
    await pctx?.state?.noteExtractSeq?.(sessionId, maxSeq, chunk.nextOffset, {
      advance: !failure,
      incompleteAt,
      writtenCount: saved,
      writtenFiles,
    });
    if (failure) return { ok: false, reason: failure, incomplete: true, written: saved, results, model, usage: loop.usage };
    runtime.extractCursors?.set(sessionId, maxSeq);
    if (saved === 0) return { ok: false, reason: 'no-writes', model, usage: loop.usage, maxSeq };
    return {
      ok: true,
      mode: 'direct',
      written: saved,
      ...(capped ? { incomplete: true } : {}),
      results,
      model,
      usage: loop.usage,
      turns: loop.turns,
      trigger,
      ...(covered && loop.stopped !== 'stop' ? { stopReason: loop.stopped } : {}),
    };
  } catch (error) {
    await queueCorrections().catch((error) => warn('queue unfinished correction', error));
    if (saved > 0 && pctx?.state?.flagsOf?.(sessionId)?.learn !== false) {
      await pctx?.state?.noteExtractSeq?.(sessionId, maxSeq, chunk.nextOffset, { advance: false, incompleteAt: maxSeq,
        writtenCount: saved, writtenFiles: results.map(({ file }) => file).filter(Boolean) }).catch((stateError) => warn('record partial extraction', stateError));
    }
    if (controller.signal.aborted) {
      return { ok: false, reason: controller.signal.reason === 'learn-off' ? 'learn-off' : 'timeout', written: saved, model };
    }
    warn('auto-extract model', error);
    return { ok: false, reason: describeLlmError(error), written: saved, model };
  } finally {
    clearTimeout(timer);
  }
}
