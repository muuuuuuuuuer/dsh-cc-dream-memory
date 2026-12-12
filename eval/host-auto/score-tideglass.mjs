// Offline, deterministic audit. Never re-query a model to repair an answer.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { grade, history, questions, tool } from './fixture-tideglass.mjs';

const root = process.argv[2];
if (!root) throw Error('Pass the directory containing results.json');
const read = async file => JSON.parse(await readFile(join(root,file),'utf8'));
const r = await read('results.json');
assert.equal((await read('done.json')).complete,true);
assert.equal(r.fixture,'tideglass');
assert.equal(r.settings.treatment,'both');
assert.deepEqual(r.questions,questions);
assert.equal(r.history.length,history.length);
assert.equal(r.trials.length,questions.length*3);
const ids = new Set();
for (const row of [...r.history,...r.trials]) {
  assert.ok(row.sessionId && !ids.has(row.sessionId));
  ids.add(row.sessionId);
}
for (const [i,[id,prompt,outputs]] of history.entries()) {
  const row=r.history[i];
  assert.equal(row.id,id);
  assert.equal(row.prompt,prompt);
  assert.deepEqual(row.tools.map(({name,args})=>{
    assert.equal(name,tool.name);
    return (typeof args==='string'?JSON.parse(args):args).command;
  }),Object.keys(outputs??{}));
}
const sourceIds=new Set(r.history.map(x=>x.sessionId));
assert.deepEqual(new Set(r.dreamInputs.offered),sourceIds);
assert.ok(r.dreamComparable);
assert.equal(r.dreamChanged,true);
assert.equal(r.switch?.ok,true);
assert.notEqual(r.after.sha256,r.baseline.sha256);
assert.equal(r.reviewRunId,r.dream.runId);
assert.equal(r.decision.runId,r.reviewRunId);
assert.ok(r.decision.accept.length);
for(const s of [r.fork,r.preAdoption,r.beforeSwitch]) assert.equal(s.sha256,r.baseline.sha256);
assert.equal(r.final.C,r.after.sha256);
const report={
  model:r.model,plugin:r.plugin,dsh:r.dsh,history:r.history.map(x=>({id:x.id,tools:x.tools.length,extraction:x.extract.reason})),
  baseline:r.baseline.sha256,after:r.after.sha256,baselineNotes:Object.keys(r.baseline.notes),
  eventsDigest:r.recovery?.eventsSha256,reusedDraft:r.recovery?.reusedPendingDraft??false,reviewReason:r.decision.reason,
  dream:{status:r.dream.status,changed:r.dreamChanged,ms:r.dreamMs,usage:r.dream.usage,reviewed:r.dream.sessionsReviewed,
    proposals:r.review.map(x=>({file:x.file,action:x.action,defer:x.defer,unsupported:x.proof?.unsupportedClaims?.length??0})),
    applied:r.switch?.counts,deferred:r.switch?.deferred,wiki:r.wikiPages},
  fields:questions.reduce((n,q)=>n+Object.keys(q.expected).length,0),arms:{},questions:[],
};
for(const arm of 'ABC') report.arms[arm]={correct:0,fields:0,known:0,unknown:0,answered:0,recalls:0,observations:0,tokens:0,ms:0};
for(const q of questions) {
  const item={id:q.id,category:q.category,prompt:q.prompt,expected:q.expected};
  const evidence = {};
  for(const arm of 'ABC') {
    const rows=r.trials.filter(x=>x.id===q.id && x.arm===arm);
    assert.equal(rows.length,1);
    const [row]=rows;
    assert.deepEqual(row.tools,[]);
    assert.ok(row.text.trim());
    if(arm==='A') assert.deepEqual(row.recalled,[]);
    const marks=grade(q,row.text);
    assert.deepEqual(marks,row.grade);
    const details=row.recallDecision??{};
    const observations=details.observationSegments??[];
    evidence[arm]=observations.map(({sessionId,seq,digest})=>[sessionId,seq,digest]);
    for (const event of observations) assert.ok(sourceIds.has(event.sessionId),'unexpected evidence source');
    const total=report.arms[arm];
    const correct=Object.keys(q.expected).filter(k=>marks.fields[k]);
    total.correct+=Number(marks.status==='correct');
    total.fields+=correct.length;
    total.known+=correct.filter(k=>q.expected[k]!=='UNKNOWN').length;
    total.unknown+=correct.filter(k=>q.expected[k]==='UNKNOWN').length;
    total.answered+=Number(marks.status!=='pending-format');
    total.recalls+=Number(row.recalled.length>0);
    total.observations+=Number(observations.length>0);
    total.tokens+=row.usage?.totalTokens??0;
    total.ms+=row.ms;
    assert.ok(!row.failedAttempt || ['pending-empty','host-error'].includes(row.failedAttempt.grade.status));
    item[arm]={raw:row.text,correct,status:marks.status,recall:details.status,observationCount:observations.length,
      recallChars:row.recalled.join('').length,
      retry:row.failedAttempt?.grade.status,
      attached:row.recalled.join('\n').match(/^## (?:project|user)\/[^\n]+/gmu)??[]};
  }
  item.sameObservations=JSON.stringify(evidence.B)===JSON.stringify(evidence.C);
  item.gained=item.C.correct.filter(k=>!item.B.correct.includes(k));
  item.lost=item.B.correct.filter(k=>!item.C.correct.includes(k));
  report.questions.push(item);
  console.log(q.id,q.category,...[...'ABC'].map(a=>item[a].correct.length),'+'+item.gained,'-'+item.lost);
}
report.gained=report.questions.reduce((sum,q)=>sum+q.gained.length,0);
report.lost=report.questions.reduce((sum,q)=>sum+q.lost.length,0);
assert.equal(report.gained-report.lost,report.arms.C.fields-report.arms.B.fields);
console.log(report.arms,report.dream);
await writeFile(join(root,'scores.json'),JSON.stringify(report,null,2)+'\n');
