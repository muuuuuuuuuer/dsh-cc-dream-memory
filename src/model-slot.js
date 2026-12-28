// Optional DSH 0.4 task preferences. The bundle owns these two rows so a
// 0.3 loader never needs to resolve a package that didn't ship with it.
import Schema from '@deepseek-ai/schemastery';
import { untilAborted } from './async-io.js';

const tasks = {
  review: { en: 'Memory evidence review', zh: '记忆证据复核' },
  dream: { en: 'Dream drafts', zh: 'Dream 记忆整理' },
};
const taskId = key => 'cc-memory-' + key;
const rowId = key => 'auxiliary-model-' + taskId(key);

export const Config = Schema.object({
  model: Schema.union(['auxiliary', 'primary', Schema.object({
    provider: Schema.string().min(1).required(), model: Schema.string().min(1).required(),
  })]).volatile(),
  reasoningEffort: Schema.string().min(1).volatile(),
});

export function apply(ctx, config) {
  const key = Object.keys(tasks).find(k => rowId(k) === ctx.fiber.entry?.options.id);
  if (!key) return;
  ctx.inject(['auxiliaryModel'], child => {
    child.effect(() => child.auxiliaryModel.registerPreference(taskId(key), () => ({
      model: config.model.get(), reasoningEffort: config.reasoningEffort.get(),
    })));
    child.inject(['settings'], settings => {
      settings.effect(() => settings.settings.configure({ auto: false }, ctx.fiber));
    });
  });
}

// Bind with the service class supplied by the running host. Its resolve()
// samples live settings once, including the selected provider and effort.
export function bindModelSlots(ctx, runtime) {
  if (!ctx.inject) return;
  const binding = ctx.inject(['auxiliaryModel'], child => {
    const Host = child.auxiliaryModel?.constructor;
    if (!Host?.bindSlot) return;
    const slots = Object.fromEntries(Object.entries(tasks).map(([key, label]) => [
      key, Host.bindSlot(child, { id: taskId(key), label, defaultModel: 'primary',
        defaultEffort: 'inherit' }),
    ]));
    runtime.modelSlots = slots;
    child.effect(() => () => {
      if (runtime.modelSlots === slots) runtime.modelSlots = undefined;
    });
  });
  return () => binding?.dispose?.();
}

export async function prepareReview(route, signal) {
  const { llm, provider, model, slot } = route;
  const maxTokens = 512;
  if (!slot) return { config: { provider, model, maxTokens }, stream: options => llm.stream(options) };
  const selected = await untilAborted(slot.resolve({ provider, model }, signal), signal);
  return untilAborted(llm.prepareCall({ ...selected.route, maxTokens }, signal, selected.configure), signal);
}

export async function dreamModelOptions(runtime, parent, config, signal) {
  const { dreamAnalyzerProvider: provider, dreamAnalyzerModel: model, dreamReasoningEffort: effort } = config;
  const direct = effort ? { reasoningEffort: effort } : {};
  if (provider && model) return { provider, model, ...direct };
  const slot = runtime.modelSlots?.dream;
  if (!slot) return direct;
  const primary = parent.model.current();
  const selection = await untilAborted(slot.resolve(primary, signal), signal);
  const route = selection.route;
  // Keep the normal spawn inheritance for an unchanged primary.
  if (!selection.requestedEffort && primary.provider === route.provider && primary.model === route.model) return direct;
  if (!selection.requestedEffort) return { ...route, ...direct };
  const llm = runtime.ctx.get('llm');
  const info = await untilAborted(llm.resolveModelInfo(route.provider, route.model, signal), signal);
  return { ...route, ...selection.configure({}, info), ...direct };
}
