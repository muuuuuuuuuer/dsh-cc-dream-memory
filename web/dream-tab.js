import { ConfirmButton, Field, Switch, icon } from './ui.js';
import { React, h } from './react.js';
import { asNumber, dreamEvidenceRows } from './normalize.js';
import { formatTime } from './format.js';

export function DreamTab(props) {
  const { status, backend, t, busy, run, notify, readOnly, refresh } = props;
  const [history, setHistory] = React.useState([]);
  const [live, setLive] = React.useState(null);
  const [focus, setFocus] = React.useState('');
  const [preview, setPreview] = React.useState(null);
  // Files of the pending copy the human did not pass, per run.
  const [rejected, setRejected] = React.useState({ runId: '', files: [] });
  // Changes without a checked source the human accepted, and the files whose
  // diff they opened (a confirmation is only offered after reading it).
  const [confirmed, setConfirmed] = React.useState({ runId: '', files: [] });
  const [viewed, setViewed] = React.useState({ runId: '', files: [] });
  const [memoryOnly, setMemoryOnly] = React.useState(false);
  const [proposalId, setProposalId] = React.useState('');
  const state = status.state;
  const config = status.config;
  const proposals = state.dreamProposals ?? [];
  const pending = proposals.find(({ runId }) => runId === proposalId) ?? proposals.find(item => item.merged) ?? proposals[0] ?? null;
  const idle = busy === '';
  const canRun = !readOnly && config.enabled && config.autoMemoryEnabled && !pending;
  // A background run reports its own progress; /status only carries a log.
  const runs = Array.isArray(status.dreamRuns) ? status.dreamRuns : [];
  const activeRun = (item) => item?.status === 'running' || item?.status === 'cancelling';
  const currentLive = (live && runs.find((item) => item.runId === live.runId && item.decision)) || live;
  const shownRun = (activeRun(currentLive) ? currentLive : null) || runs.find(activeRun)
    || currentLive || runs[0] || null;
  const running = Boolean(shownRun && (shownRun.status === 'running' || shownRun.status === 'cancelling'));
  const showRun = backend.mode === 'api' && shownRun !== null &&
    (shownRun.status === 'running' || shownRun.status === 'cancelling' || shownRun.status === 'failed' ||
      shownRun.status === 'cancelled' || shownRun.status === 'blocked' || shownRun.status === 'skipped' ||
      shownRun.status === 'done');

  React.useEffect(() => {
    if (!showRun || !running || readOnly) return undefined;
    let cancelled = false;
    let polling = false;
    const timer = setInterval(() => {
      if (polling) return;
      polling = true;
      backend.dream('status', { runId: shownRun.runId }).then(
        (value) => {
          if (cancelled || !value) return;
          setLive(value);
          // A finished run leaves a result to switch to; reload the page data.
          if (value.status !== 'running' && value.status !== 'cancelling') refresh();
        },
        () => {
          /* polling is best effort: the next tick retries */
        },
      ).finally(() => {
        polling = false;
      });
    }, 2500);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showRun, running, shownRun && shownRun.runId, shownRun && shownRun.status, readOnly, backend]);

  // History is not part of /status; reload it whenever the status reloads.
  React.useEffect(() => {
    if (readOnly || typeof backend.dreamHistory !== 'function') return undefined;
    let cancelled = false;
    backend.dreamHistory().then(
      (result) => {
        if (!cancelled) setHistory(result.items);
      },
      () => {
        /* history is optional: keep what we have */
      },
    );
    return () => {
      cancelled = true;
    };
  }, [status, readOnly, backend]);

  const startDream = async (mergeId = '') => {
    const merge = typeof mergeId === 'string' && mergeId;
    const started = await run('start', () => merge ? backend.dream('merge', { runId: merge }) : backend.dream('start', { focus, noSessions: memoryOnly }), {
      check: (result) => (result && result.ok === false ? result.error || 'failed' : ''),
      refresh: false,
    });
    if (!started) return;
    const value = started.value || {};
    if (value.started === false) {
      notify('ok', t('tidy.runAlready'));
      return;
    }
    notify('ok', t('tidy.runStarted'));
    setLive({ ...value, status: value.status || 'running' });
  };

  const runAction = async (action, key) => {
    if (!shownRun) return;
    const done = await run(key, () => backend.dream(action, { runId: shownRun.runId }), {
      check: (result) => (result && result.ok === false ? result.error || 'failed' : ''),
      refresh: false,
    });
    if (!done) return;
    const value = done.value || {};
    setLive({ ...shownRun, ...value, status: action === 'cancel' ? 'cancelling' : value.status || 'running' });
  };

  /** A retired page and the page its facts moved into go together. */
  const withLinked = (files) => {
    const together = new Set(files);
    if (together.size && pending?.parentRunId && pending.runId !== pending.parentRunId) {
      for (const { file } of pending.files) together.add(file);
    }
    let previousSize;
    do {
      previousSize = together.size;
      for (const [from, to] of Object.entries(pending?.links ?? {})) {
        if (together.has(from) || together.has(to)) {
          together.add(from);
          together.add(to);
        }
      }
    } while (together.size !== previousSize);
    return together;
  };
  const ofRun = (value) => (pending && value.runId === pending.runId ? value.files : []);
  // Changes without a checked source or high-impact changes (default changes,
  // scope widening, rule deletions) wait in deferred state until explicitly chosen.
  const unsupportedFiles = pending ? [...withLinked(pending.unsupported ?? [])] : [];
  const highImpactFiles = pending ? [...withLinked(pending.highImpact ?? [])] : [];
  const blockedFiles = [...new Set([...unsupportedFiles, ...highImpactFiles])];
  const confirmedFiles = ofRun(confirmed).filter((name) => blockedFiles.includes(name));
  const viewedFiles = ofRun(viewed);
  const rejectedFiles = ofRun(rejected);
  const deferredFiles = blockedFiles.filter((name) => !confirmedFiles.includes(name) && !rejectedFiles.includes(name));
  const decisionOf = (name) => (rejectedFiles.includes(name) ? 'rejected' : deferredFiles.includes(name) ? 'deferred' : 'passed');
  const canConfirm = (target) => [...withLinked([target])].every((file) =>
    !(pending.unsupported.includes(file) || pending.highImpact.includes(file)) || viewedFiles.includes(file));
  /** Pass or reject one file together with its linked page. */
  const decide = (target, pass) => {
    if (pass && !canConfirm(target)) return;
    const together = withLinked([target]);
    setRejected({ runId: pending.runId, files: pass
      ? rejectedFiles.filter((name) => !together.has(name))
      : [...new Set([...rejectedFiles, ...together])] });
    if (blockedFiles.includes(target)) {
      setConfirmed({ runId: pending.runId, files: pass
        ? [...new Set([...confirmedFiles, ...together])]
        : confirmedFiles.filter((name) => !together.has(name)) });
    }
  };
  const switchTo = (rejectAll = false, batchOnly = false) =>
    run('switch', () => backend.dream(batchOnly ? 'batch' : 'switch', batchOnly ? { runId: pending.runId } : rejectAll
      ? { runId: pending?.runId, reject: pending.files.map((item) => item.file) }
      : { runId: pending?.runId, reject: rejectedFiles, defer: deferredFiles,
        confirm: confirmedFiles }), {
      check: (result) => {
        if (!result || result.ok === true) return '';
        if (result.error === 'conflict' && Array.isArray(result.conflicts)) {
          return t('tidy.switchConflict', { files: result.conflicts.map((item) => item.file).join(', ') });
        }
        if (result.error === 'evidence-required' && Array.isArray(result.files)) {
          return t('err.evidenceRejected') + ' ' + result.files.join(', ');
        }
        return result.message || result.error || 'failed';
      },
      success: t(rejectAll ? 'tidy.rejectAll' : 'tidy.switched'),
    });

  const discard = () =>
    run('discard', () => backend.dream('discard', { runId: pending?.runId }), {
      check: (result) => result?.error ? (result.message || result.error) : '',
      success: t('tidy.discarded'),
    });

  const undo = () =>
    run('undo', () => backend.dream('undo'), {
      check: (result) => {
        if (!result || result.ok !== false) return '';
        if (result.error === 'conflict' && Array.isArray(result.conflicts)) {
          return t('tidy.undoConflict', { files: result.conflicts.map((item) => item.file).join(', ') });
        }
        return result.message || result.error || 'failed';
      },
      success: t('tidy.undone'),
    });

  const runStatus = shownRun ? shownRun.status || 'idle' : 'idle';
  const runTone = runStatus === 'running' || runStatus === 'cancelling' ? ' ccm-pill-accent' : runStatus === 'failed' ? ' ccm-pill-danger' : '';
  const runCard = showRun
    ? h(
        'section',
        { className: 'ccm-card' },
        h(
          'div',
          { className: 'ccm-card-head' },
          h('span', { className: 'ccm-card-title' }, t('tidy.runTitle')),
          h('span', { className: 'ccm-pill' + runTone }, t(shownRun.decision ? 'tidy.decision.' + shownRun.decision : 'tidy.runState.' + runStatus)),
        ),
        runStatus === 'done' && shownRun.skipReason === 'nothing-new'
          ? h('p', { className: 'ccm-card-text' }, t('tidy.runNoChanges', {
            sessions: asNumber(shownRun.sessionsReviewed, 0),
          }))
          : runStatus === 'skipped' && shownRun.skipReason
            ? h('p', { className: 'ccm-card-text' }, t('tidy.runSkipped', { reason: shownRun.skipReason }))
            : null,
        shownRun.error === 'unfinished-writes' || shownRun.skipReason === 'unfinished-writes'
          ? h('p', { className: 'ccm-card-text ccm-note-error' }, t('tidy.runUnfinishedWrites'))
              : shownRun.error ? h('p', { className: 'ccm-card-text ccm-note-error' }, String(shownRun.error)) : null,
        asNumber(shownRun.autoApplied?.count, 0) > 0
          ? h('p', { className: 'ccm-card-text' }, asNumber(shownRun.autoApplied.remainingCount, 0) > 0
            ? t('tidy.runAutoAppliedPartial', {
              n: asNumber(shownRun.autoApplied.count, 0),
              remaining: asNumber(shownRun.autoApplied.remainingCount, 0),
            })
            : t('tidy.runAutoApplied', { n: asNumber(shownRun.autoApplied.count, 0) }))
          : null,
        asNumber(shownRun.usage?.totalTokens, 0) > 0
          ? h('p', { className: 'ccm-help', style: { margin: '4px 16px' } },
            t('tidy.runUsage', { tokens: asNumber(shownRun.usage.totalTokens, 0).toLocaleString() }))
          : null,
        running ? h('div', { className: 'ccm-card-body' }, h('div', { className: 'ccm-progress' })) : null,
          running || runStatus === 'cancelled' || runStatus === 'failed'
          ? h(
              'div',
              { className: 'ccm-foot' },
              running
                ? h('button', { type: 'button', className: 'ccm-btn', disabled: !idle || readOnly || runStatus === 'cancelling', onClick: () => runAction('cancel', 'cancel') }, t('tidy.runCancel'))
                  : h('button', { type: 'button', className: 'ccm-btn', disabled: !idle || readOnly, onClick: startDream }, icon('refresh', 14), t('tidy.runAgain')),
            )
          : null,
      )
    : null;

  const pendingFiles = pending ? [...pending.files.filter((item) => item.file !== 'MEMORY.md'),
    { file: 'MEMORY.md', action: 'index' }] : [];
  const quickFiles = new Set(pending?.quick?.map(item => item.file));
  const sections = [
    ['quick', pendingFiles.filter(item => quickFiles.has(item.file))],
    ['protected', pendingFiles.filter(item => blockedFiles.includes(item.file))],
    ['ordinary', pendingFiles.filter(item => !quickFiles.has(item.file) && !blockedFiles.includes(item.file))],
  ];
  const wikiSizeLine = pending && pending.wiki && (pending.wiki.pages[0] > 0 || pending.wiki.pages[1] > 0)
    ? h('p', { className: 'ccm-help', key: 'wikisize', style: { margin: 0, padding: '0 16px 8px' } }, t('tidy.wikiSize', {
      pagesBefore: pending.wiki.pages[0], pagesAfter: pending.wiki.pages[1],
      charsBefore: pending.wiki.chars[0], charsAfter: pending.wiki.chars[1],
    })) : null;
  const decided = pending ? pending.files.filter((item) => item.file !== 'MEMORY.md') : [];
  const passedCount = decided.filter((item) => decisionOf(item.file) === 'passed').length;
  const linkOf = (name) => {
    if (!pending) return '';
    if (pending.links[name]) return pending.links[name];
    return Object.keys(pending.links).find((from) => pending.links[from] === name) || '';
  };
  async function openDiff(file) {
    if (preview?.runId === pending.runId && preview.file === file) {
      setPreview(null);
      return;
    }
    const request = { runId: pending.runId, file };
    setPreview(request);
    let result;
    try {
      result = await backend.dreamDiff(request.runId, file);
    } catch {
      result = { failed: true };
    }
    setPreview((current) => current === request ? { ...request, result } : current);
    if (!result?.failed) {
      setViewed((current) => ({ runId: request.runId, files: [...new Set([...(current.runId === request.runId ? current.files : []), file])] }));
    }
  }

  const resultCard = pending
    ? h(
        'section',
        { className: 'ccm-card' },
        h(
          'div',
          { className: 'ccm-card-head' },
          h('span', { className: 'ccm-card-title' }, t('tidy.resultTitle')),
          h('span', { className: 'ccm-spacer' }),
          h(
            'span',
            { className: 'ccm-card-sub' },
            [
              t('tidy.resultCounts', {
                added: asNumber(pending.added, 0),
                changed: asNumber(pending.changed, 0),
                removed: asNumber(pending.removed, 0),
              }),
              asNumber(pending.usage?.totalTokens, 0) > 0
                ? t('tidy.resultUsage', { tokens: asNumber(pending.usage.totalTokens, 0).toLocaleString() })
                : '',
            ].filter(Boolean).join(' · '),
          ),
        ),
        proposals.length > 1 ? h('label', { className: 'ccm-checkline' },
          h('span', null, t('tidy.proposalLabel')),
          h('select', { className: 'ccm-input', value: pending.runId, disabled: !idle,
            onChange: (event) => setProposalId(event.target.value) },
          proposals.map((proposal) => h('option', { key: proposal.runId, value: proposal.runId },
            (proposal.merged ? t('tidy.merged') + ' · ' : proposal.author ? proposal.author + ' · ' : '') + proposal.files.map(({ file }) => file).join(', ') + (proposal.overlaps.length
              ? ` · ${t('tidy.proposalAlternative')} ${proposal.runId.slice(-9)}` : ''))))) : null,
        pending.author ? h('button', { type: 'button', className: 'ccm-btn',
          disabled: !idle || readOnly || running || proposals.some(item => !item.author) || !config.autoMemoryEnabled,
          onClick: () => startDream(pending.runId) }, t('tidy.mergeProposals')) : null,
        pending.overlaps?.length ? h('p', { className: 'ccm-help' }, t('tidy.proposalOverlap')) : null,
        pending.summary ? h('p', { className: 'ccm-plan-summary' }, String(pending.summary).slice(0, 400)) : null,
        pending.quick?.length ? h('div', { className: 'ccm-notes' },
          h('p', { className: 'ccm-help' }, t('tidy.batchSummary', {
            receipts: pending.quick.reduce((n, item) => n + (item.receiptCount || 0), 0),
            anchors: pending.quick.filter(item => item.batchReason === 'anchors').length,
            duplicates: pending.quick.filter(item => item.batchReason === 'duplicate').length,
            deferred: pending.files.length - pending.quick.length,
          })),
          ...pending.quick.map(item => h('div', { className: 'ccm-note', key: item.file },
            h('code', null, item.file), ' · ', item.batchReason === 'duplicate'
              ? t('tidy.duplicateRemoved', { n: item.removedParagraphs ?? 1 })
              : item.batchReason === 'anchors' ? t('tidy.anchors', { files: item.anchors.join(', ') })
              : t('tidy.receiptCodes', { codes: item.exitCodes.join(', ') }),
            item.annotation ? h('p', { className: 'ccm-note-warn' }, t('tidy.annotation'), ' ', item.annotation) : null,
            ...item.receiptLines.map((line, index) => h('pre', { key: index, className: 'ccm-pre' }, line)))),
          h('button', { type: 'button', className: 'ccm-btn ccm-btn-primary',
            disabled: !idle || readOnly || rejectedFiles.length > 0 || confirmedFiles.length > 0,
            onClick: () => switchTo(false, true) }, t('tidy.batchApply', { n: pending.quick.length }))) : null,
        wikiSizeLine,
        ...sections.filter(([, items]) => items.length).map(([risk, items]) =>
          h('details', { key: pending.runId + risk, open: risk !== 'quick', className: 'ccm-review-section' },
            h('summary', { className: 'ccm-domain' }, t('tidy.risk.' + risk), ' · ', String(items.length)),
            ...items.map(item => {
              const kind = item.action === 'added' ? 'create' : item.action === 'removed' ? 'delete' : item.action === 'index' ? 'index' : 'update';
              const expanded = preview?.runId === pending.runId && preview.file === item.file;
              const detail = expanded ? preview.result : null;
              const decision = decisionOf(item.file);
              const isRejected = decision === 'rejected';
              const isUnsupported = unsupportedFiles.includes(item.file);
              const isHighImpact = highImpactFiles.includes(item.file);
              const unsourced = blockedFiles.includes(item.file);
              const impactKinds = Array.isArray(pending.impactKinds?.[item.file]) ? pending.impactKinds[item.file] : [];
              const matchedSource = pending.matchedSources?.includes(item.file);
              // An unsourced change can only be passed after its diff was read.
              const canPass = !unsourced || canConfirm(item.file);
              const linked = kind === 'index' ? '' : linkOf(item.file);
              const rejectedBefore = Array.isArray(pending.rejectedBefore?.[item.file]) ? pending.rejectedBefore[item.file] : [];
              return h(
                'div',
                { key: item.file, className: 'ccm-op' + (isRejected ? ' is-refused' : decision === 'deferred' ? ' is-muted' : '') },
                h(
                  'div',
                  { className: 'ccm-op-row' },
                  h(
                    'button',
                    { type: 'button', className: 'ccm-op-toggle', 'aria-expanded': expanded, onClick: () => openDiff(item.file) },
                    h('span', { className: 'ccm-chev' + (expanded ? ' is-open' : '') }, icon('chevron', 13)),
                    h('span', { className: 'ccm-opkind', 'data-kind': kind }, t('tidy.op.' + kind)),
                    h('span', { className: 'ccm-op-file' }, item.file),
                    ...impactKinds.map((imp) => h('span', { key: imp, className: 'ccm-pill ccm-pill-warn' }, t('tidy.impact.' + imp))),
                    linked ? h('span', { className: 'ccm-op-delta' }, t('tidy.linked', { file: linked })) : null,
                  ),
                  // The index follows the pages that pass; it is not decided on its own.
                  kind === 'index'
                    ? null
                    : h(
                        'div',
                        { className: 'ccm-seg', role: 'group', 'aria-label': item.file },
                        h('button', { type: 'button', 'aria-pressed': decision === 'passed' ? 'true' : 'false', disabled: !idle || readOnly || !canPass, title: canPass ? undefined : t('tidy.readDiffFirst'), onClick: () => decision !== 'passed' && decide(item.file, true) }, icon('check', 12), t(isUnsupported ? 'tidy.passUnsourced' : 'tidy.pass')),
                        h('button', { type: 'button', 'aria-pressed': isRejected ? 'true' : 'false', disabled: !idle || readOnly, onClick: () => !isRejected && decide(item.file, false) }, icon('close', 12), t('tidy.reject')),
                      ),
                ),
                pending.rationales?.[item.file] ? h('div', { className: 'ccm-op-note' },
                  h('div', { className: 'ccm-diff-label' }, t('tidy.nextTime')),
                  h('div', null, pending.rationales[item.file])) : null,
                isUnsupported && kind !== 'index'
                  ? h('p', { className: 'ccm-note-error ccm-op-note' }, t(matchedSource
                    ? (decision === 'passed' ? 'tidy.sourcePartialConfirmed' : 'tidy.sourcePartial')
                    : (decision === 'passed' ? 'tidy.sourceConfirmed' : 'tidy.sourceMissing')))
                  : isHighImpact && kind !== 'index'
                    ? h('p', { className: 'ccm-note-warn ccm-op-note' }, t(decision === 'passed' ? 'tidy.highImpactConfirmed' : 'tidy.highImpactWait'))
                    : null,
                rejectedBefore.length > 0
                  ? h('div', { className: 'ccm-op-note' },
                    h('div', { className: 'ccm-diff-label' }, t('tidy.rejectedBefore')),
                    ...rejectedBefore.map((line, index) => h('div', { key: index, className: 'ccm-help' }, line)))
                  : null,
                expanded ? (detail && !detail.failed
                  ? h('div', { className: 'ccm-diff-wide' },
                    h('div', { className: 'ccm-diff' },
                      ...['before', 'after'].map((side) => h('div', { key: side },
                        h('div', { className: 'ccm-diff-label' }, t('tidy.' + side)),
                        h('pre', { className: 'ccm-pre' }, detail[side]
                          ? detail[side].split(/\r?\n/u).map((line, index) => {
                            const changed = (side === 'before' ? detail.removedLines : detail.addedLines)?.some((item) => item.line === index + 1);
                            return h('span', { key: index, className: changed ? (side === 'before' ? 'ccm-pre-removed' : 'ccm-pre-after') : undefined }, line, '\n');
                          })
                          : t('tidy.emptyFile'))))),
                    Array.isArray(detail.constraintWarnings) && detail.constraintWarnings.length > 0
                      ? h('div', { className: 'ccm-op-note' },
                        h('div', { className: 'ccm-diff-label' }, t('tidy.constraintWarnings')),
                        ...detail.constraintWarnings.map((line, index) => h('div', { key: index, className: 'ccm-note-warn' }, line)))
                      : null,
                    Array.isArray(detail.evidence) && detail.evidence.length > 0
                      ? h('div', { className: 'ccm-evidence' },
                        h('div', { className: 'ccm-diff-label' }, t('tidy.evidenceTitle')),
                        ...dreamEvidenceRows(detail.evidence, t))
                        : null)
                  : h('p', { className: 'ccm-card-text', role: 'status' }, t(detail ? 'tidy.diffError' : 'tidy.diffLoading')))
                  : null,
              );
            }))),
        h('div', { className: 'ccm-notes' }, h('div', { className: 'ccm-note' }, t('tidy.rejectHint'))),
        h(
          'div',
          { className: 'ccm-foot' },
          h('button', { type: 'button', className: 'ccm-btn ccm-btn-primary', disabled: !idle || readOnly || passedCount === 0, onClick: () => switchTo() }, icon('check', 14), t('tidy.applyPassed', { n: passedCount })),
          h('span', { className: 'ccm-spacer' }),
          h('button', { type: 'button', className: 'ccm-btn ccm-btn-ghost', disabled: !idle || readOnly, onClick: discard }, t('tidy.defer')),
          h(ConfirmButton, { tone: 'danger', className: 'ccm-btn-ghost ccm-btn-danger', label: t('tidy.rejectAll'), disabled: !idle || readOnly, onConfirm: () => switchTo(true), t }),
        ),
      )
    : null;

  const starting = busy === 'start';
  const hero = h(
    'section',
    { className: 'ccm-card ccm-hero' },
    h('div', { className: 'ccm-empty-icon' }, icon('sparkle', 22)),
    h('div', { className: 'ccm-hero-title' }, t('tidy.title')),
    h('p', { className: 'ccm-hero-text' }, t('tidy.intro')),
    canRun && !memoryOnly
      ? h(
          Field,
          { label: t('tidy.focus') },
          h('input', {
            className: 'ccm-input',
            value: focus,
            disabled: !idle || running,
            placeholder: t('tidy.focusPlaceholder'),
            onChange: (event) => setFocus(event.target.value),
          }),
        )
      : null,
    canRun
      ? h(
          'label',
          { className: 'ccm-checkline' },
          h('input', {
            type: 'checkbox',
            checked: memoryOnly,
            disabled: !idle || running,
            onChange: (event) => {
              setMemoryOnly(event.target.checked);
            },
          }),
          h('span', null, t('tidy.memoryOnly')),
        )
      : null,
    canRun && memoryOnly ? h('p', { className: 'ccm-help', style: { margin: 0 } }, t('tidy.memoryOnlyHint')) : null,
    starting ? h('div', { className: 'ccm-progress' }) : null,
    h('button', { type: 'button', className: 'ccm-btn ccm-btn-primary', disabled: !idle || !canRun || running, onClick: startDream },
      icon('sparkle', 15), t('tidy.start')),
  );

  const batches = history.slice(0, 5);
  const undoTarget = batches.find((item) => item.undoable);
  const historyCard = batches.length > 0
    ? h(
        'section',
        { className: 'ccm-card' },
        h('div', { className: 'ccm-card-head' }, h('span', { className: 'ccm-card-title' }, t('tidy.historyTitle'))),
        batches.map((item) =>
          h(
            'div',
            { key: item.ts, className: 'ccm-hist' },
            h(
              'div',
              { className: 'ccm-row-main' },
              h('span', { className: 'ccm-row-desc', style: { color: 'var(--ccm-fg)' } }, item.summary || t('tidy.opsCount', { n: item.ops })),
              h(
                'span',
                { className: 'ccm-row-time' },
                [formatTime(item.appliedAt) || item.ts, t('tidy.opsCount', { n: item.ops })].join(' · '),
              ),
            ),
            item.undone ? h('span', { className: 'ccm-pill' }, t('tidy.undoneTag')) : null,
            undoTarget && undoTarget.ts === item.ts && !readOnly
              ? h(ConfirmButton, { small: true, icon: 'undo', label: t('tidy.undo'), disabled: !idle, onConfirm: undo, t })
              : null,
          ),
        ),
      )
    : null;

  const schedule = status.schedule;
  const [hours, setHours] = React.useState(null);
  const [minSessions, setMinSessions] = React.useState(null);
  const scheduleGloballyEnabled = config.dreamScheduleEnabled !== false && schedule?.globallyEnabled !== false;
  const interval = hours ?? String(schedule?.hours || 24);
  const minSessionText = minSessions ?? String(schedule?.minSessions || 1);
  const minSessionValid = /^(?:[1-9]|1\d|20)$/u.test(minSessionText);
  const updateSchedule = (value, minValue) => {
    const payload = { hours: value };
    if (value !== 'off' && minValue !== undefined && (Number(minValue) > 1 || Number(schedule?.minSessions || 1) > 1)) {
      payload.minSessions = Number(minValue);
    }
    return run('schedule', () => backend.dream('schedule', payload), {
      check: result => result?.error || '', success: t('notice.toggled'),
    });
  };
  const resumeGlobalSchedule = () => run('toggle', () => backend.toggle({ dreamScheduleEnabled: true }), {
    success: t('notice.toggled'),
  });
  const scheduleCanEnable = !readOnly && !schedule?.error && config.enabled && config.autoMemoryEnabled && scheduleGloballyEnabled;
  const scheduleCard = schedule ? h('section', { className: 'ccm-card' },
    h('div', { className: 'ccm-card-head' },
      h('span', { className: 'ccm-card-title' }, t('tidy.schedule')),
      h('span', { className: 'ccm-spacer' }),
      h('span', { className: 'ccm-card-sub', style: { marginRight: 10 } }, schedule.error ? t('tidy.scheduleError')
        : !scheduleGloballyEnabled ? t('tidy.schedulePaused')
        : schedule.active ? t('tidy.scheduleNext', { hours: schedule.hours, next: formatTime(Date.parse(schedule.next)) }) : t('tidy.scheduleOff')),
      h(Switch, {
        checked: Boolean(schedule.active && scheduleGloballyEnabled),
        label: t('tidy.schedule'),
        disabled: !idle || readOnly || !!schedule.error || !config.enabled || !config.autoMemoryEnabled
          || (!schedule.active && (!scheduleGloballyEnabled || !/^[1-9]\d*$/u.test(interval) || !minSessionValid)),
        onChange: next => updateSchedule(next ? interval : 'off', next ? minSessionText : undefined),
      })),
    !scheduleGloballyEnabled
      ? h('div', { className: 'ccm-notes' },
          h('p', { className: 'ccm-note-warn' }, t('tidy.scheduleGlobalOff')),
          h('button', { type: 'button', className: 'ccm-btn ccm-btn-sm', disabled: !idle || readOnly || !config.enabled || !config.autoMemoryEnabled,
            onClick: resumeGlobalSchedule }, t('btn.turnOn')))
      : null,
    h('p', { className: 'ccm-card-text' }, t('tidy.scheduleHint')),
    schedule.limits ? h('p', { className: 'ccm-card-sub' }, t('tidy.scheduleLimits', {
      requests: schedule.limits.requests, tokens: schedule.limits.outputTokens, minutes: schedule.limits.timeoutMs / 60000,
    })) : null,
    schedule.retryAt ? h('p', { className: 'ccm-card-text' }, t('tidy.scheduleCooling', {
      count: schedule.failures, time: formatTime(schedule.retryAt),
    })) : schedule.lastResult === 'too-few-sessions' ? h('p', { className: 'ccm-card-text' }, t('tidy.scheduleWaitingSessions', {
      count: asNumber(schedule.pendingSessions, 0), min: asNumber(schedule.minSessions, 1),
    })) : schedule.lastResult === 'unchanged' ? h('p', { className: 'ccm-card-text' }, t('tidy.scheduleUnchanged')) : null,
    h('div', { className: 'ccm-foot' },
      h('label', null, t('tidy.hours'), ' ', h('input', { className: 'ccm-input', type: 'number', min: 1, step: 1,
        value: interval, style: { width: '6em' }, disabled: !idle || readOnly, onChange: event => setHours(event.target.value) })),
      h('label', null, t('tidy.minSessions'), ' ', h('input', { className: 'ccm-input', type: 'number', min: 1, max: 20, step: 1,
        value: minSessionText, style: { width: '5em' }, disabled: !idle || readOnly, onChange: event => setMinSessions(event.target.value) })),
      h('button', { className: 'ccm-btn', type: 'button', disabled: !idle || !scheduleCanEnable
        || !/^[1-9]\d*$/u.test(interval) || !minSessionValid, onClick: () => updateSchedule(interval, minSessionText) }, t(schedule.active ? 'tidy.periodSave' : 'tidy.periodStart')),
      schedule.active || schedule.hours ? h('button', { className: 'ccm-btn', type: 'button', disabled: !idle || readOnly,
        onClick: () => updateSchedule('off') }, t('tidy.periodStop')) : null)) : null;
  return h(React.Fragment, null, runCard, resultCard, pending ? null : hero, scheduleCard, historyCard);
}
