/** Source locations stored in a Wiki page's existing cited list. */
export function parseWikiCitation(item) {
  const value = String(item ?? '').trim();
  const session = /^session:(.+?)(?:#(\d+))?$/u.exec(value);
  if (session) return { kind: 'session', id: session[1], ...(session[2] === undefined ? {} : { seq: Number(session[2]) }), value };
  const agent = /^agent:(.+)$/u.exec(value);
  if (agent) return { kind: 'agent', name: agent[1], value };
  const correctedNote = /^(.+\.md)#([a-f0-9-]{36})$/u.exec(value);
  return correctedNote
    ? { kind: 'note', file: correctedNote[1], correction: correctedNote[2], value }
    : { kind: 'note', file: value, value };
}
