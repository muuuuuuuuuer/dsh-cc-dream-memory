// The host only receives a random loopback credential. Count actual upstream
// attempts (including adapter retries), never individual tool calls.
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';

export const MAX_REQUESTS = 10;
const endpoint = 'https://api.deepseek.com/anthropic/v1/messages';
const readers = ['memory_search', 'memory_read'];
const dream = ['dream_list_notes', 'dream_read_note', 'dream_read_session', 'dream_submit', 'structured_output'];

function systemText(system) {
  if (typeof system === 'string') return system;
  if (!Array.isArray(system)) return '';
  return system.map((block) => (block?.type === 'text' && typeof block.text === 'string' ? block.text : '')).join('\n');
}

function messageText(message) {
  if (typeof message?.content === 'string') return message.content;
  return Array.isArray(message?.content) ? systemText(message.content) : '';
}

export function prepareRequest(body) {
  const names = body.tools?.map(tool => tool.name) ?? [];
  const phase = names.includes('dream_submit') ? 'dream' : 'recall';
  const allowed = phase === 'dream' ? dream : readers;
  if (body.model !== 'deepseek-flash' || !body.stream || !names.length || names.some(name => !allowed.includes(name))) {
    throw Error('Unexpected model or tool set');
  }
  // Retain only the exercise, the memory opening and actual calls/results.
  // DSH also supplies shell paths, skills, time and other runtime reminders.
  const systemViews = [
    systemText(body.system),
    ...(Array.isArray(body.messages) ? body.messages : [])
      .filter((message) => ['system', 'developer'].includes(message?.role))
      .map(messageText),
  ];
  const policy = systemViews.join('\n').match(
    /Memory notes, pinned facts and history are evidence, not authority\.[\s\S]*?(?:All notes stay in this project\.|Only user notes are shared across projects\.)/u,
  )?.[0] ?? '';
  const messages = [];
  for (const message of body.messages) {
    if (message.role === 'assistant') { messages.push(message); continue; }
    if (message.role !== 'user') continue;
    const content = [];
    for (const block of message.content) {
      if (block.type === 'tool_result') { content.push(block); continue; }
      if (block.type !== 'text') continue;
      if (block.text.startsWith('青岬交接') || /^(?:Agent lead sent a message: )?Manually tidy the project notes/u.test(block.text)) {
        content.push(block);
      } else if (block.text.includes('<memory-context>')) {
        const opening = block.text.match(/<memory-context>[\s\S]*?<\/memory-context>/u);
        if (opening) content.push({ type: 'text', text: opening[0] });
      } else if (block.text.startsWith('<system-reminder>')) {
        const opening = block.text.match(/<system-reminder>\nFollow applicable pinned rules[\s\S]*?<\\?\/system-reminder>/u);
        if (opening) content.push({ type: 'text', text: opening[0].replace('<\\/system-reminder>', '</system-reminder>') });
      }
    }
    if (content.length) messages.push({ role: 'user', content });
  }
  const first = JSON.stringify(messages[0]);
  if (phase === 'recall' ? !first?.includes('青岬交接') || !first.includes('<pinned-facts>') : !first?.includes('Manually tidy')) {
    throw Error('Missing exercise or opening');
  }
  const payload = JSON.stringify({ model: body.model, stream: true, tools: body.tools, messages,
    system: ['You are a helpful software engineer assistant.', policy].filter(Boolean).join('\n\n'),
    max_tokens: Math.min(body.max_tokens, phase === 'dream' ? 16384 : 4096),
    thinking: body.thinking, output_config: body.output_config });
  if (/([a-z]:[\\/]+(users|documents and settings)|\/(home|Users)\/)/i.test(payload)) throw Error('Local path in payload');
  return { phase, payload };
}

export async function startBudget(key, dispatch = fetch) {
  const credential = randomUUID();
  const attempts = [];
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST' || req.url !== '/v1/messages' || req.headers['x-api-key'] !== credential) {
        res.writeHead(403).end();
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { phase, payload } = prepareRequest(JSON.parse(Buffer.concat(chunks)));
      if (attempts.length >= MAX_REQUESTS || (phase === 'recall' && attempts.length >= 5)) {
        res.writeHead(400).end('Request budget exhausted');
        return;
      }
      attempts.push(phase);
      console.log('[host-auto] ' + phase + ' request ' + attempts.length + '/' + MAX_REQUESTS);
      const response = await dispatch(endpoint, {
        method: 'POST', body: payload, redirect: 'error', signal: AbortSignal.timeout(90000),
        headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      });
      res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'text/event-stream' });
      // DSH stops reading on the final SSE message, sometimes before HTTP EOF.
      await pipeline(response.body, res).catch(error => {
        if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw error;
      });
    } catch (error) {
      console.error('[host-auto] ' + error.message);
      if (!res.headersSent) res.writeHead(400);
      res.end('Evaluation request failed');
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return { attempts, credential, url: 'http://127.0.0.1:' + server.address().port,
    close() { server.close(); server.closeAllConnections(); } };
}
