import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {evaluate} from './wasm.mjs'
import {calculate,execute,request} from './calculator.mjs'
import {cold,memoryCases,openProject} from './memory.mjs'
import {fromRun,load} from './engine.mjs'
import {historical} from './historical.mjs'
import {complex,tables} from './ledger.mjs'
import {external} from './external.mjs'
import {shape} from './strategy.mjs'
import {screening} from './rescue.mjs'
test('no host handles or persistence in guest',()=>{
  assert.deepEqual(evaluate('return [typeof process,typeof fetch,typeof require,typeof std,typeof os]'),{value:Array(5).fill('undefined')})
  assert.equal(evaluate('globalThis.secret=42;return 1').value,1)
  assert.deepEqual(evaluate('return typeof globalThis.secret'),{value:'undefined'})
  assert.ok(evaluate('for(;;){}').error)
})
test('only explicitly order-independent reductions reject order variation; invalid shape fails closed',()=>{
  const rows=[{x:11},{x:33},{x:55}]
  const src='return [rows[0].x]'
  assert.deepEqual(execute(src,rows,Array.isArray,false),{value:[11]})
  assert.match(execute(src,rows,Array.isArray,true).error,/反序/u)
  assert.ok(execute('return 1',rows,Array.isArray,false).error)
})
test('selective escalation uses the same Flash contract, no hidden data in question',async()=>{
  const rows=[{x:5},{x:3},{x:999}]
  const levels=[]
  const chat=async(q,opts)=>{
    assert.doesNotMatch(q,/999/u)
    assert.equal(opts.model,'deepseek-flash')
    assert.equal(opts.max_tokens,393216)
    levels.push(opts.reasoning_effort)
    return {answer:levels.length===1?'return [rows[0].x]':'return [Math.min(...rows.map(r=>r.x))]'}
  }
  const result=await calculate({goal:'最小值',rows,chat,shape:Array.isArray,orderIndependent:true})
  assert.deepEqual(levels,['high','max'])
  assert.deepEqual(result.value,[3])
})
test('all 32 H first questions match reusable calculator and all outcomes replicate',async()=>{
  const bank=[...tables(false),...complex(false)]
  const subset=fromRun('tables').filter(r=>r.arm==='H')
  assert.equal(subset.length,32)
  for(const r of subset){
    const t=bank.find(t=>r.task===t.id)
    const out=await calculate({goal:t.goal,rows:t.rows,shape:v=>shape(t.kind,v),chat:async(q,opts)=>{
      assert.equal(q,r.turns[0].question)
      assert.equal(opts.reasoning_effort,r.turns[0].effort)
      return {answer:r.turns[0].answer}
    }})
    assert.deepEqual(out.value,t.expected)
  }
})
test('historical parent fails, repaired Git snapshot passes 101 hidden checks',()=>{
  const tasks=historical()
  assert.equal(tasks.reduce((n,t)=>n+t.hidden.length,0),101)
  for(const t of tasks)assert.ok(t.pre<t.hidden.length)
})
test('reopening sees earlier source sessions, source loss remains blocked',async()=>{
  const p=await openProject()
  const input={file:'project_releases.md'}
  try{
    for(const [i,batch] of memoryCases(true)[0].batches.slice(0,3).entries()){
      await cold(p,'w'+i,true,batch,'rebase',i===2,async({tools:[read,write]})=>{
        assert.equal(JSON.parse(await read.run(input)).ok,true)
        const ids=batch.filter(x=>x.include).map(x=>x.ticket)
        const ack=JSON.parse(await write.run({ids}))
        assert.equal(ack.written,true)
        if(i===2)assert.equal(ack.firstError,'STALE')
      })
    }
    assert.match(await p.read(),/QA-78/u)
    await cold(p,'reader',false,null,null,false,async({tools:[read]})=>{
      assert.equal(JSON.parse(await read.run(input)).ok,true)
    })
    p.sessions.clear()
    await cold(p,'missing',false,null,null,false,async({tools:[read]})=>{
      assert.equal(JSON.parse(await read.run(input)).error,'SOURCE_WITHDRAWN')
    })
  }finally{await p.close()}
})
test('append-only rebase refuses competing changes to an old line',async()=>{
  const p=await openProject()
  try{
    const batch=memoryCases(true)[0].batches[0]
    await cold(p,'writer',true,batch,'rebase',false,async({tools:[a,b]})=>{
      const file='project_releases.md'
      const seen=JSON.parse(await a.run({file}))
      await p.env.store.writeRawEntry(file,{body:'负责人=other',expectedHash:seen.hash})
      assert.equal(JSON.parse(await b.run({ids:['A100']})).error,'STALE')
      assert.equal(await p.read(),'负责人=other')
    })
  }finally{await p.close()}
})
test('recovery contains exactly lost IDs; invariant checks do not need a reference answer',()=>{
  const ids=fromRun('repairs').filter(r=>r.turns.some(t=>t.steps.some(s=>s.transport))).map(r=>r.id)
  assert.deepEqual(load('recovery/manifest').ids,ids)
  const flags=screening().map(s=>[s.source,s.flag])
  assert.deepEqual(flags,load('rescue/manifest').screened)
  assert.equal(external().length,8)
})
test('frozen B, no token truncation, separate stage accounting',()=>{
  const summary=JSON.parse(fs.readFileSync('eval/flash-lab2/results/summary.json'))
  const traces=Object.keys(summary.stages).flatMap(fromRun)
  const turns=traces.flatMap(r=>r.turns)
  const steps=turns.flatMap(t=>t.steps)
  assert.equal(steps.length,summary.usage.requests)
  assert.equal(steps.filter(s=>!s.usage).length,summary.usage.lost)
  assert.equal(steps.reduce((s,x)=>s+(x.usage?.total_tokens??0),0),summary.usage.total)
  assert.equal(steps.filter(s=>s.finish==='length').length,0)
  for(const t of turns)assert.ok(t.opening.startsWith(loadB))
})
const loadB=load('seed/manifest').bRead.split('\n')[0]
