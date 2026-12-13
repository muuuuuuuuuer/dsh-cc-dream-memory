/** Common response shaping, scope checks and errors for panel and command handlers. */

export function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function evidenceForFile(evidence, file) {
  return (Array.isArray(evidence) ? evidence : [])
    .filter((item) => item?.file === file && (typeof item.sessionId === 'string' || typeof item.memoryFile === 'string'))
    .slice(0, 100)
    .map(({ memoryFile, sessionId, seq, quote, source, verified, claims, eventType, role }) => ({
      ...(typeof memoryFile === 'string' ? { memoryFile } : { sessionId, seq, eventType, role }),
      file, quote, source, verified: verified === true,
      claims: Array.isArray(claims) ? claims.filter((claim) => typeof claim === 'string') : [],
    }));
}

export function pick(source, fields) {
  const out = {};
  for (const field of fields) out[field] = source?.[field];
  return out;
}

/** Convert any result into lossless JSON. */
export function lossless(value) {
  try {
    const text = JSON.stringify(value ?? null);
    return text === undefined ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

export function requireStore(pctx) {
  const store = pctx?.store;
  if (!store || typeof store !== 'object') {
    throw coded('no-project', 'the memory store is unavailable for this project');
  }
  return store;
}

export async function panelFile(rt, pctx, ref = '') {
  if (!ref.startsWith('user/')) return { target: pctx, file: ref, prefix: '' };
  const user = await rt.userContext?.(pctx);
  if (!user) throw coded('invalid-scope', 'the global user memory layer is unavailable');
  const file = ref.slice('user/'.length);
  if (!file) throw coded('invalid-file', 'a memory file name is required');
  return { target: user, file, prefix: 'user/' };
}
