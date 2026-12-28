import { proposeNote } from './agent-proposal.js';
import { memorySourcePolicy } from './memory-source-policy.js';
import { statusHidingMessage, statusHidingPage } from './memory-body.js';
import { normalizeType } from './store-format.js';
import { captureSourceVersions, dropUnresolvedSources, normalizeSources } from './sources.js';
import {
  OUTPUT_SCHEMA, autoMemoryOn, autoMemoryDisabled, argsOf, toolError,
  projectFor, userLayer, sessionIsolated,
} from './tool-common.js';
import {
  durationError, DURATION, USE_SCHEMA, CITATIONS_SCHEMA, sourceOf, writeAdvisory, citedBy,
  learningOff, scopeNoticeFields,
  withSourceWarnings, sourcesSchema, subagentReadonly, hostReadOnly, renderWrite,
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
        description: { type: 'string', description: 'Index cue with key terms.' },
        content: { type: 'string', description: 'Markdown details.' },
        sources: sourcesSchema('Repo paths or path#symbol.'),
        duration: DURATION,
        use: USE_SCHEMA,
        historical: { type: 'boolean' },
        citations: CITATIONS_SCHEMA,
      },
      required: ['name', 'content'],
    },
    output: { schema: OUTPUT_SCHEMA, render: renderWrite },
    async execute(args, exec) {
      const input = argsOf(args);
      if (!autoMemoryOn(config)) return autoMemoryDisabled(config);
      const proposing = runtime.canPropose?.(exec?.agent);
      if (proposing && exec.sessionId && exec.sessionId !== exec.agent.id) return { ok: false, error: 'session-mismatch' };
      const blocked = proposing ? null : subagentReadonly(runtime, exec);
      if (blocked) return blocked;
      const hostBlocked = hostReadOnly(runtime, exec);
      if (hostBlocked) return hostBlocked;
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
      const learnOff = await learningOff(runtime, resolved.projectContext, exec);
      if (learnOff) return learnOff;
      const invalid = durationError(input.duration);
      if (invalid) return invalid;
      let projectContext = resolved.projectContext;
      const sourceRoot = projectContext.paths?.sourceRoot || projectContext.paths?.workspaceRoot || projectContext.paths?.projectRoot || '';
      const projectRoot = projectContext.paths?.projectRoot ?? '';
      // The project this save runs in, recorded on a note that goes to the shared layer.
      const originRoot = projectContext.paths?.canonicalRoot ?? projectRoot;
      let scope = 'project';
      let label = 'project';
      let type;
      try {
        type = normalizeType(input.type, proposing ? 'project' : undefined);
      } catch (error) {
        return toolError(error);
      }
      const source = sourceOf(exec, 'memory_save');
      const candidate = {
        name: input.name,
        type,
        description: input.description,
        content: input.content,
      };
      try {
        const { sources, dropped: droppedSources } = await dropUnresolvedSources(sourceRoot, normalizeSources(input.sources));
        // Type user notes belong to the person, not the project: they go to the shared layer.
        // A note anchored to repo files (`sources`) is project-specific by definition, so it stays here.
        let keptInProject = false;
        if (proposing && !['project', 'reference'].includes(type)) return { ok: false, written: false, error: 'proposal-project-only' };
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
        if (cited.fields.citationProblems?.length) return { ok: false, written: false, error: 'INVALID_CITATION', ...cited.fields };
        // A near-duplicate is reported, not refused: the model decides whether to merge.
        const advisory = await writeAdvisory(projectContext.store, scope, candidate, config,
          await memorySourcePolicy(runtime, resolved.projectContext));
        const historical = cited.singleUse || input.duration === 'historical' && cited.userHeld;
        const writeContent = input.content;
        const hiding = input.historical === true || input.duration === 'historical' ? statusHidingPage(undefined, 'historical') : '';
        if (hiding && !historical) return { ok: false, error: 'STATUS_HIDES_PAGE', message: statusHidingMessage(hiding, false) };
        // The user's own words make this the current value; an old value the user asked to keep is historical.
        const lifecycle = historical ? { status: 'historical' } : cited.userHeld ? {} : undefined;
        const sourceVersions = await captureSourceVersions(sourceRoot, sources);
        if (proposing) {
          return await proposeNote(runtime, projectContext, exec.agent, {
            ...candidate, sources, sourceVersions, use: input.use, lifecycle,
          }, { evidence: cited.evidence, advisory });
        }
        const result = await projectContext.store.saveEntry({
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
        if (result.written === false) return result;
        await runtime.invalidateMemory?.(resolved.projectContext, 'memory-write', label);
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
          ...cited.fields,
          ...advisory,
        };
      } catch (error) {
        return toolError(error);
      }
    },
  };
}
