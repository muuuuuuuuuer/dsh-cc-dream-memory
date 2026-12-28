import { createHash } from 'node:crypto';
import questions from './questions.json' with { type: 'json' };

export const tools = ['memory_read', 'memory_search'];
export const maxSteps = 8;
export const digest = text => createHash('sha256').update(text).digest('hex');
export const arms = ['base', 'local', 'demand'];
export const trials = arms.flatMap((_, block) => arms.map((_, i) => ({ block, arm: arms[(block + i) % arms.length] })));
export const tasks = block => questions.map((query, index) => ({ index, query }))
  .sort((a, b) => digest(a.query).localeCompare(digest(b.query)))
  .filter((_, i) => i % arms.length === block);

export const instruction = [
  'Answer the user from the project memory alone. Use the available tools as needed. The directory is only a guide.',
  'Support every step with evidence from the notes. Cite the exact filenames you used.',
  'Return only JSON {"answer":"short value","sources":["filename.md"]}. Copy the value without units or explanation.',
  'If there is insufficient evidence, return {"answer":null,"sources":[]}.',
].join(' ');
