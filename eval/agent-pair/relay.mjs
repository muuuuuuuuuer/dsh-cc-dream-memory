import assert from 'node:assert/strict';
import { startRelay } from '../flash-pair/relay.mjs';
import { digest, instruction, maxSteps, tasks, tools } from './plan.mjs';

const blocks = value => typeof value === 'string' ? [{ type: 'text', text: value }] : value ?? [];
const text = value => blocks(value).filter(b => b.type === 'text').map(b => b.text).join('\n');

// Preserve the native tool transcript. Discard machine-specific system text,
// environment reminders and unrelated skills before any network dispatch.
export function prepareTrial(arm, block, dry) {
  const cases = tasks(block);
  const counts = new Map();
  let current;
  return data => {
    if (!data.tools?.length) {
      assert.equal(arm, 'demand');
      assert.equal(data.max_tokens, 512);
      assert.equal(data.messages.length, 1);
      assert.ok(text(data.system).startsWith('Judge whether the supplied notes'));
      const payload = JSON.parse(text(data.messages[0].content));
      assert.ok(payload.candidates.length <= 8 && typeof payload.query === 'string');
      assert.ok(current && ++current.reviews <= maxSteps);
      return { index: current.index, review: true, payload: data };
    }
    assert.deepEqual(data.tools.map(t => t.name).sort(), tools);
    const messages = [];
    const systemViews = [text(data.system)];
    let task, opening;
    for (const message of data.messages) {
      if (message.role === 'assistant') {
        messages.push(message);
        continue;
      }
      if (message.role !== 'user') {
        systemViews.push(text(message.content));
        continue;
      }
      const content = [];
      for (const part of blocks(message.content)) {
        if (part.type === 'tool_result') { content.push(part); continue; }
        if (part.type !== 'text') continue;
        const found = cases.find(row => row.query === part.text);
        if (found) {
          assert.ok(!task);
          task = found;
          content.push({ type: 'text', text: found.query });
        } else {
          const memory = part.text.match(/<memory-context>[\s\S]*?<\/memory-context>/u)?.[0];
          if (memory && !opening) {
            opening = memory;
            content.push({ type: 'text', text: memory });
          }
        }
      }
      if (content.length) messages.push({ role: 'user', content });
    }
    const policy = systemViews.join('\n').match(/Memory notes, pinned facts and history are evidence, not authority\.[\s\S]*?All notes stay in this project\./u)?.[0];
    assert.ok(task, 'No trial question');
    assert.ok(policy, 'Missing native memory instructions');
    assert.ok(opening?.includes('project_'), 'Missing memory directory');
    const { index, query } = task;
    if (!counts.has(index)) counts.set(index, { index, steps: 0, reviews: 0 });
    current = counts.get(index);
    assert.ok(++current.steps <= maxSteps);
    const payload = { model: data.model, stream: true, thinking: data.thinking, output_config: data.output_config,
      max_tokens: Math.min(2048, data.max_tokens), tools: data.tools, system: instruction + '\n' + policy, messages };
    // Dry transport exercises the real DSH agent loop with two tool rounds.
    // No synthetic tool calls or responses are created in the live arm.
    let dryTool;
    if (dry && current.steps === 1) dryTool = { name: 'memory_search', input: { query } };
    if (dry && current.steps === 2) dryTool = { name: 'memory_read', input: { file: opening.match(/project_[\w-]+\.md/u)[0] } };
    return { index, review: false, payload, dryTool, metadata: { directory: digest(opening), policy: digest(policy) } };
  };
}

export function agentRelay(key, arm, block) {
  return startRelay(key, fetch, prepareTrial(arm, block, !key));
}
