import { CHIP_CSS } from './styles.js';
import { React, ViewBoundary, h } from './react.js';
import { loadSummary } from './model.js';
import { subscribeMemoryStatusChanged } from './chip-bus.js';
import { resolveBackend, resolveT } from './slot-props.js';

export function MemoryStatusChipReady(props) {
  return h(ViewBoundary, { key: props.memBackend?.sessionId }, h(MemoryStatusChip, props));
}

function MemoryStatusChip(props) {
  const t = resolveT(props);
  const backend = resolveBackend(props);
  const [status, setStatus] = React.useState(null);
  const [hidden, setHidden] = React.useState(false);

  React.useEffect(() => {
    if (!backend?.sessionId) return undefined;
    let alive = true;
    let inFlight = false;
    const tick = async () => {
      if (!alive || inFlight) return;
      inFlight = true;
      try {
        const next = await backend.chipStatus();
        if (!alive) return;
        setStatus(next);
        setHidden(false);
      } catch {
        if (alive) setHidden(true);
      } finally {
        inFlight = false;
      }
    };
    tick();
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      tick();
    }, 60000);
    const unsubscribe = subscribeMemoryStatusChanged((targetSessionId) => {
      if (!targetSessionId || targetSessionId === backend.sessionId) tick();
    });
    const onFocus = () => tick();
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') tick();
    };
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('focus', onFocus);
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    return () => {
      alive = false;
      clearInterval(timer);
      unsubscribe();
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('focus', onFocus);
      }
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }, [backend]);

  if (hidden || status === null) return null;
  const on = status.config.enabled !== false && status.config.autoMemoryEnabled !== false && !status.session?.isolate;
  const summary = loadSummary(status, t);
  const openView = typeof props.openView === 'function' ? props.openView : null;
  const title = status.needsReview ? t('chip.reviewTitle') : (summary?.text || t('chip.title'));
  const tag = openView ? 'button' : 'div';
  const containerProps = {
    ...(openView ? { type: 'button', onClick: () => openView('cc-memory') } : {}),
    className: openView ? 'ccm-chip-dock ccm-chip-interactive' : 'ccm-chip-dock',
    title,
    'data-cc-memory-chip': '1',
    ...(status.needsReview ? { 'data-needs-review': '1' } : {}),
  };
  return h(
    React.Fragment,
    null,
    h('style', null, CHIP_CSS),
    h(
      tag,
      containerProps,
      h('span', { className: 'ccm-chip-dot', 'data-on': on ? 'true' : 'false' }),
      h('span', null, t('chip.label')),
      h('span', { className: 'ccm-chip-count' }, String(status.entryCount)),
      status.needsReview ? h('span', { className: 'ccm-chip-alert' }, '· ' + t('chip.attention', { n: 1 })) : null,
    ),
  );
}
