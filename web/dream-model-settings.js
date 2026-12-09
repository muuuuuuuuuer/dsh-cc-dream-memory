import { React, h } from './react.js';

const routeKey = ({ provider, model }) => model ? JSON.stringify([provider, model]) : '';

export function DreamModelSettings({ config, backend, t, run, idle }) {
  const [draft, setDraft] = React.useState(null);
  const [catalog, setCatalog] = React.useState(null);
  const [refresh, setRefresh] = React.useState(0);
  const saved = { provider: config.dreamAnalyzerProvider, model: config.dreamAnalyzerModel };
  const selection = draft ?? saved;
  const { provider, model } = selection;
  const selectedKey = routeKey(selection);

  React.useEffect(() => {
    let active = true;
    backend.dreamModels().then(
      (models) => { if (active) setCatalog({ models }); },
      () => { if (active) setCatalog({ models: [], failed: true }); },
    );
    return () => { active = false; };
  }, [backend, refresh]);

  const models = catalog?.models ?? [];
  const missing = selectedKey && !models.some((item) => routeKey(item) === selectedKey);
  const dirty = selectedKey !== routeKey(saved);
  const unavailable = catalog?.failed || (catalog && !models.length);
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
            setDraft({ provider: next?.provider ?? '', model: next?.model ?? '' });
          } },
        h('option', { value: '' }, t('settings.dreamModelInherit')),
        missing ? h('option', { value: selectedKey }, `${model} · ${provider}`) : null,
        models.map((item) => h('option', { key: routeKey(item), value: routeKey(item) }, `${item.name} · ${item.providerName}`)))),
      unavailable ? h('p', { className: 'ccm-help', role: 'status' }, t('settings.dreamModelsUnavailable')) : null),
    h('div', { className: 'ccm-foot' },
      h('button', { type: 'button', className: 'ccm-btn ccm-btn-primary', disabled: !idle || !dirty, onClick: save }, t('settings.dreamModelSave')),
      unavailable
        ? h('button', { type: 'button', className: 'ccm-btn', disabled: !idle, onClick: () => {
          setCatalog(null);
          setRefresh((value) => value + 1);
        } }, t('settings.dreamModelsRetry')) : null),
  );
}
