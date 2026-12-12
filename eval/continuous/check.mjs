import { strict as assert } from 'node:assert';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tasks, reuse, checkpoints, lineFor, digest } from './series.mjs';
import { diagnostic } from './diagnostic.mjs';

const root = process.argv[2];
if (!root) throw Error('Pass the directory containing A, B and C');
const data = { digest, tasks, reuse, checkpoints, arms:{} };
const ids = new Set();
const homes = new Set();
const read = async (...parts) => JSON.parse(await readFile(join(root,...parts),'utf8'));
const sum = (rows, f) => rows.reduce((n,r)=> n+Number(f(r)??0), 0);
function metrics(rows) {
  return { tasks: rows.length, pass: sum(rows,r=>r.pass), first: sum(rows,r=>r.first), noManualFirst: sum(rows,r=>r.unaided),
    manual: sum(rows,r=>r.lookups), actions:sum(rows,r=>r.actions), wrong:sum(rows,r=>r.wrong), retired:sum(rows,r=>r.retired),
    memoryTools:sum(rows,r=>r.memoryTools.length), ms:sum(rows,r=>r.ms) };
}
for(const arm of 'ABC') {
  const r = await read(arm, 'results.json');
  const host = await read(arm, 'host.json');
  assert.ok(host.sandbox && !homes.has(host.sandbox));
  homes.add(host.sandbox);
  assert.equal(host.dsh,r.dsh);
  assert.equal((await read(arm,'done.json')).complete,true);
  assert.equal(r.arm,arm);
  assert.equal(r.digest,digest);
  assert.equal(r.trials.length,tasks.length);
  assert.deepEqual(r.initial.notes,{});
  assert.deepEqual(r.dreams.map(d=>d.q),arm==='C'?checkpoints:[]);
  if(arm!=='A') for(const key of ['model','plugin','dsh']) assert.deepEqual(r[key],data.arms.A[key]);
  const rows = r.trials.map((trial,i)=>{
    const t=tasks[i];
    assert.equal(t.q,trial.q);
    assert.ok(trial.id && !ids.has(trial.id));
    ids.add(trial.id);
    const line=lineFor(t);
    for (const call of trial.log) line.execute(call.command);
    assert.deepEqual(line.log,trial.log);
    assert.deepEqual(line.grade(),trial.grade);
    assert.equal(trial.tools.filter(t=>t==='proof_line').length,trial.log.length);
    if(arm==='A') {
      assert.deepEqual(trial.recalled,[]);
      assert.deepEqual(trial.after.notes,{});
      assert.ok(trial.tools.every(t=>t==='proof_line'));
    }
    const recalls=trial.recalled.join('\n');
    return {q:t.q,...trial.grade,commands:trial.log.map(x=>x.command),ms:trial.ms,totalMs:trial.totalMs,
      memoryTools:trial.tools.filter(t=>t.startsWith('memory_')),noteCount:Object.keys(trial.after.notes).length,
      attachments:trial.recalled.length,expectedCodesInRecall:t.expected.split(' ').filter(code=>recalls.includes(code)),
      oldPortMention:t.q>=6 && recalls.includes('Q7N'),answer:trial.answer.trim()};
  });
  const tokens={};
  for(const call of r.calls){
    const k=call.phase.startsWith('dream-') && call.purpose==='agent'?'dream':call.purpose;
    const stats=tokens[k]??={calls:0,reported:0,tokens:0};
    stats.calls++;
    if(call.usage?.totalTokens){stats.reported++; stats.tokens+=call.usage.totalTokens;}
  }
  const dreams=r.dreams.map(d=>({q:d.q,ms:d.ms,ready:d.result.ready,reviewed:d.result.sessionsReviewed,usage:d.result.usage,adopted:d.adoption?.ok,review:d.decision,
    error:d.result.error,conflicts:d.result.conflicts,
    notes:Object.keys(d.after.notes),wiki:Object.keys(d.after.notes).filter(k=>k.startsWith('wiki_'))}));
  const entry={model:r.model,plugin:r.plugin,dsh:r.dsh,all:metrics(rows),reuse:metrics(rows.filter(t=>reuse.includes(t.q))),
    tokens,totalTokens:sum(Object.values(tokens),x=>x.tokens),dreams,rows};
  for(const mode of ['closed','recall']) {
    const replies=await read(arm,mode+'.json').catch(e=>{if(e.code!=='ENOENT') throw e; return null;});
    if(!replies) continue;
    assert.deepEqual(replies.map(item=>item.q),reuse);
    entry[mode]=replies.map(({q,answer,correct,sha,notes,usage,model})=>{
      const input=diagnostic(r,q,mode);
      assert.equal(sha,input.sha);
      assert.deepEqual(notes,input.notes);
      assert.equal(model,r.model.model);
      const normalized=answer.trim().replace(/\s+/gu,' ');
      assert.equal(correct,normalized===(mode==='closed'?'compose ':'')+tasks[q-1].expected);
      const parametersCorrect=mode==='closed'?normalized.replace(/^compose /u,'')===tasks[q-1].expected:correct;
      return {q,answer,correct,parametersCorrect,sha,notes,usage,model};
    });
  }
  data.arms[arm]=entry;
  console.log(arm,JSON.stringify({...entry,rows:undefined,closed:entry.closed?.map(x=>x.answer),recall:entry.recall?.map(x=>x.answer)}));
}
await writeFile(join(root,'summary.json'),JSON.stringify(data,null,2)+'\n');
