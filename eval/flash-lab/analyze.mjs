// Offline only. No access to keys, model calls or production archives.
import fs from 'node:fs'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {groups,group,rows,steps,root,read,cost,sum,runName} from './stats.mjs'
import {score} from './score.mjs'
import {held,replay} from './cases.mjs'
import {practice} from './practice.mjs'
import {transfer} from './transfer.mjs'
import {persistence,stored,writerRequest} from './persistence.mjs'
import {currentBody} from '../../src/memory-body.js'
import {fixes} from './repair.mjs'
import {locked} from './lock.mjs'
import {prefix,policy,defs,encode,decode} from './protocol.mjs'
const dest=runName==='flash-lab'?'eval/flash-lab/results/':root+'results/'
fs.mkdirSync(dest,{recursive:true})
const write=(name,obj)=>fs.writeFileSync(dest+name,typeof obj==='string'?obj:JSON.stringify(obj,null,2)+'\n')
const sha=x=>createHash('sha256').update(x).digest('hex')
const by=(rs,fn,f)=>Object.fromEntries(Object.entries(Object.groupBy(rs,fn)).map(([k,a])=>[k,f(a)]))
const count=(rs,f)=>rs.filter(f).length
const round=x=>Math.round(x*100)/100

// Pair within task and repeat, then resample entire tasks, preserving repeat correlations.
function pair(rs,a,b){
  const changes=[]
  let win=0,loss=0
  for(const points of Object.values(Object.groupBy(rs,r=>r.task))){
    const delta=Object.values(Object.groupBy(points,r=>r.round)).map(xs=>{
      const y=k=>Number(xs.find(r=>r.arm===k).score.pass)
      const d=sum([...b],y)/b.length-sum([...a],y)/a.length
      if(d>0)win++
      if(d<0)loss++
      return d
    })
    changes.push(sum(delta,x=>x)/delta.length)
  }
  let seed=398171
  const boot=Array.from({length:10000},()=>{
    let s=0
    for(let i=0;i<changes.length;i++){
      seed=(Math.imul(seed,1664525)+1013904223)>>>0
      s+=changes[Math.floor(seed*changes.length/4294967296)]
    }
    return s*100/changes.length
  }).sort((x,y)=>x-y)
  return {a,b,improved:win,worse:loss,deltaPP:round(100*sum(changes,x=>x)/changes.length),interval:[round(boot[249]),round(boot[9749])]}
}
function diagnostics(rs,bank){
  const codec=rs.flatMap(r=>r.codec)
  const races=rs.filter(r=>r.kind==='race')
  const memory=rs.filter(r=>r.kind==='relay')
  const calls=r=>steps([r]).flatMap(s=>s.calls)
  const stale=r=>calls(r).some(c=>c.name==='memory_update'&&c.output.includes('"STALE"'))
  const lookups=rs.filter(r=>r.kind==='lookup')
  const repairs=rs.filter(r=>r.kind==='code')
  const first=rs.map(r=>r.turns[0].steps[0]).filter(s=>s.usage)
  const extra=rs.flatMap(r=>steps([r]).slice(1))
  const second=rs.flatMap(r=>r.turns.slice(1).flatMap(t=>t.steps))
  const present=(t,answer)=>t.expected.split('|').map(x=>x.split('@')[1]).every((x,i)=>answer.split('|')[i]?.split('@')[1]===x)
  const allPass=count(Object.values(Object.groupBy(rs,r=>r.task)),arr=>arr.every(r=>r.score.pass))
  return {issues:by(rs,r=>r.score.issue??'pass',a=>a.length),allPass,
    first:cost(first),extra:cost(extra),second:cost(second),
    definitionTokenDelta:sum(rs,r=>(defs[r.lang]?{v1:76,v2:73,v3:68}[r.lang]:0)*steps([r]).filter(s=>s.usage).length),
    codec:{encMs:sum(codec,c=>c.encMs),decMs:sum(codec,c=>c.decMs),bytes:sum(codec,c=>c.bytes),rows:sum(codec,c=>c.rows)},
    lookups:{evidence:count(lookups,r=>r.score.evidence),delivered:count(lookups,r=>r.score.pass)},
    tools:by(steps(rs).flatMap(s=>s.calls),c=>c.name,a=>a.length),
    race:{stateOK:count(races,r=>r.score.ok),delivered:count(races,r=>r.score.pass),stale:count(races,stale),recovered:count(races,r=>stale(r)&&r.score.pass)},
    handoff:{sent:count(memory,r=>!!r.turns[0].answer),valid:count(memory,r=>r.valid),
      sourceIDs:count(memory,r=>present(bank.get(r.task),r.turns[1]?.answer?.trim()??'')),
      literal:count(memory,r=>/^闸值@.*\|流速@.*\|水位@/u.test(r.turns[1]?.answer?.trim()??'')),
      chars:sum(memory,r=>r.length??0),pass:count(memory,r=>r.score.pass)},
    persistence:{persisted:count(rs,r=>r.kind==='persist'&&r.score.ok),ack:count(rs,r=>r.score.ack),recalled:count(rs,r=>r.score.recall),
      protocolExact:count(rs,r=>{
        if(r.kind!=='persist'||r.lang!=='v3')return false
        const t=bank.get(r.task)
        try {
          const records=decode(currentBody(r.final.find(x=>x.file===t.file).body).trim(),'v3')
          return records.length===4&&t.wanted.every(v=>records.some(([k,x])=>k==='E'&&JSON.stringify(v)===JSON.stringify(x)))
        } catch {return false}
      })},
    tests:sum(repairs,r=>fixes[bank.get(r.task).check][4].length),passedTests:sum(repairs,r=>r.score.units)}
}
const selected=locked()
const bank=new Map([...practice(),...held(),...replay(),...transfer(),...persistence()].map(t=>[t.id,t]))
const stages={},all=[],cases=[]
const meter=read('meter','totals').records
for(const row of meter)assert.equal(row.delta,{v1:76,v2:73,v3:68,none:0}[row.lang])
const detail={}
for(const name of ['seed','revise','revise2','meter']){
  const traces=name==='meter'?meter.map(r=>read(name,r.id)):[read(name,'design')]
  const ss=traces.flatMap(t=>t.steps)
  assert.equal(ss.length,fs.readFileSync(root+name+'/attempts.ndjson','utf8').trim().split('\n').length)
  detail[name]=cost(ss)
  all.push(...ss)
}
for(const name of ['dev','tune','select','held','replay','budget','transfer','persist','codebudget']){
  const f=read(name,'frozen'),rs=rows(name)
  const primary=['held','replay','budget','transfer','persist','codebudget'].includes(name)
  if(primary){
    assert.deepEqual(f.arms,selected.arms)
    assert.equal(f.sources['eval/flash-lab/protocol.mjs'],selected.script)
    assert.equal(rs.length,f.tasks.length*4*f.settings.rounds)
    assert.equal(new Set(rs.map(r=>r.id)).size,rs.length)
  }
  for(const [k,h] of f.tasks)assert.equal(sha(JSON.stringify(bank.get(k))),h)
  for(const r of rs){
    const t=bank.get(r.task)
    const [p,l]=f.arms[r.arm]
    assert.equal(p,r.p)
    assert.equal(l,r.lang)
    if(primary){
      const s=t.next?stored(t,r,runName==='flash-lab'):score(t,r)
      assert.deepEqual(JSON.parse(JSON.stringify(s)),r.score)
      if(t.next){r.original=r.score;r.score=stored(t,r)}
      for(const [i,u] of r.turns.entries())assert.equal(u.opening.split('\n\n<memory-context>')[0],policy(p,!!t.edit||!!t.next&&i===0))
      const expectedRows=t.next?writerRequest(t,l):t.relay?t.rows.concat([['O','只交接所需信息，最多360个Unicode字符。'+(l==='nl'?'用中文短句。':'用上面的行协议，只发 E 事件行。')]]):t.rows
      const rendered=encode(expectedRows,l)
      assert.equal(r.turns[0].question,(defs[l]?defs[l]+'\n':'')+rendered)
      if(l!=='nl')assert.deepEqual(decode(rendered,l),expectedRows)
      if(r.turns[1]){
        const next=t.next??[t.relay[0],['M',[...r.turns[0].answer].slice(0,360).join('')],...t.relay.slice(1)]
        assert.equal(r.turns[1].question,(defs[l]?defs[l]+'\n':'')+encode(next,l))
      }
    }
    const ans=r.turns.at(-1).answer??null
    cases.push({stage:name,id:r.id,task:r.task,round:r.round,arm:r.arm,kind:r.kind,prompt:p,language:l,
      ...r.score,original:r.original,...cost(steps([r])),finish:r.turns.at(-1).error??'stop',expected:t.expected??'unit tests',
      answer:ans,handoff:t.relay?r.turns[0].answer:t.next?currentBody(r.final.find(x=>x.file===t.file)?.body):undefined,wireValid:r.valid})
  }
  const ss=steps(rs)
  all.push(...ss)
  const stage={arms:f.arms,summary:group(rs),groups:groups(rs),policies:groups(rs,'p'),kinds:by(rs,r=>r.kind,a=>groups(a))}
  if(primary){
    for(const same of Object.values(Object.groupBy(rs,r=>r.task)))assert.equal(new Set(same.map(r=>r.turns[0].schema)).size,1)
    stage.pairs=['A/B','A/C','A/D','B/D','C/D','AC/BD','AB/CD'].map(x=>pair(rs,...x.split('/')))
    stage.diagnostics=by(rs,r=>r.arm,a=>diagnostics(a,bank))
    stage.byKind=by(rs,r=>r.kind,a=>by(a,r=>r.arm,b=>diagnostics(b,bank)))
    if(name==='held'){
      stage.withoutRelay=groups(rs.filter(r=>r.kind!=='relay'))
      stage.codeFirst=groups(rs.filter(r=>r.kind==='code'&&r.round===1))
      stage.budgetFirst=groups(rs.filter(r=>['math','plan'].includes(r.kind)&&r.round===1))
      stage.longFirstPrompt=by(rs.filter(r=>r.kind==='long'),r=>r.arm,a=>a.map(r=>r.turns[0].steps[0].usage?.prompt_tokens))
      stage.toolsOnly=groups(rs.filter(r=>['lookup','race'].includes(r.kind)))
    }
    if(name==='persist')stage.original=groups(rs.map(r=>({...r,score:r.original})))
  }
  stages[name]=stage
  console.log(name,stage.summary.pass+'/'+rs.length,ss.length)
}
const summary={overall:cost(all),fingerprints:by(all.filter(s=>s.usage),s=>s.fingerprint,a=>a.length),
  dateFirst:all.map(s=>s.started).sort().at(0),dateLast:all.map(s=>s.started).sort().at(-1),
  designAndCalibration:detail,stages}
write('summary.json',summary)
write('cases.jsonl',cases.map(x=>JSON.stringify(x)).join('\n')+'\n')
for(const p of ['base',selected.selected])for(const w of [true,false])write(p+'-'+(w?'write':'read')+'.txt',prefix+'\n\n'+policy(p,w))
write('legend.txt',defs.v3)
// Distribute the exact tested codec without depending on a particular plugin checkout.
const source=fs.readFileSync(new URL('./protocol.mjs',import.meta.url),'utf8')
assert.equal(sha(source),selected.script)
const bundle="import assert from 'node:assert/strict'\nexport const system = "+JSON.stringify({
  read:prefix+'\n\n'+selected.readOnly,write:prefix+'\n\n'+selected.writable
},null,2)+'\n'+source.slice(source.indexOf('const tags ='))
write('portable.mjs',bundle)
write('versions.json',{selection:read('','selection'),meter,designs:['seed','revise','revise2'].map(i=>read(i,'design').answer??'length'),policies:Object.fromEntries(['base','gate','state','deliver','lean','short','focus'].map(p=>[p,policy(p,false)])),defs})
console.log(summary.overall,summary.fingerprints)
console.table(stages.held.groups)
console.table(stages.held.pairs)
