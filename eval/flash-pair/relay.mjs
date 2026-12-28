// Preserve the desktop adapter's native Messages request and SSE response.
// Only this process sees the API key. No headers, prompts or reasoning are logged.
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { pipeline } from 'node:stream/promises';
import questions from './questions.json' with { type: 'json' };

export function dryEvents(review, tool) {
  const text = JSON.stringify(review ? { matches: [] } : { answer: null, sources: [] });
  const events = [
    ['message_start', { message: { role: 'assistant', content: [], usage: { input_tokens: 1, output_tokens: 0 } } }],
    ['content_block_start', { index: 0, content_block: tool ? { type: 'tool_use', id: randomUUID(), name: tool.name, input: {} } : { type: 'text', text: '' } }],
    ['content_block_delta', { index: 0, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) } : { type: 'text_delta', text } }],
    ['content_block_stop', { index: 0 }],
    ['message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } }],
    ['message_stop', {}],
  ];
  return events.map(([type, data]) => 'event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n').join('');
}

export async function startRelay(key, dispatch = fetch, prepare) {
  const credential = randomUUID();
  const attempts = [];
  const counts = new Map();
  let failed = false;
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/messages' || req.headers['x-api-key'] !== credential) {
      return res.writeHead(403).end();
    }
    let info;
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      let body = Buffer.concat(chunks);
      const data = JSON.parse(body);
      if (failed || data.model !== 'deepseek-flash' || data.thinking?.type !== 'enabled'
        || data.output_config?.effort !== 'high' || !data.stream) throw Error('invalid request');
      let trial;
      if (prepare) {
        trial = prepare(data);
        body = Buffer.from(JSON.stringify(trial.payload));
      } else {
        const content = data.messages?.[0]?.content;
        const payload = JSON.parse(typeof content === 'string' ? content : content?.[0]?.text);
        const review = Array.isArray(payload.candidates);
        const index = questions.indexOf(payload.query);
        const slot = index + (review ? '-review' : '-answer');
        if (index < 0 || data.messages.length !== 1 || data.messages[0].role !== 'user'
          || data.tools?.length || data.max_tokens !== (review ? 512 : 1024)
          || (counts.get(slot) ?? 0) >= (review ? 1 : 2) || attempts.length >= 96) throw Error('invalid request');
        counts.set(slot, (counts.get(slot) ?? 0) + 1);
        trial = { index, review, payload: data };
      }
      if (body.length > (prepare ? 100000 : 36000) || /[a-z]:[\\/]+users|\/home\/|\/Users\//i.test(body.toString())) throw Error('invalid request');
      info = { index: trial.index, review: trial.review, model: data.model, effort: data.output_config.effort,
        max: trial.payload.max_tokens, live: !!key, ...trial.metadata };
      attempts.push(info);
      if (!key) return res.writeHead(200, { 'content-type': 'text/event-stream' }).end(dryEvents(info.review, trial.dryTool));
      const cancel = new AbortController();
      res.on('close', () => cancel.abort());
      const upstream = await dispatch('https://api.deepseek.com/anthropic/v1/messages', {
        method: 'POST', redirect: 'error', body,
        headers: { 'Content-Type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
        signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(45000)]),
      });
      info.status = upstream.status;
      if (!upstream.ok) {
        await upstream.body?.cancel();
        throw Error('HTTP ' + upstream.status);
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      await pipeline(upstream.body, res);
    } catch (e) {
      if (res.headersSent || res.destroyed) return;
      failed = true;
      const error = e.cause?.code ?? e.code ?? info?.status ?? 'invalid-request';
      if (info) info.error = error;
      console.error('[host-auto] relay stopped:', error);
      res.writeHead(400).end('Request rejected');
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return { attempts, credential, url: 'http://127.0.0.1:' + server.address().port,
    close() { server.close(); server.closeAllConnections(); } };
}
