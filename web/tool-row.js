import { React, ViewBoundary, h } from './react.js';
import { notifyMemoryStatusChanged } from './chip-bus.js';
import { resolveT } from './slot-props.js';

/** Wire tool names rendered by the dedicated memory toolview row. */
export const MEMORY_TOOL_KEYS = Object.freeze([
  'memory_save',
  'memory_update',
  'memory_read',
  'memory_search',
]);

const WRITE_TOOLS = new Set(['memory_save', 'memory_update']);

const TOOL_ROW_CSS = `
.ccm-tool{margin:2px 0;font-size:12.5px;line-height:1.45;color:var(--dsw-alias-label-secondary,#575c63)}
.ccm-tool-head{display:flex;align-items:center;gap:6px;width:100%;min-width:0;padding:4px 8px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.ccm-tool-head:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06))}
.ccm-tool-head:focus-visible{outline:2px solid var(--dsw-alias-trajectory-accent,#3b82f6);outline-offset:1px}
.ccm-tool-head[data-static="1"]{cursor:default}
.ccm-tool-head[data-static="1"]:hover{background:transparent}
.ccm-tool-dot{flex:none;width:6px;height:6px;border-radius:99px;background:var(--dsw-alias-trajectory-accent,#3b82f6)}
.ccm-tool-dot[data-state="ok"]{background:var(--dsw-alias-state-success-primary,#22c55e)}
.ccm-tool-dot[data-state="error"]{background:var(--dsw-alias-state-error-primary,#dc2626)}
.ccm-tool-dot[data-state="pending"]{background:var(--dsw-alias-state-warn-primary,#f59e0b)}
.ccm-tool-title{flex:none;font-weight:600;color:var(--dsw-alias-label-primary,#0f1115)}
.ccm-tool-target{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary,#575c63)}
.ccm-tool-meta{flex:none;font-size:11.5px;color:var(--dsw-alias-label-tertiary,#8a8f96);white-space:nowrap}
.ccm-tool-badge{flex:none;padding:0 6px;border-radius:99px;font-size:11px;font-weight:600;line-height:18px;background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06));color:var(--dsw-alias-label-secondary,#575c63)}
.ccm-tool-badge[data-tone="error"]{color:var(--dsw-alias-state-error-primary,#dc2626);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 12%,transparent)}
.ccm-tool-caret{flex:none;margin-left:auto;color:var(--dsw-alias-label-tertiary,#8a8f96);transition:transform .15s}
.ccm-tool-head[aria-expanded="true"] .ccm-tool-caret{transform:rotate(90deg)}
.ccm-tool-body{margin:4px 0 2px 14px;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.07));background:var(--dsw-alias-card-fill,var(--dsw-alias-bg-layer-1,#fff))}
.ccm-tool-pre{margin:0;max-height:220px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:11.5px;line-height:1.55;color:var(--dsw-alias-label-secondary,#575c63)}
.ccm-tool-foot{display:flex;align-items:center;gap:8px;margin-top:6px;padding-top:6px;border-top:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.07))}
.ccm-tool-inspect{padding:2px 8px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,#575c63);font:inherit;font-size:11.5px;cursor:pointer}
.ccm-tool-inspect:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06))}
`;

function tryParseJson(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function readFromObject(obj, key) {
  if (!obj || typeof obj !== 'object') return undefined;
  if (typeof obj.string === 'function') {
    try {
      const value = obj.string(key);
      if (value !== undefined && value !== null) return value;
    } catch {
      /* ignore lazy reader error */
    }
  }
  if (typeof obj.get === 'function') {
    try {
      const value = obj.get(key);
      if (value !== undefined && value !== null) return value;
    } catch {
      /* ignore lazy reader error */
    }
  }
  if (Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined && obj[key] !== null) {
    return obj[key];
  }
  return undefined;
}

function extractRawStringField(raw, key) {
  if (typeof raw !== 'string' || raw === '') return undefined;
  const parsed = tryParseJson(raw);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed[key] !== undefined) {
    return parsed[key];
  }
  // Streaming partial JSON fallback (note: avoid backslash-star in client.js).
  const pattern = new RegExp('"' + key + '"\\s*:\\s*"([^"\\\\]*(?:\\\\.[^"\\\\]*)*)"');
  const match = pattern.exec(raw);
  if (!match) return undefined;
  try {
    return JSON.parse('"' + match[1] + '"');
  } catch {
    return match[1];
  }
}

function readArg(block, key) {
  if (!block || typeof block !== 'object') return undefined;
  const sources = [block.args, block.call?.args, block.call?.arguments, block.arguments];
  for (const source of sources) {
    if (typeof source === 'string') {
      const found = extractRawStringField(source, key);
      if (found !== undefined) return found;
    } else if (source && typeof source === 'object') {
      const found = readFromObject(source, key);
      if (found !== undefined) return found;
    }
  }
  if (typeof block.argsRaw === 'string') {
    return extractRawStringField(block.argsRaw, key);
  }
  if (block.argsRaw && typeof block.argsRaw === 'object') {
    return readFromObject(block.argsRaw, key);
  }
  return undefined;
}

function extractResultText(block) {
  if (!block || typeof block !== 'object') return '';
  if (typeof block.error === 'string' && block.error.trim() !== '') return block.error.trim();
  if (block.error && typeof block.error === 'object' && typeof block.error.message === 'string') {
    return block.error.message.trim();
  }
  const result = block.result;
  if (typeof result === 'string') return result.trim();
  if (Array.isArray(result)) {
    return result
      .map((item) => (typeof item === 'string' ? item : item && typeof item.text === 'string' ? item.text : ''))
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  if (result && typeof result === 'object') {
    if (typeof result.text === 'string') return result.text.trim();
    if (typeof result.output === 'string') return result.output.trim();
    if (typeof result.error === 'string' && result.error.trim() !== '') return result.error.trim();
    if (Array.isArray(result.content)) {
      return result.content
        .map((item) => (typeof item === 'string' ? item : item && typeof item.text === 'string' ? item.text : ''))
        .filter(Boolean)
        .join('\n')
        .trim();
    }
    try {
      return JSON.stringify(result, null, 2);
    } catch {
      return '';
    }
  }
  return '';
}

/**
 * Pure presentation model for one memory tool call across preparing/start/result.
 * @param {{toolName?:string, phase?:string, block?:object}} props
 * @param {(key:string, params?:object)=>string} t
 */
export function summarizeMemoryToolCall(props, t) {
  const block = props && typeof props.block === 'object' && props.block !== null ? props.block : {};
  const toolName = String(props?.toolName || block.name || '').trim();
  const phase = props?.phase === 'preparing' || props?.phase === 'start' || props?.phase === 'result'
    ? props.phase
    : (block.result !== undefined || block.error !== undefined ? 'result' : 'start');

  const file = String(readArg(block, 'file') ?? '').trim();
  const name = String(readArg(block, 'name') ?? '').trim();
  const query = String(readArg(block, 'query') ?? '').trim();
  const scope = String(readArg(block, 'scope') ?? '').trim();
  const type = String(readArg(block, 'type') ?? '').trim();
  const remove = readArg(block, 'delete') === true;

  const resultText = phase === 'result' ? extractResultText(block) : '';
  const parsedResult = phase === 'result' ? tryParseJson(resultText) : null;
  const resultObj = parsedResult && typeof parsedResult === 'object' && !Array.isArray(parsedResult)
    ? parsedResult
    : (block.result && typeof block.result === 'object' && !Array.isArray(block.result) ? block.result : null);

  const isError = Boolean(
    block.isError === true
    || block.state === 'error'
    || block.error
    || resultObj?.ok === false
    || resultObj?.isError === true,
  );

  const settledFile = typeof resultObj?.file === 'string' && resultObj.file.trim() !== ''
    ? resultObj.file.trim()
    : file;

  let titleKey = 'tool.read';
  let target = settledFile || name;
  let meta = '';

  if (toolName === 'memory_save') {
    titleKey = 'tool.save';
    target = settledFile || name;
    if (type) meta = type;
  } else if (toolName === 'memory_update') {
    titleKey = remove ? 'tool.delete' : 'tool.update';
    target = settledFile || name;
  } else if (toolName === 'memory_search') {
    const history = readArg(block, 'history') === true || typeof resultObj?.history === 'string';
    titleKey = history ? 'tool.searchHistory' : 'tool.search';
    target = query;
    const count = Array.isArray(resultObj?.items)
      ? resultObj.items.length
      : (Number.isFinite(Number(resultObj?.total)) ? Number(resultObj.total) : null);
    if (history && resultObj?.history === '') {
      meta = t('tool.matches', { n: 0 });
    } else if (phase === 'result' && count !== null) {
      meta = t('tool.matches', { n: count });
    }
  } else if (toolName === 'memory_read') {
    const evidence = resultObj?.evidence;
    target = settledFile || evidence?.reference || 'MEMORY.md';
    if (/#\d+$/.test(target)) {
      titleKey = 'tool.readEvidence';
      if (Number.isInteger(evidence?.exitCode)) meta = t('tool.exitCode', { code: evidence.exitCode });
    } else if (target.startsWith('wiki_')) {
      titleKey = 'tool.readWiki';
    }
  }

  if (scope === 'user' && target && !target.startsWith('user/')) {
    target = 'user/' + target;
  }

  const state = phase !== 'result' ? 'pending' : (isError ? 'error' : 'ok');
  const title = t(titleKey);
  const badge = phase === 'result'
    ? (isError ? t('tool.failed') : '')
    : t('tool.running');

  return {
    toolName,
    phase,
    state,
    title,
    target,
    meta,
    badge,
    isError,
    detail: resultText,
    expandable: phase === 'result' && resultText !== '',
  };
}

export function MemoryToolRowReady(props) {
  return h(ViewBoundary, { key: props.callId || props.toolName }, h(MemoryToolRow, props));
}

function MemoryToolRow(props) {
  const t = resolveT(props);
  const summary = summarizeMemoryToolCall(props, t);
  const [open, setOpen] = React.useState(false);

  React.useEffect(() => {
    if (summary.phase === 'result' && !summary.isError && WRITE_TOOLS.has(summary.toolName)) {
      notifyMemoryStatusChanged();
    }
  }, [props.callId, summary.phase, summary.isError, summary.toolName]);

  const canInspect = typeof props.inspect === 'function';
  const headProps = {
    type: 'button',
    className: 'ccm-tool-head',
    'data-static': summary.expandable ? '0' : '1',
    'aria-expanded': summary.expandable ? (open ? 'true' : 'false') : undefined,
    onClick: summary.expandable ? () => setOpen((current) => !current) : undefined,
  };

  return h(
    'div',
    {
      className: 'ccm-tool',
      'data-cc-memory-tool': summary.toolName || 'memory',
      'data-phase': summary.phase,
    },
    h('style', null, TOOL_ROW_CSS),
    h(
      'button',
      headProps,
      h('span', { className: 'ccm-tool-dot', 'data-state': summary.state }),
      h('span', { className: 'ccm-tool-title' }, summary.title),
      summary.target ? h('span', { className: 'ccm-tool-target' }, summary.target) : null,
      summary.meta ? h('span', { className: 'ccm-tool-meta' }, summary.meta) : null,
      summary.badge
        ? h('span', { className: 'ccm-tool-badge', 'data-tone': summary.isError ? 'error' : 'neutral' }, summary.badge)
        : null,
      summary.expandable ? h('span', { className: 'ccm-tool-caret', 'aria-hidden': 'true' }, '›') : null,
    ),
    summary.expandable && open
      ? h(
          'div',
          { className: 'ccm-tool-body' },
          h('pre', { className: 'ccm-tool-pre' }, summary.detail),
          canInspect
            ? h(
                'div',
                { className: 'ccm-tool-foot' },
                h(
                  'button',
                  { type: 'button', className: 'ccm-tool-inspect', onClick: () => props.inspect() },
                  t('tool.inspect'),
                ),
              )
            : null,
        )
      : null,
  );
}
