import { React, h } from './react.js';
import { formatBytes } from './format.js';

const modes = [
  ['agent', 'settings.agent', 'settings.recallAgent'],
  ['off', 'settings.off', 'settings.recallNone'],
];

function Directory({ index, title, t }) {
  if (!index) return null;
  return h('div', { className: 'ccm-directory' },
    h('div', { className: 'ccm-directory-head' },
      h('strong', null, title),
      h('span', { className: 'ccm-card-sub' }, t('tidy.indexMeta', {
        lines: index.lines, maxLines: index.maxLines,
        bytes: formatBytes(index.bytes), maxBytes: formatBytes(index.maxBytes),
      })),
    ),
    index.text ? h('pre', { className: 'ccm-mono' }, index.text) : h('span', { className: 'ccm-muted' }, t('settings.emptyIndex')),
    index.truncated ? h('div', { className: 'ccm-card-sub' }, t('settings.moreNotes')) : null,
  );
}

function OpeningPreview({ backend, mode, t }) {
  const [open, setOpen] = React.useState(false);
  const [data, setData] = React.useState(undefined);
  React.useEffect(() => {
    if (!open) return;
    let active = true;
    backend.openingPreview().then(value => {
      if (active) setData(value?.recallMode === mode ? value : null);
    }).catch(() => { if (active) setData(null); });
    return () => { active = false; };
  }, [open, backend, mode]);

  return h('details', {
    className: 'ccm-preview',
    onToggle: event => {
      setData(undefined);
      setOpen(event.currentTarget.open);
    },
  },
  h('summary', null, t('settings.preview')),
  open && !data ? h('p', { role: 'status' }, t(data === null ? 'settings.previewFailed' : 'detail.loading')) : null,
  data ? h(React.Fragment, null,
    data.pins?.length ? h('div', { className: 'ccm-directory' },
      h('strong', null, t('settings.pinnedFacts')),
      h('pre', { className: 'ccm-mono' }, data.pins.map(pin => `${pin.file} · ${pin.text}`).join('\n')),
    ) : null,
    h(Directory, { index: data.index, title: t('settings.projectIndex'), t }),
    h(Directory, { index: data.userIndex, title: t('settings.userIndex'), t }),
  ) : null);
}

export function RecallSettings({ config, status, backend, t, run, idle, readOnly }) {
  const mode = config.recallMode;
  const enabled = config.enabled && config.autoMemoryEnabled;
  const isolated = status?.session?.isolate;
  const disabled = readOnly || !idle || !enabled || !config.recallSettings;
  const selected = modes.find(([value]) => value === mode) ?? modes[0];
  return h('section', { className: 'ccm-card' },
    h('div', { className: 'ccm-card-head' },
      h('span', { className: 'ccm-card-title' }, t('settings.recall')),
      h('span', { className: 'ccm-card-sub' }, t('settings.allProjects')),
    ),
    h('div', { className: 'ccm-card-body ccm-recall-settings' },
      h('div', { role: 'group', 'aria-label': t('settings.recall'), className: 'ccm-seg' },
        modes.map(([value, label, hint]) => h('button', {
          key: value, type: 'button', title: t(hint), disabled, 'aria-pressed': value === mode,
          onClick: () => value !== mode && run('toggle', () => backend.toggle({ recallMode: value }), { success: t('notice.toggled') }),
        }, t(label))),
      ),
      h('div', { className: 'ccm-recall-hint', 'aria-live': 'polite' }, t(!enabled ? 'load.off' : selected[2])),
      isolated ? h('div', { className: 'ccm-card-sub' }, t('load.isolated')) : null,
      status?.injection?.includeRuntimeContext === false && enabled && mode === 'agent'
        ? h('p', { className: 'ccm-note-warn', role: 'status' }, t('settings.contextHidden'))
        : status && mode === 'agent' && enabled && !isolated && config.recallSettings && backend?.openingPreview
        ? h(OpeningPreview, { key: JSON.stringify([status.project.projectId, status.session?.id, mode]), backend, mode, t })
        : null,
      status ? h('div', { className: 'ccm-directory-head' },
        h('span', null, t('settings.perAgent')),
        h('span', { className: 'ccm-card-sub' }, t(config.subagentMemory === 'propose' ? 'settings.perAgentPropose' : config.subagentMemory === 'shared' ? 'settings.perAgentShared' : 'settings.perAgentOff')),
      ) : null,
    ),
  );
}
