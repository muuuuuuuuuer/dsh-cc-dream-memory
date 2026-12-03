import { React, h } from './react.js';

const routeKey = ({ provider, model }) => model ? JSON.stringify([provider, model]) : '';
const commonEfforts = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export function DreamModelSettings({ config, backend, t, run, idle }) {
  const [draft, setDraft] = React.useState(null);
  const [catalog, setCatalog] = React.useState(null);
  const [levels, setLevels] = React.useState(null);
  const [refresh, setRefresh] = React.useState(0);
  const saved = { provider: config.dreamAnalyzerProvider, model: config.dreamAnalyzerModel, reasoningEffort: config.dreamReasoningEffort };
  const selection = draft ?? saved;
  const { provider, model, reasoningEffort } = selection;
  const selectedKey = routeKey(selection);

  React.useEffect(() => {
    let active = true;
    backend.dreamModels().then(
      (models) => { if (active) setCatalog({ models }); },
      () => { if (active) setCatalog({ models: [], failed: true }); },
    );
    return () => { active = false; };
  }, [backend, refresh]);

  React.useEffect(() => {
    if (!model) return undefined;
    let active = true;
    backend.dreamEfforts(provider, model).then(
      (options) => { if (active) setLevels({ key: selectedKey, options }); },
      () => { if (active) setLevels({ key: selectedKey, options: [], failed: true }); },
    );
    return () => { active = false; };
  }, [backend, model, provider, selectedKey, refresh]);

  const models = catalog?.models ?? [];
  const missing = selectedKey && !models.some((item) => routeKey(item) === selectedKey);
  const available = selectedKey && levels?.key === selectedKey ? levels : null;
  const effortOptions = available?.options ?? [];
  const staleEffort = reasoningEffort && !effortOptions.some(({ id }) => id === reasoningEffort);
  const dirty = selectedKey !== routeKey(saved) || reasoningEffort !== saved.reasoningEffort;
  const ready = selectedKey ? available && !available.failed && !staleEffort : !reasoningEffort;
  const failed = catalog?.failed || available?.failed;
  const save = async () => {
    const result = await run('dream-model', () => backend.saveDreamModel(selection), { success: t('settings.dreamModelSaved') });
    if (result) setDraft(null);
  };

  return h('section', { className: 'ccm-card' },
    h('div', { className: 'ccm-card-head' }, h('span', { className: 'ccm-card-title' }, t('settings.dreamModelTitle'))),
    h('p', { className: 'ccm-card-text' }, t('settings.dreamModelHint')),
    h('div', { className: 'ccm-card-body ccm-dream-model-fields' },
      h('label', null, h('span', { className: 'ccm-label' }, t('settings.dreamModel')),
        h('select', { className: 'ccm-input', value: selectedKey, disabled: !idle,
          onChange: (event) => {
            const next = models.find((item) => routeKey(item) === event.target.value);
            setDraft({ provider: next?.provider ?? '', model: next?.model ?? '', reasoningEffort: '' });
          } },
        h('option', { value: '' }, t('settings.dreamModelInherit')),
        missing ? h('option', { value: selectedKey }, `${model} · ${provider}`) : null,
        models.map((item) => h('option', { key: routeKey(item), value: routeKey(item) }, `${item.name} · ${item.providerName}`)))),
      h('label', null, h('span', { className: 'ccm-label' }, t('settings.dreamEffort')),
        h('select', { className: 'ccm-input', value: reasoningEffort, disabled: !idle || (!effortOptions.length && !reasoningEffort),
          onChange: (event) => setDraft({ provider, model, reasoningEffort: event.target.value }) },
        h('option', { value: '' }, t('settings.dreamEffortDefault')),
        staleEffort ? h('option', { value: reasoningEffort }, reasoningEffort) : null,
        effortOptions.map(({ id, name }) => h('option', { key: id, value: id }, commonEfforts.includes(id) ? t('settings.dreamEffort.' + id) : name)))),
      selectedKey && !available ? h('p', { className: 'ccm-help', role: 'status' }, t('settings.dreamEffortLoading')) : null,
      failed || (catalog && !models.length) ? h('p', { className: 'ccm-help', role: 'status' }, t('settings.dreamModelsUnavailable')) : null),
    h('div', { className: 'ccm-foot' },
      h('button', { type: 'button', className: 'ccm-btn ccm-btn-primary', disabled: !idle || !dirty || !ready, onClick: save }, t('settings.dreamModelSave')),
      failed || (catalog && !models.length)
        ? h('button', { type: 'button', className: 'ccm-btn', disabled: !idle, onClick: () => {
          setCatalog(null);
          setLevels(null);
          setRefresh((value) => value + 1);
        } }, t('settings.dreamModelsRetry')) : null),
  );
}
