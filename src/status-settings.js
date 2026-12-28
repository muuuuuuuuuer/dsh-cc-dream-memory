import { resolveDreamProvider } from './dream-subagent.js';
import { workspaceNotes } from './workspace-notes.js';
import { memoryInstructions } from './opening.js';
import { RECALL_MODES } from './config.js';
import { SECRET_DETECTED, scanSecrets, secretScanDecision, secretScanMode, secretWarnings } from './secrets.js';
import { coded, pick } from './status-common.js';

export const TOGGLE_FIELDS = Object.freeze([
  'enabled',
  'autoMemoryEnabled',
  'semanticReview',
  'dreamScheduleEnabled',
  'dreamAutoApplyLowRisk',
]);

function normalizeRules(value, pctx) {
  const projectPath = String(pctx?.paths?.projectRulesFile ?? '');
  const globalPath = String(pctx?.paths?.globalRulesFile ?? '');
  if (!value || typeof value !== 'object') {
    return { text: '', source: 'unavailable', projectPath, globalPath, maxChars: 0, truncated: false };
  }
  return {
    text: typeof value.text === 'string' ? value.text : '',
    source: typeof value.source === 'string' ? value.source : 'default',
    projectPath: typeof value.projectPath === 'string' ? value.projectPath : projectPath,
    globalPath: typeof value.globalPath === 'string' ? value.globalPath : globalPath,
    maxChars: Number(value.maxChars) || 0,
    truncated: value.truncated === true,
  };
}

export function createSettingsService(rt) {
  // Scan rules text and enforce the v11 secret-severity policy.
  function scanRulesText(text) {
    const config = rt.config;
    const mode = secretScanMode(config);
    if (mode === 'off') return [];
    const scan = scanSecrets(text);
    const decision = secretScanDecision(scan, config);
    const warnings = secretWarnings(scan.matches);
    if (decision.block) {
      const error = coded(SECRET_DETECTED, `refusing to save rules: possible secret detected (${warnings.join('; ')})`);
      error.matches = scan.matches;
      throw error;
    }
    return warnings;
  }

  // The rules actually injected for this project, plus the built-in block sent with them.
  function rules(pctx) {
    const builtin = memoryInstructions(rt.config ?? {});
    return { ...normalizeRules(rt.rulesFor(pctx), pctx), builtin };
  }

  // Persist one rules override; empty text removes it.
  async function saveRules(pctx, scope, text, options = {}) {
    const targetScope = scope === undefined || scope === null ? 'project' : String(scope).toLowerCase();
    if (targetScope !== 'project' && targetScope !== 'global') {
      throw coded('invalid-scope', `rules scope must be "project" or "global": ${String(scope)}`);
    }
    const value = typeof text === 'string' ? text : '';
    const warnings = scanRulesText(value);
    const updated = await rt.saveRules(pctx, targetScope, value, { source: options?.source || 'api' });
    const normalized = normalizeRules(updated, pctx);
    if (warnings.length > 0) normalized.warnings = warnings;
    return normalized;
  }

  async function toggle(targetRuntime, patch) {
    const target = targetRuntime && typeof targetRuntime === 'object' ? targetRuntime : rt;
    const clean = {};
    if (Object.hasOwn(patch ?? {}, 'recallMode')) {
      if (!RECALL_MODES.includes(patch.recallMode)) throw coded('no-toggle-field', 'invalid recall mode');
      clean.recallMode = patch.recallMode;
    }
    for (const key of TOGGLE_FIELDS) {
      if (patch && typeof patch[key] === 'boolean') clean[key] = patch[key];
    }
    if (Object.keys(clean).length === 0) {
      throw coded('no-toggle-field', `patch must set one of ${TOGGLE_FIELDS.join(', ')}, recallMode`);
    }
    const overrides = await target.setOverrides(clean);
    return { overrides, config: pick(target.config, [...TOGGLE_FIELDS, 'recallMode']) };
  }

  async function dreamModels() {
    const llm = rt.ctx?.get?.('llm');
    if (!llm?.listProviders || !llm?.listModels) return [];
    const routes = await llm.listProviders();
    const listings = await Promise.allSettled(routes.map(async ({ id, name }) =>
      (await llm.listModels(id)).map((model) => ({ provider: id, providerName: name, model: model.id, name: model.name }))));
    return listings.flatMap((result) => result.status === 'fulfilled' ? result.value : []);
  }

  // Throws unless the host offers this model.
  async function checkDreamModel(provider, model) {
    const llm = rt.ctx?.get?.('llm');
    if (!llm?.resolveModelInfo) {
      if ((await dreamModels()).some((item) => item.provider === provider && item.model === model)) return;
      throw coded('invalid-dream-model', 'This model is unavailable in the host.');
    }
    try {
      await llm.resolveModelInfo(provider, model);
    } catch (error) {
      throw coded('invalid-dream-model', error?.message || 'This model is unavailable in the host.');
    }
  }

  async function saveDreamModel(patch) {
    const { provider, model } = patch ?? {};
    if (typeof provider !== 'string' || typeof model !== 'string' || Boolean(provider.trim()) !== Boolean(model.trim())) {
      throw coded('invalid-dream-model', 'Choose a Dream model and its provider, or use the conversation model.');
    }
    const route = { dreamAnalyzerProvider: provider.trim(), dreamAnalyzerModel: model.trim() };
    if (route.dreamAnalyzerProvider) await checkDreamModel(route.dreamAnalyzerProvider, route.dreamAnalyzerModel);
    if (Object.hasOwn(patch, 'dreamSubagentProvider') || rt.config.dreamSubagentProvider) {
      const name = Object.hasOwn(patch, 'dreamSubagentProvider') ? patch.dreamSubagentProvider : rt.config.dreamSubagentProvider;
      if (typeof name !== 'string' || name.length > 200 || /[\r\n]/u.test(name)) throw coded('invalid-dream-model', 'Invalid Dream provider.');
      if (name.trim()) {
        const result = resolveDreamProvider(rt.ctx, name.trim(), { needsAgentOptions: Boolean(route.dreamAnalyzerModel || rt.config.dreamReasoningEffort) });
        if (result.error) throw coded('invalid-dream-model', result.detail || result.error);
      }
      if (Object.hasOwn(patch, 'dreamSubagentProvider')) route.dreamSubagentProvider = name.trim();
    }
    await rt.setOverrides(route);
    return route;
  }

  async function setSessionFlag(pctx, request = {}) {
    const sessionId = typeof request.sessionId === 'string' ? request.sessionId.trim() : '';
    if (sessionId === '') throw coded('invalid-id', 'a session id is required');
    if (!['learn', 'isolate'].includes(request.key)) throw coded('invalid-name', 'flag must be learn or isolate');
    if (typeof request.value !== 'boolean') throw coded('invalid-kind', 'value must be true or false');
    if (request.key === 'learn') await rt.sourceState?.().setSessionFlag(sessionId, 'learn', request.value);
    try {
      await pctx.state.setSessionFlag(sessionId, request.key, request.value);
      if (request.key === 'isolate') {
        const layer = await workspaceNotes(rt, pctx);
        await layer?.state.setSessionFlag(sessionId, request.key, request.value);
      }
    } catch (error) {
      // The profile revocation is already durable; drop cached openings even if
      // this project's local mirror could not be written.
      await rt.invalidateAllInjections?.('source-revocation');
      throw error;
    }
    // A frozen snapshot only rebuilds on an explicit user action: this is one.
    await rt.invalidateAllInjections?.('source-revocation');
    return { ok: true, sessionId, ...await rt.sessionFlags(pctx, sessionId) };
  }

  return { setSessionFlag, rules, saveRules, toggle, dreamModels, saveDreamModel };
}
