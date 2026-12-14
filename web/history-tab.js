import { h, React } from './react.js';
import { errorText } from './model.js';

function observation(row) {
  return h('pre', { className: 'ccm-mono', style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } },
    [row.reference, row.command, row.exitCode != null ? 'exit ' + row.exitCode : row.role,
      row.quote ?? row.output, row.truncated ? '…' : ''].filter(Boolean).join('\n'));
}

export function HistoryTab({ backend, t, status }) {
  const [query, setQuery] = React.useState({ order: 'newest' });
  const [results, setResults] = React.useState(null);
  const [detail, setDetail] = React.useState(null);
  const [error, setError] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  if (!status.config.enabled || status.session?.isolate) return h('p', null, t(status.session?.isolate ? 'load.isolated' : 'load.off'));

  const load = async reference => {
    if (busy) return;
    setBusy(true);
    setError('');
    setDetail(null);
    if (!reference) setResults(null);
    try {
      const data = await backend.history(reference ? { reference } : query);
      if (!reference) setResults(data);
      else if (!data.evidence) setError(t('history.missing'));
      else setDetail(data.evidence);
    } catch (reason) {
      setError(errorText(reason, t));
    } finally {
      setBusy(false);
    }
  };
  const field = (name, label, type = 'text') => ({
    type, className: 'ccm-input', value: query[name] ?? '', disabled: busy,
    'aria-label': t('history.' + label), placeholder: t('history.' + label),
    onChange: event => setQuery({ ...query, [name]: event.target.value }),
  });
  return h('section', { className: 'ccm-card' },
    h('form', { className: 'ccm-card-body', onSubmit: event => { event.preventDefault(); load(); } },
      h('input', { ...field('q', 'query'), required: true }),
      h('div', { className: 'ccm-toolbar' },
        h('input', field('command', 'command')),
        h('input', field('exitCode', 'exit', 'number')),
        h('select', field('order', 'newest'), ['newest', 'oldest'].map(name =>
          h('option', { key: name, value: name }, t('history.' + name)))),
        h('label', { className: 'ccm-checkline' }, h('input', { type: 'checkbox', disabled: busy,
          checked: query.failed === 'true', onChange: event => setQuery({ ...query, failed: String(event.target.checked) }) }),
        t('history.failed')),
        h('button', { type: 'submit', disabled: busy || !query.q?.trim(), className: 'ccm-btn ccm-btn-primary' }, t('history.search')))),
    busy ? h('div', { className: 'ccm-progress' }) : null,
    error ? h('p', { role: 'alert', className: 'ccm-note-error' }, error) : null,
    detail ? h('div', { className: 'ccm-card-body' }, h('strong', null, t('history.source')), observation(detail),
      detail.nearby?.map(row => h('div', { key: row.reference }, observation(row)))) : null,
    results?.partial ? h('p', { className: 'ccm-help' }, t('history.partial')) : null,
    results?.items?.length === 0 ? h('p', null, t('history.none')) : null,
    results?.items?.map(row => h('div', { key: row.file, className: 'ccm-card-body' },
      h('button', { type: 'button', className: 'ccm-btn', disabled: busy, onClick: () => load(row.file) },
        row.date + ' · ' + row.file + ' · ' + row.label),
      observation(row))));
}
