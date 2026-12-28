// Shared by local catalog construction and the foreground merge. Only the
// rendered passage is sent to the model. Its source fields stay local.
import { scanSecrets } from './secrets.js';

export const CATALOG_LIMIT = 32;

export function reviewPassage(note, conditions, body, { compact = false, offset = 0, frontmatter } = {}) {
  const { env, not_env } = conditions ?? {};
  const scope = [env?.length && 'Use in: ' + env.join(', '),
    not_env?.length && 'Exclude: ' + not_env.join(', ')].filter(Boolean).join('. ');
  // A boundary may split a credential before its recognizable suffix.
  // Check original fields first, then check the assembled payload at send.
  if (scanSecrets([frontmatter?.name ?? note.name, frontmatter?.description ?? note.description,
    scope, body].join('\n')).matches.length) return { passage: '', quoteFields: [] };
  const name = note.name.slice(0, compact ? 80 : 200);
  const description = note.description.slice(0, compact ? 100 : 160);
  const heading = [name, description, scope].filter(Boolean).join('\n');
  const room = Math.min(compact ? 260 : 750, (compact ? 320 : 1000) - heading.length - 1);
  if (room <= 0) return { passage: '', quoteFields: [] };
  const start = Math.max(0, Math.min(body.length - room, offset - 200));
  const excerpt = body.slice(start, start + room);
  return {
    compact,
    passage: [heading, excerpt].filter(Boolean).join('\n'),
    quoteFields: [name, description, excerpt].filter(Boolean),
  };
}

// Prefer a first example of each topic to the next copy of a recurring
// template. Keep repeats as backfill and break ties by recency, then file.
export function selectCatalog(entries) {
  const ordered = [...entries].sort((a, b) => String(b.modified ?? '').localeCompare(String(a.modified ?? ''))
    || a.file.localeCompare(b.file));
  const counts = new Map();
  const rounds = [];
  for (const entry of ordered) {
    const topic = (entry.name + '\n' + entry.description).toLowerCase().replace(/\d+/gu, '#');
    const count = counts.get(topic) ?? 0;
    counts.set(topic, count + 1);
    if (count < CATALOG_LIMIT) (rounds[count] ??= []).push(entry);
  }
  const page = [];
  for (const round of rounds) {
    const available = CATALOG_LIMIT - page.length;
    if (!available) break;
    if (round.length <= available) {
      page.push(...round);
      continue;
    }
    // Keep recent notes and evenly sample the remaining history so that
    // an older topic still has a route into a zero-overlap review.
    const recent = Math.ceil(available / 2);
    const stride = (round.length - recent) / Math.max(1, available - recent);
    for (let i = 0; i < recent; i++) {
      page.push(round[i]);
      if (i < available - recent) page.push(round[recent + Math.floor((i + 0.5) * stride)]);
    }
  }
  return page;
}
