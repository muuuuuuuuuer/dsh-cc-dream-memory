import { memorySourcePolicy } from './memory-source-policy.js';
import { isCurrentPage, statusHidingMessage, statusHidingPage } from './memory-body.js';
import { policyCandidate } from './write-policy.js';
import { normalizeType } from './store-format.js';
import { captureSourceVersions, dropUnresolvedSources, normalizeSources } from './sources.js';
import { analyzeClaimSupport } from './claim-support.js';
import {
  OUTPUT_SCHEMA, autoMemoryOn, autoMemoryDisabled, argsOf, toolError, sessionIdOf, renderValue,
  projectFor, userLayer, sessionIsolated,
} from './tool-common.js';
import {
  durationError, DURATION, recordExplicitVerification, USE_SCHEMA, CITATIONS_SCHEMA, sourceOf, writeAdvisory, citedBy,
  quoteMismatch, recordedBody, extractionSaveProblem, learningOff, scopeNoticeFields,
  withSourceWarnings, sourcesSchema, subagentReadonly,
} from './tool-write.js';

export function createSaveTool(runtime, config) {
  return {
    name: 'memory_save',
    description:
      'Save lasting facts. Skip secrets, logs and repo facts.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'kebab-case, no extension.' },
        type: {
          type: 'string',
          enum: ['user', 'feedback', 'project', 'reference'],
        },
        description: { type: 'string', description: 'Index cue.' },
        content: { type: 'string', description: 'Markdown details.' },
        sources: sourcesSchema('Repo paths or path#symbol.'),
        duration: DURATION,
        use: USE_SCHEMA,
        historical: { type: 'boolean' },
        citations: CITATIONS_SCHEMA,
      },
      required: ['name', 'content'],
    },
    output: { schema: OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec) {
      const input = argsOf(args);
      if (!autoMemoryOn(config)) return autoMemoryDisabled(config);
      const blocked = subagentReadonly(runtime, exec);
      if (blocked) return blocked;
      if (typeof input.name !== 'string' || input.name.trim() === '') {
        return { ok: false, error: 'INVALID_NAME', message: 'name must be a non-empty string' };
      }
      if (typeof input.content !== 'string') {
        return { ok: false, error: 'INVALID_ARGUMENT', message: 'content must be a string' };
      }
      const resolved = await projectFor(runtime, exec);
      if (resolved.error) return resolved.error;
      const isolated = await sessionIsolated(runtime, resolved.projectContext, exec);
      if (isolated) return isolated;
      const learnOff = learningOff(runtime, resolved.projectContext, exec);
      if (learnOff) return learnOff;
      const invalid = durationError(input.duration);
      if (invalid) return invalid;
      let projectContext = resolved.projectContext;
      const sourceRoot = projectContext.paths?.workspaceRoot || projectContext.paths?.projectRoot || '';
      const projectRoot = projectContext.paths?.projectRoot ?? '';
      // The project this save runs in, recorded on a note that goes to the shared layer.
      const originRoot = projectContext.paths?.canonicalRoot ?? projectRoot;
      let scope = 'project';
      let label = 'project';
      let type;
      try {
        type = normalizeType(input.type);
      } catch (error) {
        return toolError(error);
      }
      const source = sourceOf(exec, 'memory_save');
      const candidate = policyCandidate({
        name: input.name,
        type,
        description: input.description,
        content: input.content,
      });
      try {
        const { sources, dropped: droppedSources } = await dropUnresolvedSources(sourceRoot, normalizeSources(input.sources));
        // Type user notes belong to the person, not the project: they go to the shared layer.
        // A note anchored to repo files (`sources`) is project-specific by definition, so it stays here.
        let keptInProject = false;
        if (type === 'user') {
          if ((normalizeSources(input.sources) ?? []).length > 0) {
            keptInProject = true;
          } else {
            const user = await userLayer(runtime, projectContext);
            if (user) {
              projectContext = user;
              label = 'user';
            }
          }
        }
        const cited = await citedBy(runtime, exec, input.citations);
        if (exec?.extractionEvidence) {
          const problem = extractionSaveProblem(input, cited);
          if (problem) return { ok: false, error: 'CORRECTION_EVIDENCE', message: problem };
        }
        const claimCheck = cited.userHeld
          ? analyzeClaimSupport({ before: '', after: input.content, quotes: cited.userQuotes })
          : { unsupportedClaims: [] };
        if (claimCheck.unsupportedClaims.length > 0) return quoteMismatch(cited, claimCheck.unsupportedClaims);
        // A near-duplicate is reported, not refused: the model decides whether to merge.
        const allowEntry = await memorySourcePolicy(runtime, resolved.projectContext);
        const advisory = await writeAdvisory(projectContext.store, scope, candidate, config, allowEntry);
        // Words the user wrote make this the current value only when the claim matches the quote.
        const historical = cited.singleUse || input.duration === 'historical' && cited.userHeld || Boolean(exec?.extractionEvidence) && input.historical === true
          && cited.userQuotes.some(({ quote }) => /\b(?:old|former|previous|historical|retired)\b|旧(?:版|的|约定|规程)|历史|已废弃/u.test(quote.toLowerCase()));
        const writeContent = input.content;
        const hiding = input.historical === true || input.duration === 'historical' ? statusHidingPage(undefined, 'historical') : '';
        if (hiding && !historical) return { ok: false, error: 'STATUS_HIDES_PAGE', message: statusHidingMessage(hiding, false) };
        // The user's own words make this the current value; an old value the user asked to keep is historical.
        const lifecycle = historical ? { status: 'historical' } : cited.userHeld ? {} : undefined;
        const sourceVersions = await captureSourceVersions(sourceRoot, sources);
        const save = () => projectContext.store.saveEntry({
          scope,
          name: input.name,
          createOnly: true,
          type,
          description: input.description,
          content: writeContent,
          source,
          sources,
          sourceVersions,
          use: input.use,
          lifecycle,
          // A shared note records the project it came from; the project's own notes need no origin.
          ...(label === 'user' && originRoot ? { originProject: originRoot } : {}),
        });
        const result = exec?.extractionEvidence ? await projectContext.store.withWriteTransaction(async () => {
          const citedFiles = runtime.memoryWritesFor?.(sessionIdOf(exec), label, cited.userQuotes.map(({ seq }) => seq)) ?? [];
          const savedFiles = (exec.savedRefs ?? []).filter((ref) => ref.startsWith(`${label}/`)).map((ref) => ref.slice(label.length + 1));
          const candidates = new Set([...citedFiles, ...savedFiles, ...(advisory.candidates ?? []).map(({ file }) => file)]);
          for (const file of candidates) {
            const note = await projectContext.store.readEntry(file, scope).catch(() => undefined);
            if (note?.frontmatter.type === type && await allowEntry(note) && isCurrentPage(note) === !historical
              && recordedBody(note.body) === recordedBody(writeContent)) {
              return { ok: true, unchanged: true, written: false, file: note.file, scope: label };
            }
          }
          return save();
        }) : await save();
        if (result.written === false) return result;
        await runtime.invalidateMemory?.(resolved.projectContext, 'memory-write', label);
        let verification = 'not-applicable';
        if (typeof result?.file === 'string' && result.file !== '') {
          if (cited.userHeld && !historical) {
            verification = await recordExplicitVerification({
              store: projectContext.store,
              scope,
              file: result.file,
              entry: result,
            });
          }
        }
        if (typeof result?.file === 'string' && result.file !== '') {
          runtime.noteMemoryWrite?.(sessionIdOf(exec), Date.now(), {
            file: result.file, scope: label, seqs: cited.userQuotes.map(({ seq }) => seq),
          });
        }
        return {
          ...(await withSourceWarnings(result, sourceRoot, sources, droppedSources)),
          written: true,
          ...scopeNoticeFields(label, projectContext),
          ...(label === 'user' ? {
            scopeNotice: `Saved to the shared user layer: this note is injected into every project on this machine (shared across all projects), recorded as coming from ${originRoot || 'this project'}. Directory: ${projectContext.paths?.memoryDir ?? ''}`,
          } : {}),
          ...(keptInProject ? {
            scopeNotice: 'Kept in this project, not the shared user layer: a note with sources is project-specific.',
          } : {}),
          verification,
          ...cited.fields,
          ...advisory,
        };
      } catch (error) {
        return toolError(error);
      }
    },
  };
}
