/**
 * Silent HTTP API for the Memory Web UI.
 *
 * The client view must not execute slash commands for every refresh: command
 * runs are appended to the session log and the Trajectory view renders each one
 * as a `memory · …` row. This module exposes the same operations over a
 * loopback HTTP route authenticated with a random token that is persisted in
 * `<memoryRoot>/.api-token` (mode 0600) and reused across restarts, so an open
 * page keeps working after the host restarts; a new token is generated only
 * when the file is missing or malformed (and is per-process if it cannot be
 * written). The page gets the token from `GET /api/cc-memory/bridge` (loopback
 * only). Nothing here
 * writes session events.
 *
 * All project-facing reads and mutations go through `src/status.js` so the HTTP
 * and slash commands share the same project operations.
 */
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import path from 'node:path';
import { BAD_REQUEST_CODES, DEFAULT_LOG_LINES, createStatusService, readTail } from './status.js';

/** URL prefix served to the browser. */
export const API_PREFIX = '/api/cc-memory';
/** Body limit accepted by the JSON endpoints. */
const MAX_BODY_BYTES = 256 * 1024;

/** Convert any result into lossless JSON before sending it. */
function lossless(value) {
  try {
    const text = JSON.stringify(value ?? null);
    return text === undefined ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

/** Constant-time string comparison. */
function sameToken(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/** Loopback-only carrier addresses. */
function isLoopbackAddress(address) {
  if (typeof address !== 'string' || address === '') return false;
  const value = address.toLowerCase();
  if (value === '::1' || value === '::ffff:127.0.0.1') return true;
  return value.startsWith('127.');
}

/**
 * Trust only explicit loopback HTTP authorities, never DNS or proxy headers.
 * URL parsing alone would accept userinfo and normalize ambiguous IP forms.
 */
function hasLoopbackHost(req) {
  const host = req.headers?.host;
  if (typeof host !== 'string') return false;
  const authority = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::([0-9]{1,5}))?$/i.exec(host);
  if (!authority) return false;
  if (authority[1] !== undefined && (Number(authority[1]) < 1 || Number(authority[1]) > 65535)) return false;
  // Node can retain just the first Host in `headers`; inspect the wire fields
  // as well so duplicate authorities cannot pass through that normalization.
  if (Array.isArray(req.rawHeaders)) {
    let hostCount = 0;
    for (let index = 0; index < req.rawHeaders.length; index += 2) {
      if (String(req.rawHeaders[index]).toLowerCase() === 'host') hostCount += 1;
    }
    if (hostCount !== 1) return false;
  }
  return true;
}

/** Reject cross-origin mutations; require exact host:port (or matching loopback port) and deny Origin: null / cross-site fetches. */
function isSameOriginRequest(req) {
  const secFetchSite = String(req.headers?.['sec-fetch-site'] ?? '').toLowerCase();
  if (secFetchSite === 'cross-site') return false;
  const origin = req.headers?.origin;
  if (origin === 'null') return false;
  if (typeof origin !== 'string' || origin === '') return true;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = req.headers?.host;
  const loopbackHosts = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);
  if (typeof host === 'string' && host !== '') {
    if (parsed.host.toLowerCase() === host.toLowerCase()) return true;
    // Allow loopback alias (e.g., localhost:<port> -> 127.0.0.1:<port>) only on the SAME port.
    let hostUrl;
    try {
      hostUrl = new URL(`http://${host}`);
    } catch {
      return false;
    }
    const defaultPort = (u) => u.port || (u.protocol === 'https:' ? '443' : '80');
    return loopbackHosts.has(parsed.hostname.toLowerCase())
      && loopbackHosts.has(hostUrl.hostname.toLowerCase())
      && defaultPort(parsed) === defaultPort(hostUrl);
  }
  return loopbackHosts.has(parsed.hostname.toLowerCase());
}

/** Stable per-profile API token: survives plugin reloads (open pages keep working). */
function loadOrCreateApiToken(file) {
  try {
    if (file !== '') {
      const existing = fsSync.readFileSync(file, 'utf8').trim();
      if (/^[A-Za-z0-9_-]{24,}$/.test(existing)) return existing;
    }
  } catch {
    /* missing token file: create below */
  }
  const token = crypto.randomBytes(24).toString('base64url');
  try {
    if (file !== '') {
      fsSync.mkdirSync(path.dirname(file), { recursive: true });
      fsSync.writeFileSync(file, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
    }
  } catch {
    /* a non-writable token file only means the token is per-process */
  }
  return token;
}

function sendJson(res, status, payload, headers = {}) {
  const body = JSON.stringify(lossless(payload));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

/** Read a small JSON request body with a hard size limit. */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        chunks.length = 0;
        req.pause?.();
        reject(Object.assign(new Error('request body too large'), { code: 'BODY_TOO_LARGE' }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (raw === '') return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(Object.assign(new Error('request body must be a JSON object'), { code: 'BAD_BODY' }));
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('request body is not valid JSON'), { code: 'BAD_BODY' }));
      }
    });
    req.on('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

/**
 * Create the request handler. Exported separately so tests can call it with
 * fake `req`/`res` objects and a known token.
 * @param {{runtime:object, token:string}} options
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>}
 */
export function createHttpHandler({ runtime, token }) {
  const service = createStatusService(runtime);

  /**
   * Resolve one project context for the request.
   *
   * An explicit session id that this process cannot map is a hard error: a
   * stale page must never be served by, or write into, whichever project
   * happens to be loaded. Only a request that names no session may fall back
   * to the single loaded project.
   */
  async function resolveProject(sessionId) {
    const explicit = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (explicit !== '') {
      const projectContext = await runtime.forSessionId(explicit);
      if (projectContext) return projectContext;
      if (await runtime.isDreamSession(explicit)) {
        throw Object.assign(new Error('a Dream task session has no memory of its own'), { code: 'dream-task-session' });
      }
      throw Object.assign(new Error(`session ${explicit} is not loaded in this process`), {
        code: 'UNKNOWN_SESSION',
      });
    }
    const projects = runtime.projects();
    if (projects.length === 1) return projects[0];
    return undefined;
  }

  /** Send a coded service error, mapping caller mistakes to HTTP 400. */
  function sendCoded(res, error, fallbackCode) {
    const code = typeof error?.code === 'string' && error.code !== '' ? error.code : fallbackCode;
    const status = BAD_REQUEST_CODES.includes(code) ? 400 : 200;
    return sendJson(res, status, {
      ok: false,
      error: code,
      message: String(error?.message ?? error),
    });
  }

  /** Resolve the project for one dream action; shared by every dream route. */
  async function dreamContext(res, body, action = '') {
    const resolved = await resolveProject(body?.sessionId);
    const projectContext = resolved?.agentMemory === true && resolved.baseProjectContext ? resolved.baseProjectContext : resolved;
    if (!projectContext) {
      sendJson(res, 400, { ok: false, error: 'no-project' });
      return undefined;
    }
    if (!runtime.effectiveEnabled()) {
      sendJson(res, 200, { ok: false, error: 'plugin-disabled', message: 'memory is disabled; enable it first' });
      return undefined;
    }
    const startsRun = ['start', 'run', 'resume', 'estimate'].includes(String(action).toLowerCase());
    if (runtime.config.autoMemoryEnabled === false && startsRun) {
      sendJson(res, 200, { ok: false, error: 'auto-memory-disabled', message: 'auto memory is off; enable it in the Memory panel (Settings) or plugin config' });
      return undefined;
    }
    return projectContext;
  }

  async function handleAction(res, action, body) {
    const projectContext = await dreamContext(res, body, action);
    if (!projectContext) return;
    if (['switch', 'discard', 'resume'].includes(String(action).toLowerCase())
      && (typeof body.runId !== 'string' || !body.runId.trim())) {
      return sendJson(res, 400, { ok: false, error: 'missing-run-id', message: 'Open the current Dream before reviewing it.' });
    }
    let response;
    try {
      response = await service.dream(projectContext, {
        agent: projectContext.agent,
        sessionId: body.sessionId,
        action,
        runId: typeof body.runId === 'string' ? body.runId : '',
        focus: body.focus,
        noSessions: body.noSessions === true,
        reject: Array.isArray(body.reject) ? body.reject : [],
        defer: Array.isArray(body.defer) ? body.defer : [],
        confirm: Array.isArray(body.confirm) ? body.confirm : [],
        trigger: 'manual',
        reason: 'web ui',
      });
    } catch (error) {
      return sendCoded(res, error, 'dream-failed');
    }
    return sendJson(res, 200, response);
  }

  return async function handle(req, res) {
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      return sendJson(res, 400, { ok: false, error: 'bad-url' });
    }
    if (!url.pathname.startsWith(`${API_PREFIX}/`)) {
      return sendJson(res, 404, { ok: false, error: 'not-found' });
    }
    if (!hasLoopbackHost(req)) {
      return sendJson(res, 403, {
        ok: false,
        error: 'bad-host',
        message: 'the memory API requires a loopback Host authority',
      });
    }
    const remoteAddress = req.socket?.remoteAddress;
    // Token handout: the only way the page learns {base, token}. It works for a
    // page of any age (desktop boot caches index rows; a page can be older than
    // a plugin reload). The explicit Host check above prevents DNS rebinding from
    // exposing the token even when a hostile hostname resolves to loopback, and
    // remote peers are refused here and on every data call.
    if (url.pathname === `${API_PREFIX}/bridge`) {
      if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
        return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      }
      if (remoteAddress !== undefined && !isLoopbackAddress(remoteAddress)) {
        return sendJson(res, 403, { ok: false, error: 'forbidden' });
      }
      if (!isSameOriginRequest(req)) {
        return sendJson(res, 403, { ok: false, error: 'bad-origin', message: 'cross-origin bridge requests are not allowed' });
      }
      return sendJson(res, 200, { ok: true, base: API_PREFIX, token });
    }
    const provided = req.headers?.['x-cc-memory-token'];
    if (!sameToken(typeof provided === 'string' ? provided : '', token)) {
      return sendJson(res, 401, { ok: false, error: 'unauthorized' });
    }
    const route = url.pathname.slice(API_PREFIX.length);
    const method = (req.method ?? 'GET').toUpperCase();
    if (remoteAddress !== undefined && !isLoopbackAddress(remoteAddress)) {
      return sendJson(res, 403, {
        ok: false,
        error: 'loopback-only',
        message: 'the memory API only accepts loopback connections',
      });
    }
    if (method !== 'GET' && method !== 'HEAD' && !isSameOriginRequest(req)) {
      return sendJson(res, 403, {
        ok: false,
        error: 'bad-origin',
        message: 'cross-origin writes to the memory API are not allowed',
      });
    }
    // Master switch: only status and toggle stay reachable when the plugin is
    // disabled, so the UI can always re-enable it.
    if (!runtime.effectiveEnabled() && !(route === '/status' && method === 'GET')) {
      const isToggle = route === '/toggle' && method === 'POST';
      if (!isToggle) {
        return sendJson(res, 200, {
          ok: false,
          error: 'plugin-disabled',
          message: 'memory is disabled; enable it first',
        });
      }
    }
    try {
      if (route === '/status' && method === 'GET') {
        const view = url.searchParams.get('view');
        if (view === 'global') {
          return sendJson(res, 200, service.globalStatus());
        }
        const sessionId = url.searchParams.get('sessionId') ?? undefined;
        const projectContext = await resolveProject(sessionId);
        if (!projectContext) return sendJson(res, 400, { ok: false, error: 'no-project' });
        if (view === 'chip') {
          return sendJson(res, 200, await service.chipStatus(projectContext));
        }
        if (view === 'dream-coverage') {
          return sendJson(res, 200, { ok: true, dreamTasks: await runtime.dreamCoverage(projectContext) });
        }
        return sendJson(
          res,
          200,
          await service.status(projectContext, { sessionId, includeDreamCoverage: view !== 'panel' }),
        );
      }
      if (route === '/rules' && method === 'GET') {
        const projectContext = await resolveProject(url.searchParams.get('sessionId') ?? undefined);
        if (!projectContext) return sendJson(res, 400, { ok: false, error: 'no-project' });
        return sendJson(res, 200, { ok: true, rules: service.rules(projectContext) });
      }
      if (route === '/log' && method === 'GET') {
        const projectContext = await resolveProject(url.searchParams.get('sessionId') ?? undefined);
        if (!projectContext) return sendJson(res, 400, { ok: false, error: 'no-project' });
        const lines = Number(url.searchParams.get('lines')) || DEFAULT_LOG_LINES;
        const tail = await readTail(projectContext.paths.changelogFile, lines);
        return sendJson(res, 200, { ok: true, tail });
      }
      if (route === '/file' && method === 'GET') {
        const projectContext = await resolveProject(url.searchParams.get('sessionId') ?? undefined);
        if (!projectContext) return sendJson(res, 400, { ok: false, error: 'no-project' });
        const file = url.searchParams.get('file') ?? '';
        try {
          return sendJson(res, 200, { ok: true, ...(await service.file(projectContext, file)) });
        } catch (error) {
          return sendJson(res, 200, {
            ok: false,
            error: typeof error?.code === 'string' ? error.code : 'READ_FAILED',
            message: String(error?.message ?? error),
          });
        }
      }
      if (route === '/file' && method === 'POST') {
        const body = await readBody(req);
        const projectContext = await resolveProject(body.sessionId);
        if (!projectContext) return sendJson(res, 400, { ok: false, error: 'no-project' });
        try {
          return sendJson(res, 200, await service.writeFile(projectContext, body));
        } catch (error) {
          return sendCoded(res, error, 'write-failed');
        }
      }
      if (route === '/merge' && method === 'POST') {
        const body = await readBody(req);
        const projectContext = await resolveProject(body.sessionId);
        if (!projectContext) return sendJson(res, 400, { ok: false, error: 'no-project' });
        try {
          return sendJson(res, 200, await service.mergeFiles(projectContext, body));
        } catch (error) {
          return sendCoded(res, error, 'merge-failed');
        }
      }
      if (route === '/file-history' && method === 'GET') {
        const projectContext = await resolveProject(url.searchParams.get('sessionId') ?? undefined);
        if (!projectContext) return sendJson(res, 400, { ok: false, error: 'no-project' });
        try {
          const result = await service.fileHistory(projectContext, url.searchParams.get('file') ?? '');
          return sendJson(res, 200, result);
        } catch (error) {
          return sendCoded(res, error, 'history-failed');
        }
      }
      if (route === '/search' && method === 'GET') {
        const projectContext = await resolveProject(url.searchParams.get('sessionId') ?? undefined);
        if (!projectContext) return sendJson(res, 400, { ok: false, error: 'no-project' });
        try {
          const result = await service.search(projectContext, {
            query: url.searchParams.get('q') ?? '',
            scope: url.searchParams.get('scope') ?? undefined,
            limit: url.searchParams.get('limit') ?? undefined,
            offset: url.searchParams.get('offset') ?? undefined,
            type: url.searchParams.get('type') ?? undefined,
            history: url.searchParams.get('history') === '1' || url.searchParams.get('history') === 'true',
          });
          return sendJson(res, 200, { ok: true, items: result.items, total: result.total });
        } catch (error) {
          return sendCoded(res, error, 'search-failed');
        }
      }
      if (route === '/dream-diff' && method === 'GET') {
        const query = url.searchParams;
        const resolved = await resolveProject(query.get('sessionId') ?? undefined);
        const project = resolved?.agentMemory === true && resolved.baseProjectContext ? resolved.baseProjectContext : resolved;
        if (!project) return sendJson(res, 400, { ok: false, error: 'no-project' });
        try {
          const diff = await service.dreamDiff(project, query.get('runId'), query.get('file'));
          return sendJson(res, 200, { ok: true, ...diff });
        } catch (error) {
          return sendCoded(res, error, 'dream-diff-failed');
        }
      }
      if (route === '/dream-history' && method === 'GET') {
        const resolved = await resolveProject(url.searchParams.get('sessionId') ?? undefined);
        const projectContext = resolved?.agentMemory === true && resolved.baseProjectContext ? resolved.baseProjectContext : resolved;
        if (!projectContext) return sendJson(res, 400, { ok: false, error: 'no-project' });
        const result = await service.dreamHistory(projectContext);
        return sendJson(res, 200, { ok: true, items: result.items });
      }
      if (route === '/import' && method === 'POST') {
        const body = await readBody(req);
        const projectContext = await resolveProject(body.sessionId);
        if (!projectContext) return sendJson(res, 400, { ok: false, error: 'no-project' });
        try {
          return sendJson(res, 200, await service.importMemory(projectContext, body));
        } catch (error) {
          return sendCoded(res, error, 'import-failed');
        }
      }
      if (route === '/export' && method === 'POST') {
        const body = await readBody(req);
        const projectContext = await resolveProject(body.sessionId);
        if (!projectContext) return sendJson(res, 400, { ok: false, error: 'no-project' });
        try {
          return sendJson(res, 200, await service.exportMemory(projectContext, body));
        } catch (error) {
          return sendCoded(res, error, 'export-failed');
        }
      }
      if (route === '/toggle' && method === 'POST') {
        const body = await readBody(req);
        try {
          const { overrides, config } = await service.toggle(runtime, body);
          return sendJson(res, 200, { ok: true, overrides, config });
        } catch (error) {
          return sendCoded(res, error, 'no-toggle-field');
        }
      }
      if (route === '/dream-models' && method === 'GET') {
        const provider = url.searchParams.get('provider');
        const model = url.searchParams.get('model');
        try {
          if (provider !== null || model !== null) {
            return sendJson(res, 200, { ok: true, efforts: await service.dreamEfforts(provider, model) });
          }
          return sendJson(res, 200, { ok: true, models: await service.dreamModels() });
        } catch (error) {
          return sendCoded(res, error, 'dream-models-unavailable');
        }
      }
      if (route === '/dream-models' && method === 'POST') {
        const body = await readBody(req);
        try {
          return sendJson(res, 200, { ok: true, config: await service.saveDreamModel(body) });
        } catch (error) {
          return sendCoded(res, error, 'save-dream-model-failed');
        }
      }
      if (route === '/rules' && method === 'POST') {
        const body = await readBody(req);
        const projectContext = await resolveProject(body.sessionId);
        if (!projectContext) return sendJson(res, 400, { ok: false, error: 'no-project' });
        const scope = body.scope === 'global' ? 'global' : 'project';
        try {
          const rules = await service.saveRules(projectContext, scope, body.text, { source: 'api' });
          return sendJson(res, 200, { ok: true, rules });
        } catch (error) {
          return sendJson(res, 200, {
            ok: false,
            error: typeof error?.code === 'string' ? error.code : 'RULES_SAVE_FAILED',
            message: String(error?.message ?? error),
          });
        }
      }
      if (route === '/delete' && method === 'POST') {
        const body = await readBody(req);
        const projectContext = await resolveProject(body.sessionId);
        if (!projectContext) return sendJson(res, 400, { ok: false, error: 'no-project' });
        try {
          const result = await service.deleteFile(projectContext, body.file);
          return sendJson(res, 200, { ok: true, ...result });
        } catch (error) {
          return sendCoded(res, error, 'DELETE_FAILED');
        }
      }
      if (route === '/backups' && method === 'GET') {
        const resolved = await resolveProject(url.searchParams.get('sessionId') ?? undefined);
        const projectContext = resolved?.agentMemory === true && resolved.baseProjectContext ? resolved.baseProjectContext : resolved;
        if (!projectContext) return sendJson(res, 400, { ok: false, error: 'no-project' });
        const result = await service.backups(projectContext);
        return sendJson(res, 200, { ok: true, items: result.items });
      }
      if (route === '/trash' && method === 'GET') {
        const projectContext = await resolveProject(url.searchParams.get('sessionId') ?? undefined);
        if (!projectContext) return sendJson(res, 400, { ok: false, error: 'no-project' });
        const result = await service.trash(projectContext);
        return sendJson(res, 200, { ok: true, items: result.items });
      }
      if (route === '/metrics' && method === 'GET') {
        const projectContext = await resolveProject(url.searchParams.get('sessionId') ?? undefined);
        if (!projectContext) return sendJson(res, 400, { ok: false, error: 'no-project' });
        const report = await service.metricsReport(projectContext);
        return sendJson(res, 200, {
          ok: true,
          metrics: report.metrics,
          summary: report.summary,
        });
      }
      if (route === '/restore' && method === 'POST') {
        const body = await readBody(req);
        const resolved = await resolveProject(body.sessionId);
        const projectContext = body.kind === 'backup' && resolved?.agentMemory === true && resolved.baseProjectContext
          ? resolved.baseProjectContext : resolved;
        if (!projectContext) return sendJson(res, 400, { ok: false, error: 'no-project' });
        try {
          const result = await service.restore(projectContext, {
            kind: body.kind,
            id: body.id,
            file: body.file,
          });
          return sendJson(res, 200, {
            ok: true,
            restored: result.restored,
            reconciled: result.reconciled,
          });
        } catch (error) {
          return sendCoded(res, error, 'restore-failed');
        }
      }
      if (route === '/recall-dismiss' && method === 'POST') {
        const body = await readBody(req);
        const projectContext = await resolveProject(body.sessionId);
        if (!projectContext) return sendJson(res, 400, { ok: false, error: 'no-project' });
        try {
          return sendJson(res, 200, await service.dismissRecall(projectContext, body));
        } catch (error) {
          return sendCoded(res, error, 'dismiss-failed');
        }
      }
      if (route === '/session-flags' && method === 'POST') {
        const body = await readBody(req);
        const projectContext = await resolveProject(body.sessionId);
        if (!projectContext) return sendJson(res, 400, { ok: false, error: 'no-project' });
        try {
          return sendJson(res, 200, await service.setSessionFlag(projectContext, body));
        } catch (error) {
          return sendCoded(res, error, 'session-flag-failed');
        }
      }
      if (route === '/dream' && method === 'POST') {
        const body = await readBody(req);
        return handleAction(res, body.action, body);
      }
      return sendJson(res, 404, { ok: false, error: 'not-found' });
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : '';
      if (code === 'BAD_BODY') {
        return sendJson(res, 400, { ok: false, error: 'bad-body', message: String(error?.message ?? 'invalid JSON body') });
      }
      if (code === 'BODY_TOO_LARGE') {
        return sendJson(res, 413, { ok: false, error: 'body-too-large', message: 'request body exceeds 256 KiB' }, { connection: 'close' });
      }
      if (code === 'UNKNOWN_SESSION') {
        return sendJson(res, 400, {
          ok: false,
          error: 'unknown-session',
          message: 'the request names a session that is not loaded; reopen the project and try again',
        });
      }
      return sendJson(res, 500, {
        ok: false,
        error: code !== '' ? code : 'internal',
        message: String(error?.message ?? error),
      });
    }
  };
}

/**
 * Register the silent HTTP API on the Host web server (no-op without one).
 * The Host starts webServer asynchronously, often after this plugin, so a
 * lookup at load time can miss it. Injecting it registers whenever it is up.
 * @returns {() => void} disposer.
 */
export function registerHttpApi(ctx, runtime) {
  const fiber = ctx.inject(['webServer'], (webCtx) => {
    const dispose = mountHttpApi(webCtx.get('webServer'), runtime);
    webCtx.effect(() => dispose, 'cc-memory: http api');
  });
  return () => fiber?.dispose?.();
}

function mountHttpApi(server, runtime) {
  const token = loadOrCreateApiToken(path.join(path.dirname(runtime.overrideFile), '.api-token'));
  const handler = createHttpHandler({ runtime, token });
  const disposers = [];
  disposers.push(
    server.register({
      kind: 'prefix',
      // No trailing slash: webServer prefix matching compares
      // `pathname.startsWith(prefix + '/')`, so a trailing-slash prefix
      // (`/api/cc-memory/`) never matches `/api/cc-memory/status`.
      path: API_PREFIX,
      handler: (req, res) => {
        Promise.resolve(handler(req, res)).catch((error) => {
          // eslint-disable-next-line no-console
          console.warn('[cc-memory] http handler failed:', error?.message ?? error);
          try {
            sendJson(res, 500, { ok: false, error: 'internal' });
          } catch {
            /* response may already be closed */
          }
        });
      },
    }),
  );
  return function dispose() {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose();
      } catch {
        /* best effort */
      }
    }
  };
}
