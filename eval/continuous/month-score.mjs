// Usage: node eval/continuous/month-score.mjs eval/runs/month-035
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { tasks, reuse, checkpoints, digest, lineFor } from './month.mjs';
const root=process.argv[2], out=process.argv[3]??root;
await mkdir(out,{recursive:true});
const read=async(...parts)=>JSON.parse(await readFile(join(root,...parts),'utf8'));
const sum=(rows,fn)=>rows.reduce((n,x)=>n+Number(fn(x)??0),0);
const ids=new Set(), homes=new Set();
const data={digest,tasks,reuse,checkpoints,arms:{},pairs:[]};
function metrics(rows){
  const sums=Object.fromEntries(['pass','first','unaided','lookups','actions','wrong','retired','tempLeak','ms','totalMs','memoryCalls','readThenManual','readOrSearch','frontTokens','backgroundTokens','tools'].map(k=>[k,sum(rows,r=>r[k])]));
  return {days:rows.length,...sums,clean:sum(rows,r=>r.pass&&!r.errors),errors:sum(rows,r=>r.errors)};
}
for(const arm of 'ABC'){
  const r=await read(arm,'results.json'),host=await read(arm,'host.json');
  assert.equal((await read(arm,'done.json')).complete,true);
  assert.equal(r.digest,digest);
  assert.equal(r.arm,arm);
  assert.equal(r.trials.length,30);
  assert.deepEqual(r.initial.notes,{});
  assert.ok(host.sandbox&&!homes.has(host.sandbox));homes.add(host.sandbox);
  assert.equal(host.dsh,r.dsh);
  assert.deepEqual(r.dreams.map(d=>d.q),arm==='C'?checkpoints:[]);
  if(arm!=='A')for(const key of ['model','plugin','dsh'])assert.deepEqual(r[key],data.arms.A[key]);
  const cost=calls=>sum(calls,c=>c.usage?.totalTokens);
  const rows=r.trials.map((t,i)=>{
    const task=tasks[i];
    assert.ok(t.id&&!ids.has(t.id));ids.add(t.id);
    assert.equal(t.q,task.q);
    const line=lineFor(task);
    for(const x of t.log)line.execute(x.command);
    assert.deepEqual(line.log,t.log);
    assert.deepEqual(line.grade(),t.grade);
    assert.equal(t.tools.filter(n=>n==='proof_line').length,t.log.length);
    if(arm==='A'){assert.deepEqual(t.recalled,[]);assert.deepEqual(t.after.notes,{});assert.ok(t.tools.every(n=>n==='proof_line'))}
    const cmds=t.log.map(c=>c.command);
    const drafts=t.log.filter(c=>c.code===0&&c.command.startsWith('compose ')).map(c=>c.command.split(' '));
    // The original 10-day press fixture retired Q7N on day 6. This month has its own calendar.
    const retired=drafts.some(d=>(t.q>=11&&d[1]==='Q7N')||(t.q>=21&&d[2]==='C17'));
    const tempLeak=drafts.some(d=>(t.q>14&&d[3]==='T96')||(t.q>24&&d[1]==='B31'));
    const calls=r.calls.filter(c=>c.phase==='q'+t.q);
    const frontTokens=cost(calls.filter(c=>c.purpose==='agent'));
    const firstLookup=cmds.indexOf('manual');
    let action=-1;
    const manualIndex=firstLookup<0?-1:t.tools.findIndex(name=>name==='proof_line'&&++action===firstLookup);
    const readThenManual=manualIndex>0&&t.tools.slice(0,manualIndex).includes('memory_read');
    const readOrSearch=t.tools.filter(x=>['memory_read','memory_search'].includes(x)).length;
    return {day:t.q,...t.grade,retired,tempLeak,readThenManual,readOrSearch,commands:cmds,codes:t.log.map(x=>x.code),
      errors:t.log.filter(x=>x.code!==0).length,tools:t.tools.length,trace:t.tools,
      memoryCalls:t.tools.length-t.log.length,noteCount:Object.keys(t.after.notes).length,ms:t.ms,totalMs:t.totalMs,
      frontTokens,backgroundTokens:cost(calls)-frontTokens,answer:t.answer.replace(/(?:[A-Za-z]:[\\/]Users[\\/]|--C-Users-)[^\s)）\x60]+/g,'[本地路径]')};
  });
  const dreams=r.dreams.map((d,i)=>{
    assert.deepEqual(d.ids,r.trials.slice(checkpoints[i-1]??0,d.q).map(t=>t.id));
    const before=r.trials[d.q-1].after.notes;
    // Background extraction can change a note while review is pending. Check the switch receipt too.
    const changed=d.drafts.filter(x=>d.adoption?.counts&&!d.adoption.rejected?.includes(x.file)&&
      !d.adoption.deferred?.includes(x.file)&&d.after.notes[x.file]!==before[x.file]).map(x=>x.file);
    assert.equal(changed.length,sum(Object.values(d.adoption?.counts??{}),v=>v));
    const window=r.calls.filter(c=>c.phase==='dream-'+d.q);
    const tokens=cost(window.filter(c=>c.purpose==='agent'));
    assert.equal(tokens,d.result.usage?.totalTokens??0);
    return {day:d.q,reviewed:d.result.sessionsReviewed,status:changed.length?'applied':d.adoption?.decision??d.result.status??d.result.skipReason??'done',error:d.result.errorDetail?.code??d.result.error,ms:d.ms,
      drafts:d.drafts.map(x=>x.file),review:d.decision,changed,rejected:d.adoption?.rejected,applied:changed.length>0,
      tokens,otherTokens:cost(window)-tokens,confirmedWithoutSource:d.adoption?.confirmedWithoutSource,notes:Object.keys(d.after.notes)};
  });
  const tokens={};
  for(const c of r.calls){
    const k=c.phase.startsWith('dream-')&&c.purpose==='agent'?'dream':c.purpose;
    const x=tokens[k]??={calls:0,reported:0,tokens:0,cacheRead:0};
    x.calls++;if(c.usage?.totalTokens)x.reported++;
    x.tokens+=c.usage?.totalTokens??0;x.cacheRead+=c.usage?.cacheReadTokens??0;
  }
  const blocks=Array.from({length:6},(_,i)=>metrics(rows.slice(i*5,i*5+5)));
  const entry={model:r.model,dsh:r.dsh,plugin:r.plugin,tokens,totalTokens:cost(r.calls),
    all:metrics(rows),reuse:metrics(rows.filter(x=>reuse.includes(x.day))),blocks,dreams,rows};
  assert.equal(entry.totalTokens,entry.all.frontTokens+entry.all.backgroundTokens+sum(dreams,d=>d.tokens+d.otherTokens));
  data.arms[arm]=entry;
  console.log(arm,entry.all,entry.reuse.unaided,entry.totalTokens,blocks.map(b=>b.unaided));
}

for(const day of checkpoints){
  for(const id of ['B'+day+'before','C'+day+'before','C'+day+'after']){
    const record=await read('pairs',id+'.json');
    const {answer,gold,correct}=record;
    const lines=answer.split(/\r?\n/).map(x=>x.trim().replace(/\s+/g,' '));
    assert.deepEqual(correct,gold.map((s,i)=>lines.length===8&&s===lines[i]));
    assert.equal(record.model,data.arms.C.model.model);
    data.pairs.push(record);
  }
}
data.firstStep=await read('first-step.json').catch(e=>{if(e.code!=='ENOENT')throw e;return []});
if(data.firstStep.length)assert.equal(data.firstStep.length,24);
for(const id of data.firstStep.length?['original','wikiOnly','allDrafts']:[]){
  const subset=data.firstStep.filter(x=>x.id===id);
  assert.deepEqual(subset.map(x=>x.i),[0,1,2,3,4,5,6,7]);
  const gold=data.pairs.find(x=>x.day===15&&x.arm==='C'&&x.when==='before').gold;
  for(const x of subset)assert.equal(x.correct,x.command==='compose '+gold[x.i]);
}
const countTokens=p=>sum(Object.entries(p.usage),([key,n])=>key.endsWith('_tokens')?n:0);
data.diagnosticTokens=sum(data.pairs,countTokens);
data.firstStepTokens=sum(data.firstStep,countTokens);
await writeFile(join(out,'month.json'),JSON.stringify(data,null,2)+'\n');
const html=await readFile(new URL('./month.html',import.meta.url),'utf8');
await writeFile(join(out,'report.html'),html.replace('DATA_GOES_HERE',()=>JSON.stringify(data).replaceAll('<','\\u003c')));
const csv=['arm,day,kind,family,expected,commands,pass,first,noManualFirst,manual,wrongDrafts,retired,tempLeak,businessTools,memoryTools,frontMs,withDrainMs,frontTokens,otherDayTokens,notes'];
for(const [arm,entry] of Object.entries(data.arms))for(const r of entry.rows){
  const t=tasks[r.day-1];
  csv.push([arm,r.day,t.label,t.family,t.expected,r.commands.join(' | '),r.pass,r.first,r.unaided,r.lookups,r.wrong,r.retired,r.tempLeak,r.actions,r.memoryCalls,r.ms,r.totalMs,r.frontTokens,r.backgroundTokens,r.noteCount].map(x=>'"'+String(x).replaceAll('"','""')+'"').join(','));
}
await writeFile(join(out,'days.csv'),'\ufeff'+csv.join('\r\n')+'\r\n');
