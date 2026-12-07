import { ConfirmButton, EmptyState, icon } from './ui.js';
import { React, h } from './react.js';
import { WIKI_HEALTH_KINDS, WIKI_INDEX_FILE, filterWikiPages, groupWikiPages, healthByFile, isListedInIndex, isWikiPage, isWikiStale, parseCited, resolveWikiLink, wikiHealthCounts, wikiLinksOf } from './wiki-model.js';
import { errorText, formatNumber, typeStyle } from './model.js';
import { renderMarkdown } from './markdown.js';
import { rowKeyDown } from './memories-tab.js';

const HEALTH_TONES = { 'needs-review': 'warn', 'broken-link': 'warn', orphan: 'warn', stale: 'warn', unverified: '', unused: '' };

function HealthPill(props) {
  const { kind, detail, t } = props;
  const tone = HEALTH_TONES[kind] ? ' ccm-pill-' + HEALTH_TONES[kind] : '';
  return h('span', { className: 'ccm-pill' + tone, title: detail || t('wiki.healthHint.' + kind) }, t('wiki.health.' + kind));
}

/** Verified date, with a warning tone once it is older than `verifyDays`. */
function VerifiedText(props) {
  const { date, wiki, t } = props;
  if (!date) return h('span', { className: 'ccm-muted' }, t('wiki.notVerified'));
  const stale = isWikiStale(date, wiki.verifyDays);
  return h('span', { className: stale ? 'ccm-warn-text' : 'ccm-muted', title: stale ? t('wiki.staleHint', { days: wiki.verifyDays }) : undefined }, t('wiki.verifiedOn', { date }));
}

export function WikiTab(props) {
  const { status, backend, t, busy, run, readOnly, focus, openFile } = props;
  const wiki = status.wiki;
  const allEntries = status.entries;
  const pages = allEntries.filter(isWikiPage);
  const [query, setQuery] = React.useState('');
  const [kind, setKind] = React.useState('');
  const [selected, setSelected] = React.useState(focus && typeof focus.file === 'string' ? focus.file : '');
  const [doc, setDoc] = React.useState({ phase: 'idle', file: null, error: '' });
  const idle = busy === '';

  React.useEffect(() => {
    if (focus && typeof focus.file === 'string') setSelected(focus.file);
  }, [focus]);

  React.useEffect(() => {
    if (selected === '') {
      setDoc({ phase: 'idle', file: null, error: '' });
      return undefined;
    }
    let cancelled = false;
    setDoc((current) => ({ phase: 'loading', file: current.file && current.file.file === selected ? current.file : null, error: '' }));
    backend.file(selected).then(
      (file) => {
        if (!cancelled) setDoc({ phase: 'ready', file, error: '' });
      },
      (error) => {
        if (!cancelled) setDoc({ phase: 'error', file: null, error: errorText(error, t) });
      },
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, backend]);

  const open = (file) => setSelected((current) => (current === file ? '' : file));
  // A wiki page opens here; a note opens in the Memories tab.
  const go = (file) => {
    if (file === WIKI_INDEX_FILE || allEntries.some((entry) => entry.file === file && isWikiPage(entry))) setSelected(file);
    else if (typeof openFile === 'function') openFile(file);
  };
  const exists = (file) => allEntries.some((entry) => entry.file === file) || (file === WIKI_INDEX_FILE && wiki.index.exists);
  const removeSelected = async () => {
    const done = await run('delete', () => backend.deleteFile(selected), { success: t('notice.deleted') });
    if (done) setSelected('');
  };
  const reviseSelected = async () => {
    const done = await run(
      'dream-revise',
      () => backend.dream('start', {
        focus: `Review and update ${selected} against current notes and recent sessions.`,
      }),
      {
        check: (result) => (result && result.ok === false ? result.error || 'failed' : ''),
      },
    );
    if (!done) return;
    if (done.value?.started === false) {
      notify('ok', t('tidy.runAlready'));
      return;
    }
    notify('ok', t('wiki.reviseStarted'));
  };
  const onKeyDown = (event) => {
    if (event.key === 'Escape' && selected !== '') setSelected('');
  };

  const health = healthByFile(wiki);
  const counts = wikiHealthCounts(wiki, pages);
  const visible = filterWikiPages(pages, wiki, { query, kind });
  const groups = groupWikiPages(visible, wiki);
  const selectedEntry = pages.find((entry) => entry.file === selected) || null;
  const isIndex = selected === WIKI_INDEX_FILE;

  // ---- list pane ----------------------------------------------------------
  const summary = h(
    'div',
    { className: 'ccm-wsummary' },
    h('span', null, t(wiki.pages === 1 ? 'wiki.summaryOne' : 'wiki.summary', {
      pages: formatNumber(wiki.pages), chars: formatNumber(wiki.chars), notes: formatNumber(wiki.notesChars),
    })),
    wiki.totalMaxChars > 0 ? h('span', { className: 'ccm-muted' }, ' · ' + t('wiki.budget', { max: formatNumber(wiki.totalMaxChars) })) : null,
  );
  const toolbar = h(
    'div',
    { className: 'ccm-toolbar' },
    h(
      'label',
      { className: 'ccm-search' },
      h('span', { className: 'ccm-search-icon' }, icon('search', 15)),
      h('input', {
        className: 'ccm-input',
        type: 'text',
        value: query,
        placeholder: t('wiki.search'),
        'aria-label': t('wiki.search'),
        onChange: (event) => setQuery(event.target.value),
        onKeyDown: (event) => {
          if (event.key === 'Escape' && query !== '') {
            event.stopPropagation();
            setQuery('');
          }
        },
      }),
      query !== ''
        ? h('button', { type: 'button', className: 'ccm-search-clear', 'aria-label': t('btn.clear'), onClick: () => setQuery('') }, icon('close', 13))
        : null,
    ),
    wiki.index.exists
      ? h('button', { type: 'button', className: 'ccm-btn', onClick: () => open(WIKI_INDEX_FILE), title: WIKI_INDEX_FILE }, icon('book', 14), t('wiki.openIndex'))
      : null,
  );
  const healthChips = WIKI_HEALTH_KINDS.filter((value) => counts[value] > 0 || kind === value);
  const filters = healthChips.length === 0
    ? null
    : h(
        'div',
        { className: 'ccm-filters', role: 'group', 'aria-label': t('wiki.health') },
        healthChips.map((value) =>
          h(
            'button',
            {
              key: value,
              type: 'button',
              className: 'ccm-chip',
              'aria-pressed': kind === value ? 'true' : 'false',
              title: t('wiki.healthHint.' + value),
              onClick: () => setKind((current) => (current === value ? '' : value)),
            },
            t('wiki.health.' + value),
            h('span', { className: 'ccm-chip-n' }, String(counts[value])),
          ),
        ),
      );

  const groupLabel = (group) => (group.hub ? t('wiki.hubs') : group.name === '' ? t('wiki.other') : group.name);
  let list;
  if (groups.length === 0) {
    list = h('div', { className: 'ccm-card ccm-none' }, t('wiki.noMatch'));
  } else {
    list = h(
      'div',
      { className: 'ccm-card ccm-rows' },
      groups.map((group) => [
        h('div', { key: 'g:' + group.key, className: 'ccm-domain' }, groupLabel(group)),
        group.entries.map((entry) => {
          const links = wikiLinksOf(wiki, entry.file);
          const badges = health.get(entry.file) || [];
          return h(
            'button',
            {
              key: entry.file,
              type: 'button',
              className: 'ccm-row',
              'aria-current': entry.file === selected ? 'true' : undefined,
              onClick: () => open(entry.file),
              onKeyDown: rowKeyDown,
            },
            h('span', { className: 'ccm-dot', style: typeStyle('wiki') }),
            h(
              'span',
              { className: 'ccm-row-main' },
              h(
                'span',
                { className: 'ccm-row-name' },
                entry.hub ? h('span', { className: 'ccm-hubmark', title: t('wiki.hubHint') }, icon('pin', 11), t('wiki.hub')) : null,
                entry.name || entry.file,
              ),
              entry.description ? h('span', { className: 'ccm-row-desc' }, entry.description) : null,
              h(
                'span',
                { className: 'ccm-wmeta' },
                entry.category ? h('span', null, entry.category) : null,
                !entry.hub && isListedInIndex(wiki, entry.file) ? h('span', { title: t('wiki.inIndexHint') }, t('wiki.inIndex')) : null,
                h('span', null, t('wiki.links', { out: links.out.length, in: links.in.length })),
                h(VerifiedText, { date: entry.wikiVerified, wiki, t }),
              ),
            ),
            badges.length > 0
              ? h('span', { className: 'ccm-row-side' }, badges.map((badge) => h(HealthPill, { key: badge.kind, kind: badge.kind, detail: badge.detail, t })))
              : null,
          );
        }),
      ]),
    );
  }

  // ---- detail pane --------------------------------------------------------
  let detail = null;
  if (selected !== '') {
    const file = doc.file;
    const links = wikiLinksOf(wiki, selected);
    const linkList = (files) =>
      files.length === 0
        ? h('div', { className: 'ccm-help' }, t('wiki.none'))
        : h(
            'ul',
            { className: 'ccm-linklist' },
            files.map((name) => {
              const entry = allEntries.find((item) => item.file === name);
              return h(
                'li',
                { key: name },
                exists(name)
                  ? h('button', { type: 'button', className: 'ccm-link', onClick: () => go(name) }, (entry && entry.name) || name)
                  : h('span', { className: 'ccm-muted' }, name),
                ' ',
                h('span', { className: 'ccm-mono ccm-muted' }, name),
              );
            }),
          );
    const sources = selectedEntry ? selectedEntry.cited : [];
    let body;
    if (doc.phase === 'error') body = h('div', { className: 'ccm-inline-error' }, doc.error || t('detail.missing'));
    else if (!file) body = h('div', { className: 'ccm-md ccm-muted' }, t('detail.loading'));
    else {
      const linked = (slug) => resolveWikiLink(allEntries, slug, wiki.index.exists);
      body = file.body.trim() === ''
        ? h('div', { className: 'ccm-md ccm-muted' }, t('detail.emptyBody'))
        : h('div', { className: 'ccm-md' }, renderMarkdown(file.body, {
          onWikiLink: (slug) => {
            const target = linked(slug);
            if (target) go(target.file);
          },
          hasPage: (slug) => linked(slug) !== null,
        }));
    }

    detail = h(
      'section',
      { className: 'ccm-card ccm-detail' },
      h(
        'div',
        { className: 'ccm-detail-bar' },
        h('button', { type: 'button', className: 'ccm-btn ccm-btn-ghost ccm-btn-sm ccm-only-narrow', onClick: () => setSelected('') }, icon('back', 14), t('btn.back')),
        h('span', { className: 'ccm-spacer' }),
        readOnly || isIndex || !status.config.enabled || !status.config.autoMemoryEnabled
          ? null
          : h(
              'button',
              {
                type: 'button',
                className: 'ccm-btn ccm-btn-sm',
                disabled: !idle || doc.phase === 'error',
                onClick: reviseSelected,
              },
              icon('sparkle', 13),
              t('wiki.revise'),
            ),
        readOnly || isIndex || !status.config.dreamAllowDelete
          ? null
          : h(ConfirmButton, {
              small: true,
              tone: 'danger',
              className: 'ccm-btn-danger',
              icon: 'trash',
              label: t('btn.delete'),
              confirmLabel: t('btn.confirmDelete'),
              disabled: !idle || doc.phase === 'error',
              onConfirm: removeSelected,
              t,
            }),
        h(
          'button',
          { type: 'button', className: 'ccm-btn ccm-btn-ghost ccm-btn-sm ccm-icon-btn ccm-only-wide', 'aria-label': t('btn.close'), title: t('btn.close'), onClick: () => setSelected('') },
          icon('close', 15),
        ),
      ),
      h(
        'div',
        { className: 'ccm-detail-body' },
        h(
          'div',
          { className: 'ccm-detail-tags' },
          h('span', { className: 'ccm-tag', style: typeStyle('wiki') }, h('span', { className: 'ccm-dot' }), t('type.wiki')),
          selectedEntry && selectedEntry.hub ? h('span', { className: 'ccm-pill ccm-pill-accent' }, icon('pin', 11), t('wiki.hub')) : null,
          selectedEntry && selectedEntry.category ? h('span', { className: 'ccm-pill' }, selectedEntry.category) : null,
          (health.get(selected) || []).map((badge) => h(HealthPill, { key: badge.kind, kind: badge.kind, detail: badge.detail, t })),
        ),
        h('h2', { className: 'ccm-detail-name' }, selectedEntry ? selectedEntry.name || selected : selected),
        selectedEntry && selectedEntry.description ? h('p', { className: 'ccm-detail-desc' }, selectedEntry.description) : null,
        h('div', { className: 'ccm-trustline' }, icon('info', 14), h('div', { className: 'ccm-trustline-text' }, t(isIndex ? 'wiki.indexNote' : 'wiki.readonly'))),
        body,
        isIndex
          ? null
          : h(
              React.Fragment,
              null,
              h('div', { className: 'ccm-sub' }, h('h3', { className: 'ccm-sub-title' }, t('wiki.linksTo')), linkList(links.out)),
              h('div', { className: 'ccm-sub' }, h('h3', { className: 'ccm-sub-title' }, t('wiki.linkedFrom')), linkList(links.in)),
              h(
                'div',
                { className: 'ccm-sub' },
                h('h3', { className: 'ccm-sub-title' }, t('wiki.sources')),
                sources.length === 0
                  ? h('div', { className: 'ccm-help' }, t('wiki.noSources'))
                  : h(
                      'ul',
                      { className: 'ccm-linklist' },
                      sources.map((item) => {
                        const cite = parseCited(item);
                        if (cite.kind === 'session') {
                          return h('li', { key: item, title: cite.value },
                            t('wiki.session', { id: cite.id.slice(0, 8) }),
                            cite.seq === undefined ? null : ` #${cite.seq}`,
                          );
                        }
                        if (cite.kind === 'agent') return h('li', { key: item, title: cite.name }, t('wiki.agentNote', { name: cite.name }));
                        return h(
                          'li',
                          { key: item },
                          exists(cite.file)
                            ? h('button', { type: 'button', className: 'ccm-link ccm-mono', onClick: () => go(cite.file) }, cite.file)
                            : h('span', { className: 'ccm-mono ccm-muted' }, cite.file),
                        );
                      }),
                    ),
              ),
              h(
                'div',
                { className: 'ccm-meta' },
                h(VerifiedText, { date: selectedEntry ? selectedEntry.wikiVerified : '', wiki, t }),
                h('span', { className: 'ccm-mono' }, selected),
              ),
            ),
      ),
    );
  }

  return h(
    'div',
    { className: 'ccm-split' + (detail ? ' has-detail' : ''), onKeyDown },
    h(
      'div',
      { className: 'ccm-listpane' },
      summary,
      toolbar,
      filters,
      pages.length === 0
        ? h(EmptyState, { icon: 'book', title: t('wiki.emptyTitle'), text: t('wiki.emptyBody') })
        : list,
    ),
    detail,
  );
}
