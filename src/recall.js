/** The agent and off modes never construct a selector or subscribe to tool results. */
import { createModelRecall } from './recall-model.js';
import { warn } from './log.js';

export { RECALL_SOURCE_KIND } from './recall-events.js';
export { recallKey, rankForQuery, recallManifest, diagnoseRecallCandidates } from './recall-candidates.js';
export { buildRecallText } from './recall-text.js';

/** Keep the host hook stable across live configuration changes. */
export function attachRecall(options) {
  let model;
  const deactivate = () => {
    model?.dispose();
    model = undefined;
  };
  const stop = options.agentCtx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision;
    try {
      const effective = options.config();
      if (effective?.recallMode !== 'model' || effective.enabled === false
        || effective.autoMemoryEnabled === false || payload?.signal?.aborted) {
        deactivate();
        return decision;
      }
      model ??= createModelRecall(options);
      return await model.select(payload, decision, effective);
    } catch (error) {
      warn('recall', error);
      return decision;
    }
  });
  return () => {
    deactivate();
    if (typeof stop === 'function') stop();
  };
}
