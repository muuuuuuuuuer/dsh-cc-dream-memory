import { Banner, Switch, icon } from './ui.js';
import { CSS } from './styles.js';
import { DreamModelSettings } from './dream-model-settings.js';
import { React, ViewBoundary, h } from './react.js';
import { errorInfo } from './model.js';
import { notifyMemoryStatusChanged } from './chip-bus.js';
import { resolveBackend, resolveT } from './slot-props.js';

export function GlobalSettingsTabReady(props) {
  return h(ViewBoundary, { key: 'cc-memory-global-settings' }, h(GlobalSettingsTab, props));
}

function GlobalSettingsTab(props) {
  const t = resolveT(props);
  const backend = React.useMemo(() => resolveBackend(props), [props.memBackend]);
  const [load, setLoad] = React.useState({ phase: 'loading', status: null, error: null });
  const [busy, setBusy] = React.useState('');
  const [toast, setToast] = React.useState(null);
  const alive = React.useRef(true);
  const busyRef = React.useRef('');

  React.useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );

  const refresh = React.useCallback(async () => {
    if (!backend || typeof backend.globalStatus !== 'function') {
      if (alive.current) setLoad({ phase: 'error', status: null, error: { code: 'no-backend' } });
      return null;
    }
    try {
      const status = await backend.globalStatus();
      if (alive.current) setLoad({ phase: 'ready', status, error: null });
      return status;
    } catch (error) {
      if (alive.current) {
        setLoad((current) => (current.status ? { ...current, error } : { phase: 'error', status: null, error }));
      }
      return null;
    }
  }, [backend]);

  React.useEffect(() => {
    refresh();
  }, [refresh]);

  React.useEffect(() => {
    if (!toast) return undefined;
    const timer = setTimeout(() => setToast(null), toast.kind === 'error' ? 5000 : 2800);
    return () => clearTimeout(timer);
  }, [toast]);

  const run = async (key, task, options = {}) => {
    if (busyRef.current !== '') return null;
    busyRef.current = key;
    setBusy(key);
    let outcome = null;
    try {
      const value = await task();
      if (options.success) {
        setToast({
          kind: 'ok',
          text: typeof options.success === 'function' ? options.success(value) : options.success,
        });
      }
      outcome = { value };
      notifyMemoryStatusChanged();
    } catch (error) {
      const info = errorInfo(error, t);
      setToast({ kind: 'error', text: info.text });
    }
    if (options.refresh !== false) await refresh();
    busyRef.current = '';
    if (alive.current) setBusy('');
    return outcome;
  };

  const status = load.status;
  const config = status?.config ?? null;
  const idle = busy === '';
  const readOnly = backend === null || backend.mode !== 'api';

  const switches = config
    ? [
        ['enabled', 'settings.enabled', 'settings.enabledHint', config.enabled, false],
        ['autoMemoryEnabled', 'settings.autoMemory', 'settings.autoMemoryHint', config.autoMemoryEnabled, !config.enabled],
        ['autoDreamEnabled', 'settings.autoDream', 'settings.autoDreamHint', config.autoDreamEnabled, !config.enabled],
        ['autoExtract', 'settings.autoExtract', 'settings.autoExtractHint', config.autoExtract, !config.enabled || !config.autoMemoryEnabled],
        ['recallAfterToolFailure', 'settings.recallAfterFailure', 'settings.recallAfterFailureHint', config.recallAfterToolFailure, !config.enabled || !config.autoMemoryEnabled],
        ['autoRecallWholeStore', 'settings.recallWholeStore', 'settings.recallWholeStoreHint', config.autoRecallWholeStore, !config.enabled || !config.autoMemoryEnabled],
        ['inlineSmallStore', 'settings.inlineSmallStore', 'settings.inlineSmallStoreHint', config.inlineSmallStore, !config.enabled || !config.autoMemoryEnabled || !config.autoRecallWholeStore],
        ['dreamAutoApplySafe', 'settings.dreamAutoApplySafe', 'settings.dreamAutoApplySafeHint', config.dreamAutoApplySafe, !config.enabled],
      ]
    : [];

  return h(
    'div',
    { className: 'ccm-root', 'data-cc-memory-global-settings': '1' },
    h('style', null, CSS),
    h(
      'div',
      { className: 'ccm-scroll' },
      h(
        'div',
        { className: 'ccm-shell' },
        h(
          'header',
          { className: 'ccm-head' },
          h(
            'div',
            { className: 'ccm-head-main' },
            h('h2', { className: 'ccm-title' }, t('view.title')),
            h('div', { className: 'ccm-load' }, t('settings.globalSubtitle')),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'ccm-btn ccm-btn-ghost ccm-icon-btn' + (busy === 'refresh' ? ' ccm-spinning' : ''),
              'aria-label': t('btn.refresh'),
              title: t('btn.refresh'),
              disabled: !idle,
              onClick: () => run('refresh', () => refresh(), { refresh: false }),
            },
            icon('refresh', 15),
          ),
        ),
        load.error
          ? h(Banner, {
              tone: 'error',
              text: load.error.code === 'no-backend' ? t('banner.noBackend') : errorInfo(load.error, t).text,
            })
          : null,
        load.phase === 'loading' && !status
          ? h('section', { className: 'ccm-card' }, h('div', { className: 'ccm-none' }, t('detail.loading')))
          : null,
        config
          ? h(
              React.Fragment,
              null,
              h(
                'div',
                { className: 'ccm-section' },
                h('span', { className: 'ccm-section-title' }, t('settings.switches')),
                h('span', { className: 'ccm-card-sub' }, t('settings.switchesHint')),
              ),
              h(
                'section',
                { className: 'ccm-card' },
                switches.map(([key, name, hint, value, blocked]) =>
                  h(
                    'div',
                    { key, className: 'ccm-setting' },
                    h(
                      'div',
                      { className: 'ccm-setting-text' },
                      h('div', { className: 'ccm-setting-name' }, t(name)),
                      h('div', { className: 'ccm-setting-hint' }, t(hint, { n: config.autoExtractEveryTurns || 1 })),
                    ),
                    h(Switch, {
                      checked: value,
                      label: t(name),
                      disabled: !idle || readOnly || blocked,
                      onChange: (next) =>
                        run('toggle', () => backend.toggle({ [key]: next }), { success: t('notice.toggled') }),
                    }),
                  ),
                ),
              ),
              config.dreamModelSettings && config.enabled && !readOnly
                ? h(DreamModelSettings, { config, backend, t, run, idle })
                : null,
              h(
                'section',
                { className: 'ccm-card' },
                h('div', { className: 'ccm-card-head' }, h('span', { className: 'ccm-card-title' }, t('about.title'))),
                h(
                  'div',
                  { className: 'ccm-card-body' },
                  h('div', { className: 'ccm-help' }, t('settings.globalProjects', { n: status.projectCount || 0 })),
                  status.version
                    ? h(
                        'div',
                        { className: 'ccm-help', style: { marginTop: 6 } },
                        `${t('about.version', { v: status.version })}${status.build?.id ? ` · ${status.build.id}` : ''}`,
                      )
                    : null,
                ),
              ),
            )
          : null,
      ),
    ),
    toast
      ? h(
          'div',
          { className: 'ccm-toast-dock', role: 'status', 'aria-live': 'polite' },
          h(
            'div',
            { className: 'ccm-toast' + (toast.kind === 'error' ? ' ccm-toast-error' : '') },
            h('div', { className: 'ccm-toast-body' }, toast.text),
          ),
        )
      : null,
  );
}
