// Secondary diagnostic only. Replay the same five orders against pre-order
// note snapshots, with no tool access. Never feed these answers back into DSH.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { messages } from '../longmemeval/lme-lib.mjs';
import { diagnostic } from './diagnostic.mjs';
import { tasks, reuse, digest } from './series.mjs';
const [root,arm,mode='closed']=process.argv.slice(2);
assert.ok(['A','B','C'].includes(arm));
assert.ok(['closed','recall'].includes(mode));
const recallOnly=mode==='recall';
const file=join(root,arm,mode+'.json');
const r=JSON.parse(await readFile(join(root,arm,'results.json'),'utf8'));
assert.equal(r.arm,arm);
assert.equal(r.digest,digest);
assert.equal(r.trials.length,10);
const results=await readFile(file,'utf8').then(JSON.parse,e=>{if(e.code!=='ENOENT')throw e;return [];});
for(const q of reuse) {
  const task=tasks[q-1];
  const {system,prompt,sha,notes}=diagnostic(r,q,mode);
  const old=results.find(x=>x.q===q);
  if(old){assert.equal(old.sha,sha);continue;}
  const reply=await messages({model:'deepseek-flash',thinking:{type:'disabled'},temperature:0,max_tokens:80,
    system,messages:[{role:'user',content:prompt}]},{signal:AbortSignal.timeout(60000),attempts:3});
  const answer=reply.content.filter(x=>x.type==='text').map(x=>x.text).join('').trim();
  const correct=answer.replace(/\s+/gu,' ')===(recallOnly?'':'compose ')+task.expected;
  results.push({q,answer,correct,sha,notes,usage:reply.usage,model:reply.model});
  await writeFile(file,JSON.stringify(results,null,2)+'\n');
  console.log(arm,q,answer,correct);
}
