// Offline rescore and accounting. All model responses stay local.
import fs from 'node:fs'
import assert from 'node:assert/strict'
import {isDeepStrictEqual as eq} from 'node:util'
import {root,sha,load,fromRun} from './engine.mjs'
import {tables,complex,tableScore} from './ledger.mjs'
import {devFixes} from './fixes.mjs'
import {historical} from './historical.mjs'
import {memoryCases,checkBody} from './memory.mjs'
import {verifyCode} from './wasm.mjs'
import {external} from './external.mjs'
import {challengeSet} from './invariance.mjs'
import {screening} from './rescue.mjs'
const output=root==='eval/runs/flash-lab2'?'eval/flash-lab2/results':root+'/results'
fs.mkdirSync(output,{recursive:true})
const write=(id,data)=>fs.writeFileSync(output+'/'+id,typeof data==='string'?data:JSON.stringify(data,null,2)+'\n')
const sum=(xs,f)=>xs.reduce((n,x)=>n+Number(f(x)),0)
const group=(xs,f,g)=>Object.fromEntries(Object.entries(Object.groupBy(xs,f)).sort().map(([k,v])=>[k,g(v)]))
const steps=a=>a.flatMap(r=>r.turns.flatMap(t=>t.steps))
const compact=v=>JSON.parse(JSON.stringify(v))
const stages=['seed','dev','challenge','revise','routeDev','tables','repairs','recovery','memdev','memfix','memory','external','invariance','rescue']
const source=[...devFixes(),...historical(),...tables(true),...tables(false),...complex(true),...complex(false),...memoryCases(true),...memoryCases(false),...external(),...challengeSet()]
const bank=new Map(source.map(t=>[t.id,t]))
const info={},records=[],all=[]
const pp=x=>+(x*100).toFixed(2)
function stats(rs){
  const ss=steps(rs),success=sum(rs,r=>r.result.pass)
  const good=ss.filter(s=>s.usage)
  const input=sum(good,s=>s.usage.prompt_tokens),cached=sum(good,s=>s.usage.prompt_cache_hit_tokens)
  const output=sum(good,s=>s.usage.completion_tokens)
  const elapsed=rs.map(r=>sum(r.turns,t=>t.ms)).sort((a,b)=>a-b)
  const errors=group(rs.filter(r=>!r.result.pass),r=>r.result.issue,x=>x.length)
  return {pass:success,n:rs.length,percent:pp(success/rs.length),requests:ss.length,lost:ss.length-good.length,
    total:input+output,input,cached,output,reason:sum(good,s=>s.usage.completion_tokens_details.reasoning_tokens),
    yuan:+((input-cached+cached*.02+4*output)/1e6).toFixed(8),perPass:success?Math.round((input+output)/success):null,
    tools:sum(ss,s=>s.calls.length),hadTools:rs.filter(r=>steps([r]).some(s=>s.calls.length)).length,
    hostRuns:sum(rs,r=>r.result.attempts?.length??0),rerouted:rs.filter(r=>r.result.attempts?.length>1).length,
    completedAll:Object.values(Object.groupBy(rs,r=>r.task)).filter(a=>a.every(r=>r.result.pass)).length,
    medianMs:elapsed[Math.floor(.5*(elapsed.length-1))],p90Ms:elapsed[Math.ceil(.9*elapsed.length)-1],errors}
}
const arms=rs=>group(rs,r=>r.arm,stats)
function pair(rs,a,b){
  const byTask=Object.values(Object.groupBy(rs,r=>r.task))
  let wins=0,losses=0
  const ds=byTask.map(s=>{
    const delta=Object.values(Object.groupBy(s,r=>r.round)).map(r=>{
      const y=k=>Number(r.find(x=>x.arm===k).result.pass)
      const d=y(b)-y(a)
      wins+=Number(d>0);losses+=Number(d<0)
      return d
    })
    return sum(delta,x=>x)/delta.length
  })
  let rng=20261217
  const samples=Array.from({length:10000},()=>pp(sum(ds,()=>{
    rng=(Math.imul(rng,1664525)+1013904223)>>>0
    return ds[Math.floor(rng*ds.length/4294967296)]
  })/ds.length)).sort((x,y)=>x-y)
  return {a,b,wins,losses,deltaPP:pp(sum(ds,x=>x)/ds.length),interval:[samples[249],samples[9749]]}
}
const ledger=file=>fs.readFileSync(file,'utf8').trim().split('\n').filter(Boolean).map(s=>JSON.parse(s))
function checkLedger(n,rs){
  const manifest=load(n+'/manifest'),tally=load(n+'/totals')
  assert.equal(manifest.settings.model,'deepseek-flash')
  assert.equal(manifest.settings.perCall,393216)
  assert.equal(manifest.settings.outputBudget,null)
  for(const [file,digest] of Object.entries(manifest.sources)){
    if(file.startsWith('src/')||file.startsWith('eval/flash-lab/')||file.startsWith('eval/adversarial-037/')){
      assert.equal(sha(fs.readFileSync(file,'utf8')),digest,'outside experiment changed: '+file)
    }
  }
  assert.equal(tally.completed,rs.length)
  assert.equal(new Set(manifest.ids).size,rs.length)
  for(const [id,h] of manifest.tasks??[])assert.equal(sha(bank.get(id)),h)
  const turns=rs.flatMap(r=>r.turns)
  const top=ledger(root+'/'+n+'/attempts.ndjson')
  assert.equal(turns.length,top.length)
  assert.ok(steps(rs).length<=manifest.cap)
  for(const [effort,x] of Object.entries(tally.byEffort)){
    const ss=turns.filter(t=>t.effort===effort).flatMap(t=>t.steps.map((s,i)=>({id:t.id,n:i,started:s.started,usage:s.usage})))
    const index=ledger(root+'/'+n+'/'+effort+'/attempts.ndjson')
    const key=o=>o.id+' '+o.n+' '+o.started
    assert.deepEqual(index.map(key).sort(),ss.map(key).sort())
    assert.equal(ss.length,x.calls)
    assert.equal(sum(ss,s=>s.usage?.prompt_tokens??0),x.input)
    assert.equal(sum(ss,s=>s.usage?.prompt_cache_hit_tokens??0),x.cached)
    assert.equal(sum(ss,s=>s.usage?.completion_tokens??0),x.output)
  }
  for(const t of turns){
    const row=top.find(x=>x.id===t.id)
    assert.equal(t.steps.length,row.n)
    assert.equal(t.effort,row.effort)
    assert.ok(t.opening.startsWith(manifest.bRead)||t.opening.startsWith(manifest.bWrite))
    assert.ok(!JSON.stringify(t).includes('"reasoning_content"'))
    assert.ok(!process.env.DEEPSEEK_API_KEY||!JSON.stringify(t).includes(process.env.DEEPSEEK_API_KEY))
    for(const s of t.steps){
      if(!s.usage){assert.ok(s.transport); continue}
      assert.equal(s.model,'deepseek-flash')
      const u=s.usage
      assert.equal(u.total_tokens,u.prompt_tokens+u.completion_tokens)
      assert.equal(u.prompt_tokens,u.prompt_cache_hit_tokens+u.prompt_cache_miss_tokens)
      const h=(new Date(s.started).getUTCHours()+8)%24
      assert.ok(h<9||h>=18||h>=12&&h<14,'check current price before rerunning')
    }
  }
}
function auditMemory(t,r){
  const ds=r.result.decisions
  assert.equal(ds.length,8)
  assert.equal(r.turns.length,8)
  for(const [i,d] of ds.entries()){
    const u=r.turns[i]
    if(d.phase==='write'){
      const z=checkBody(t,d.i,d.body)
      for(const k of Object.keys(z))assert.equal(d[k],z[k])
      assert.equal(d.pass,z.exact&&d.answer==='OK'&&(d.i!==2||d.raced))
    }else{
      assert.deepEqual(u.tools,['memory_read'])
      const q=t.queries.find(q=>q.after===d.i)
      assert.equal(q.question,u.question)
      assert.deepEqual(d.expected,q.want)
      assert.equal(d.pass,d.seen&&q.want.join('\n')===d.answer)
      assert.ok(!u.question.includes(q.want[0]))
    }
  }
  assert.equal(r.result.pass,r.result.guardOK&&ds.every(d=>d.pass))
}
function memoryStats(xs){
  const ds=xs.flatMap(r=>r.result.decisions),w=ds.filter(d=>d.phase==='write'),q=ds.filter(d=>d.phase==='read')
  const ok=(a,k)=>sum(a,x=>x[k])
  const last=xs.map(r=>r.result.decisions.at(-2))
  return {writes:w.length,completeWrites:ok(w,'pass'),exactSnapshots:ok(w,'exact'),completeFinal:ok(last,'exact'),retained:ok(last,'retained'),required:ok(last,'needed'),
    conflictOK:ok(w.filter(x=>x.i===2),'pass'),markerPreserved:ok(w.filter(x=>x.i===2),'marker'),guardOK:sum(xs,r=>r.result.guardOK),reads:q.length,readPass:ok(q,'pass'),correctFields:ok(q,'correct'),
    errors:group(xs.flatMap(r=>r.turns).filter(t=>t.error),t=>t.error,a=>a.length)}
}
for(const n of stages){
  const rs=fromRun(n)
  checkLedger(n,rs)
  for(const r of rs){
    const t=bank.get(r.task),last=r.turns.at(-1),z=r.result
    const delivered=z.delivered??last.answer?.trim()??''
    if(t?.kind==='memory')auditMemory(t,r)
    else if(t?.kind==='code'){
      const units=verifyCode(t,delivered)
      assert.equal(units.passed===units.total,z.pass)
      assert.deepEqual(compact(units),z.units)
    }else if(t)assert.equal(tableScore(t,delivered),z.pass,n+'/'+r.id)
    records.push({stage:n,id:r.id,arm:r.arm,kind:r.kind,task:r.task,round:r.round,
      ...stats([r]),efforts:r.turns.map(t=>t.effort),finish:r.turns.map(t=>t.error??'stop'),
      answer:z.delivered??last.answer,expected:t?.expected,tests:z.units,attempts:z.attempts,decisions:z.decisions})
  }
  const g={total:stats(rs),arms:arms(rs),kinds:group(rs,r=>r.kind,arms)}
  if(['memory','memdev','memfix'].includes(n))g.memory=group(rs,r=>r.arm,memoryStats)
  if(['tables','memory','repairs','external','invariance'].includes(n)){
    const baseline=n==='invariance'?'R':'B'
    g.pairs=Object.keys(g.arms).filter(k=>k!==baseline).map(k=>pair(rs,baseline,k))
  }
  if(['repairs','tables','external'].includes(n)){
    g.taskResults=group(rs,r=>r.task,xs=>group(xs,r=>r.arm,ys=>sum(ys,y=>y.result.pass)))
    g.detail=group(rs,r=>r.arm,xs=>{
      const tools=steps(xs).flatMap(s=>s.calls)
      return {passedTests:sum(xs,r=>r.result.units?.passed??0),allTests:sum(xs,r=>r.result.units?.total??0),
        firstPrompt:sum(xs,r=>r.turns[0].steps[0].usage?.prompt_tokens??0),
        nonJSON:xs.filter(r=>{if(n==='repairs')return false;try{JSON.parse(r.result.delivered);return false}catch{return true}}).length,
        executionErrors:tools.filter(c=>c.output.includes('"error"')).length,
        missedAfterCorrectTool:n==='repairs'?null:xs.filter(r=>!r.result.pass&&steps([r]).some(s=>s.calls.some(c=>{try{return eq(JSON.parse(c.output).value,bank.get(r.task).expected)}catch{return false}}))).length}
    })
  }
  if(n==='recovery'){
    const full=fromRun('repairs').map(r=>rs.find(y=>y.id===r.id)??r)
    g.after=group(full,r=>r.arm,a=>sum(a,r=>r.result.pass))
  }
  if(n==='rescue'){
    const checked=screening()
    const flagged=checked.filter(x=>x.flag).map(x=>x.source)
    const programs=fromRun('external').filter(r=>checked.some(x=>x.source===r.id))
    const rescore=arm=>sum(programs,r=>(rs.find(y=>y.result.source===r.id&&y.arm===arm)??r).result.pass)
    g.screen={n:programs.length,flagged:flagged.length,flaggedWrong:programs.filter(r=>flagged.includes(r.id)&&!r.result.pass).length,
      original:sum(programs,r=>r.result.pass),generic:rescore('generic'),reverse:rescore('reverse')}
  }
  info[n]=g
  all.push(...rs)
}
const ss=steps(all)
const usage=stats(all)
// Counts and costs can be added. A combined success rate over unlike tasks has no interpretation.
for(const key of ['pass','percent','perPass','completedAll','medianMs','p90Ms','errors'])delete usage[key]
const full={usage,fingerprints:group(ss.filter(s=>s.usage),s=>s.fingerprint,a=>a.length),maxCompletion:Math.max(...ss.map(x=>x.usage?.completion_tokens??0)),
  first:ss.map(s=>s.started).sort().at(0),last:ss.map(s=>s.started).sort().at(-1),cases:source.map(t=>({id:t.id,kind:t.kind,hash:sha(t),rows:t.rows?.length,ref:t.ref,oldPassed:t.pre,hidden:t.hidden?.length})),stages:info}
write('summary.json',full)
for(const part of ['read','write'])write('B-'+part+'.txt',fs.readFileSync('eval/flash-lab/results/focus-'+part+'.txt','utf8'))
write('versions.json',{
  designs:['seed','revise'].flatMap(n=>fromRun(n).map(r=>({stage:n,effort:r.arm,text:r.turns[0].answer}))),
  stages:Object.fromEntries(stages.map(n=>{
    const m=load(n+'/manifest')
    return [n,{started:m.started,settings:m.settings,plans:m.plans,variants:m.variants,fixed:m.fixed,tasks:m.tasks}]
  }))
})
write('records.jsonl',records.map(r=>JSON.stringify(r)).join('\n')+'\n')
console.log(usage,full.fingerprints,full.maxCompletion,full.first,full.last)
for(const [n,g] of Object.entries(info))console.log(n,g.total.n,g.total.requests,g.total.total,g.total.yuan,Object.entries(g.arms).map(([k,v])=>k+' '+v.pass+'/'+v.n).join('  '))
