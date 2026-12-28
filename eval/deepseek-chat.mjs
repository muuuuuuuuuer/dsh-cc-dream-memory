// The installed DSH host and historical benchmark fixtures use block messages.
// Only the native DeepSeek chat request crosses the network.
export const endpoint = 'https://api.deepseek.com/chat/completions';
export const headers = key => ({ 'content-type': 'application/json', authorization: 'Bearer ' + key });

function text(content) {
  if (typeof content === 'string') return content;
  return (content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n');
}

export function chatRequest(body) {
  const messages = [];
  if (body.system) messages.push({ role: 'system', content: text(body.system) });
  for (const { role, content } of body.messages) {
    if (typeof content === 'string') {
      messages.push({ role, content });
      continue;
    }
    if (role === 'assistant') {
      const calls = content.filter(b => b.type === 'tool_use').map(b => ({
        id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
      }));
      const reasoning = content.filter(b => b.type === 'thinking').map(b => b.thinking).join('');
      messages.push({ role, content: text(content) || null, ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }
    for (const block of content) {
      if (block.type === 'tool_result') {
        messages.push({ role: 'tool', tool_call_id: block.tool_use_id, content: text(block.content) });
      }
    }
    const value = text(content);
    if (value) messages.push({ role, content: value });
  }
  const tools = body.tools?.map(({ name, description, input_schema }) => ({
    type: 'function', function: { name, description, parameters: input_schema ?? { type: 'object', properties: {} } },
  }));
  return {
    model: body.model, messages, max_tokens: body.max_tokens, temperature: body.temperature,
    thinking: body.thinking, reasoning_effort: body.output_config?.effort,
    ...(body.stream ? { stream: true, stream_options: { include_usage: true } } : {}),
    ...(tools?.length ? { tools } : {}),
    ...(body.tool_choice?.type === 'tool' ? { tool_choice: { type: 'function', function: { name: body.tool_choice.name } } } : {}),
  };
}

export function usageOf(usage = {}) {
  const cached = usage.prompt_cache_hit_tokens ?? 0;
  return { input_tokens: Math.max(0, (usage.prompt_tokens ?? 0) - cached),
    cache_read_input_tokens: cached, output_tokens: usage.completion_tokens ?? 0 };
}

export function stopReason(reason) {
  const names = { stop: 'end_turn', tool_calls: 'tool_use', length: 'max_tokens', content_filter: 'refusal' };
  if (!Object.hasOwn(names, reason)) throw Error('Incomplete DeepSeek completion');
  return names[reason];
}

export function blockReply(json) {
  const choice = json.choices?.[0];
  const stop_reason = stopReason(choice?.finish_reason);
  const content = [];
  const message = choice.message;
  if (message.reasoning_content && message.tool_calls?.length) {
    content.push({ type: 'thinking', thinking: message.reasoning_content });
  }
  if (message.content) content.push({ type: 'text', text: message.content });
  if (stop_reason === 'tool_use') {
    for (const call of message.tool_calls) {
      content.push({ type: 'tool_use', id: call.id, name: call.function.name, input: JSON.parse(call.function.arguments) });
    }
  }
  return { id: json.id, model: json.model, content, stop_reason, usage: usageOf(json.usage) };
}
