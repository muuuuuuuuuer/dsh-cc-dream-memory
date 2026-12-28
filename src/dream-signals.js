import { physicalToolResults } from './tool-results.js';
import { scanSecrets } from './secrets.js';

const MAX_SIGNALS = 6;
const MAX_COMMAND_CHARS = 120;
const MAX_SNIPPET_CHARS = 140;
const ERROR_LINE_RE = /\b(?:error|fail(?:ed|ure)?|exception|enoent|eacces|eperm|denied|invalid|cannot|assert(?:ion)?|traceback|syntaxerror|typeerror|referenceerror|not found|exit code)\b/iu;

const safe = (text) => typeof text === 'string' && text !== '' && scanSecrets(text).matches.length === 0;

function compact(text, max) {
  const clean = String(text ?? '').replace(/\s+/gu, ' ').trim();
  if (!clean) return '';
  return clean.length <= max ? clean : clean.slice(0, max - 1) + '…';
}

function commandLead(command) {
  const clean = compact(command, MAX_COMMAND_CHARS);
  if (!clean) return '';
  const first = clean.split(' ', 1)[0].toLowerCase();
  return first.replace(/^.*[\\/]/u, '');
}

function errorSnippet(rawOutput) {
  const lines = String(rawOutput ?? '').split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return '';
  const candidate = lines.find((line) => ERROR_LINE_RE.test(line)) ?? lines[0];
  const short = compact(candidate, MAX_SNIPPET_CHARS);
  return safe(short) ? short : '';
}

function safeCommand(item) {
  const label = compact(item.command || item.name || '', MAX_COMMAND_CHARS);
  return safe(label) ? label : '';
}

// Deterministic, zero-LLM pre-extraction of implicit foreground pitfalls
// (`failed -> succeeded` recovery pairs and unresolved repeated failures)
// from authorized, unreviewed session tool receipts.
export function extractPitfallSignals(sessions, { maxSignals = MAX_SIGNALS } = {}) {
  const list = Array.isArray(sessions) ? sessions : [];
  const signals = [];
  for (const entry of list) {
    const sessionId = typeof entry?.sessionId === 'string' ? entry.sessionId : '';
    const events = Array.isArray(entry?.events) ? entry.events : [];
    if (!sessionId || !events.length) continue;
    const results = physicalToolResults(events);
    if (!results.length) continue;

    const pendingFailures = [];
    const unresolvedCounts = new Map();
    const seenKeys = new Set();

    for (const run of results) {
      const cmd = safeCommand(run);
      if (!cmd) continue;
      if (run.failed) {
        const failKey = `${cmd}|${run.exitCode ?? 'err'}`;
        pendingFailures.push({ run, cmd, lead: commandLead(run.command), key: failKey });
        const prev = unresolvedCounts.get(failKey);
        if (prev) {
          prev.count += 1;
          prev.last = run;
        } else {
          unresolvedCounts.set(failKey, { count: 1, cmd, first: run, last: run });
        }
        continue;
      }
      if (run.exitCode !== 0 || pendingFailures.length === 0) continue;

      const okLead = commandLead(run.command);
      let matchedIndex = -1;
      for (let i = pendingFailures.length - 1; i >= 0; i -= 1) {
        const candidate = pendingFailures[i];
        if ((okLead && candidate.lead === okLead) || (run.name && candidate.run.name === run.name)) {
          matchedIndex = i;
          break;
        }
      }
      const chosen = matchedIndex >= 0 ? pendingFailures[matchedIndex] : pendingFailures[pendingFailures.length - 1];
      const dedupeKey = `recovery|${sessionId}|${chosen.cmd}|${cmd}`;
      if (!seenKeys.has(dedupeKey)) {
        seenKeys.add(dedupeKey);
        signals.push({
          kind: 'recovery',
          sessionId,
          failSeq: chosen.run.seq,
          failCommand: chosen.cmd,
          failExitCode: chosen.run.exitCode,
          failSnippet: errorSnippet(chosen.run.rawOutput),
          okSeq: run.seq,
          okCommand: cmd,
        });
      }
      // Clear matched failure streak; keep unresolved counts accurate for still-open failures.
      unresolvedCounts.delete(chosen.key);
      if (matchedIndex >= 0) pendingFailures.splice(matchedIndex, 1);
      else pendingFailures.length = 0;
    }

    for (const item of unresolvedCounts.values()) {
      if (item.count < 2) continue;
      const dedupeKey = `repeat|${sessionId}|${item.cmd}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      signals.push({
        kind: 'repeated-failure',
        sessionId,
        failSeq: item.last.seq,
        failCommand: item.cmd,
        failExitCode: item.last.exitCode,
        count: item.count,
        failSnippet: errorSnippet(item.last.rawOutput),
      });
    }
  }
  // Prefer recoveries first, then repeated failures, bounded cleanly.
  return signals
    .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'recovery' ? -1 : 1))
    .slice(0, Math.max(0, maxSignals));
}

export function formatPitfallSignals(signals) {
  if (!Array.isArray(signals) || signals.length === 0) return '';
  const lines = [
    'Candidate implicit pitfalls detected from tool receipts (verify via dream_read_session before citing):',
  ];
  for (const item of signals) {
    const code = Number.isSafeInteger(item.failExitCode) ? `exit ${item.failExitCode}` : 'error';
    const excerpt = item.failSnippet ? ` ("${item.failSnippet}")` : '';
    if (item.kind === 'recovery') {
      lines.push(`- [recovery] ${item.sessionId}: failed seq ${item.failSeq} (${code}) \`${item.failCommand}\`${excerpt} -> succeeded seq ${item.okSeq} (exit 0) \`${item.okCommand}\``);
    } else {
      lines.push(`- [repeated-failure x${item.count}] ${item.sessionId}: failed seq ${item.failSeq} (${code}) \`${item.failCommand}\`${excerpt}`);
    }
  }
  return lines.join('\n');
}
