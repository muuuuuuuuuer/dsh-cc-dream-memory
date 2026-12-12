import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createMemoryPlugin } from '../../index.js';
import { VERSION } from '../../src/meta.js';
const month = process.env.CC_PRESS_MONTH === '1';
const { tasks, checkpoints, digest, lineFor } = await import(month ? './month.mjs' : './series.mjs');

export const inject = ['tools','systemPrompt','sessionController','sessionQuery','agents','agentDefaultModel'];
const root = process.env.CC_HOST_AUTO_ROOT;
const out = process.env.CC_HOST_AUTO_OUT;
const arm = process.env.CC_SERIES_ARM;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function save(name, data) {
  const file = path.join(out, name + '.json');
  await fs.writeFile(file + '.tmp', JSON.stringify(data, null, 2));
  await fs.rename(file + '.tmp', file);
}
const progress = msg => console.log('[host-auto] ' + arm + ' ' + msg);
const once = Symbol.for('cc-memory.continuous.series');
export function apply(ctx) {
  if (globalThis[once]) return;
  globalThis[once] = true;
  const timer = setTimeout(() => main(ctx).then(() => save('done', {complete:true}))
    .catch(error => save('done', {error: String(error.stack).replaceAll(process.env.DEEPSEEK_API_KEY,'[redacted]')})), 600);
  ctx.effect(() => () => clearTimeout(timer));
}

async function main(ctx) {
  const cwd = path.join(root, 'press');
  await fs.mkdir(cwd);
  const config = { enabled: arm !== 'A', autoExtract: arm !== 'A', userMemory:'project', autoDreamEnabled:false,
    memoryRoot:path.join(root, 'memory') };
  const plugin = createMemoryPlugin(ctx, config, { tuning: { autoExtractEveryTurns:1, autoExtractIdleMs:0, dreamMaxSessions:10 } });
  const rt = plugin.runtime;
  const project = await rt.storeFor(cwd);
  const ctrl = ctx.get('sessionController'), query = ctx.get('sessionQuery');
  const model = ctx.get('agentDefaultModel').currentSelection();
  if (!/deepseek/i.test(JSON.stringify(model))) throw Error('Unexpected profile model');
  const report = { arm, model, digest, plugin:VERSION, dsh:process.env.CC_HOST_AUTO_DSH, trials:[], dreams:[], calls:[] };
  let phase = 'start', line;
  ctx.on('llm/stream', (options, next) => {
    const stream = next();
    if (!stream?.[Symbol.asyncIterator]) return stream;
    const call = { phase, purpose: options.purpose ?? 'agent', started:Date.now() };
    report.calls.push(call);
    return (async function* () {
      try {
        for await (const part of stream) { if (part.usage) call.usage = part.usage; yield part; }
      } finally { call.ms = Date.now()-call.started; }
    })();
  });
  ctx.get('tools').register({
    name:'proof_line', description:'Operate this order on an isolated proof press. One command per call. manual returns the complete current handbook. compose PORT INK STAMP takes three bare codes separated by spaces and replaces the draft. inspect checks it and delivers only if valid. No shell or chained commands.',
    parameters:{ type:'object', properties:{command:{type:'string'}}, required:['command'], additionalProperties:false },
    output:{schema:{type:'string'},render:(_,text)=>[{type:'text',text}]},
    execute: async ({command}) => line ? line.execute(command) : 'No order active.',
  });
  async function snapshot() {
    const notes = {};
    for (const {file} of await project.store.listEntries('project')) notes[file] = (await project.store.readEntry(file)).raw;
    return {notes, outcomes:project.state.snapshot().recallOutcomes};
  }
  async function open(allowed) {
    const {sessionId:id}=await ctrl.create({cwd,agentPreset:'standard'});
    const {agent}=await ctrl.resolveAgent(id);
    agent.ctx.get('tools').restrict({allow:allowed});
    return {id,agent};
  }
  async function review(q) {
    phase='dream-'+q;
    const {id,agent}=await open([]);
    await project.state.setSessionFlag(id,'learn',false);
    const ids=report.trials.slice(report.dreams.at(-1)?.q ?? 0).map(r=>r.id);
    const start=Date.now();
    progress('starting Dream '+q);
    const run=await rt.startDream(project,{agent,sessionId:id,trigger:'manual',reviewSessionIds:ids});
    const result=await (run.done ?? run);
    const pending=project.state.snapshot().dreamPending.find(b=>b.runId===result.runId) ?? project.state.snapshot().dreamPending.at(-1);
    const record={q,ids,ms:Date.now()-start, result, drafts:[]};
    report.dreams.push(record);
    if(pending) {
      for (const item of pending.files) record.drafts.push({...item,proof:pending.proofs?.find(p=>p.file===item.file),
        text:item.action==='removed'?'':await fs.readFile(path.join(pending.dir,item.file),'utf8')});
      await save('review-'+q,record);
      progress('awaiting review '+q+' drafts='+record.drafts.length);
      let decision;
      for(let i=0;i<1800 && !decision;i++){
        decision=await fs.readFile(path.join(out,'decision-'+q+'.json'),'utf8').then(JSON.parse,()=>null);
        if (!decision) await sleep(500);
      }
      if (!decision || !Array.isArray(decision.accept)) throw Error('Missing review');
      const reject=record.drafts.map(d=>d.file).filter(f=>!decision.accept.includes(f));
      record.decision=decision;
      record.adoption=await rt.switchDream({pctx:project,runId:pending.runId,reject,confirm:decision.accept});
      if (!record.adoption.ok) throw Error('Dream switch: '+JSON.stringify(record.adoption));
    }
    record.after=await snapshot();
    await save('results',report);
    progress('Dream '+q+' done '+(result.status ?? result.error ?? '')+' adopted='+(record.decision?.accept.length ?? 0));
  }
  report.initial=await snapshot();
  if(Object.keys(report.initial.notes).length) throw Error('Store not empty');
  await save('results',report);
  for(const task of tasks) {
    phase='q'+task.q;
    line=lineFor(task);
    const allowed=['proof_line',...(arm==='A'?[]:['memory_save','memory_update','memory_read','memory_search'])];
    const {id}=await open(allowed);
    progress('starting '+phase);
    const started=Date.now();
    await ctrl.prompt({sessionId:id,requestId:randomUUID(),mode:'queue',content:[{type:'text',text:task.prompt}]},AbortSignal.timeout(month?120000:30000));
    let events=[], end;
    while(Date.now()-started<180000) {
      events=(await query.readSession(id))?.events ?? [];
      end=events.findLast(e=>e.type==='turn/end');
      if(end) break;
      await sleep(400);
    }
    if(!end || end.data?.reason?.kind==='error') throw Error('Host error '+phase+' '+JSON.stringify(end?.data));
    const ms=Date.now()-started;
    const text=e=>(e.type==='user/message'?e.data:e.data?.message)?.content?.filter(c=>c.type==='text').map(c=>c.text).join('\n');
    const trial={q:task.q,id,ms,log:line.log,grade:line.grade(),end:end.data,
      answer:events.filter(e=>e.type==='assistant/message').map(text).join('\n'),
      recalled:events.filter(e=>e.type==='user/message' && e.data.source?.kind==='plugin:cc-memory-recall').map(text),
      tools:events.filter(e=>e.type==='tool/call').map(e=>e.data.name),
      usage:events.filter(e=>e.type==='step/end').map(e=>e.data?.usage ?? e.data?.message?.usage).filter(Boolean)};
    if(trial.tools.some(name=>!allowed.includes(name))) throw Error('Unexpected tool '+trial.tools);
    line=null;
    await rt.drain();
    trial.totalMs=Date.now()-started;
    trial.after=await snapshot();
    report.trials.push(trial);
    await save('results',report);
    progress(phase+' '+JSON.stringify(trial.grade)+' notes='+Object.keys(trial.after.notes).length);
    if(arm==='C' && checkpoints.includes(task.q)) await review(task.q);
  }
}
