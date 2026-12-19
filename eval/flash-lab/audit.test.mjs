import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {rows,read,root,group,steps} from './stats.mjs'
import {stored,persistence} from './persistence.mjs'
import {held} from './cases.mjs'
import {event,encode,decode,system,defs} from './results/portable.mjs'
import {locked} from './lock.mjs'
import {prefix} from './protocol.mjs'

test('portable prompts and codec match the sealed protocol and preserve text',()=>{
  const selected=locked()
  assert.equal(system.read,prefix+'\n\n'+selected.readOnly)
  assert.equal(system.write,prefix+'\n\n'+selected.writable)
  assert.equal(defs.v3,selected.definition)
  const x=[event('a1','夜班','泵 7','阈值','=','5.4%'),event('a4','夜班','泵 7','阈值','-','6%','a3')]
  assert.equal(encode(x,'v3'),'E a1 夜班 "泵 7" 阈值 = 5.4%\nE a4 夜班 "泵 7" 阈值 - 6% a3')
  for(const r of [x,...held().map(t=>t.rows)])assert.deepEqual(decode(encode(r,'v3'),'v3'),r)
})
test('a no-op and one actual write are one mutation, swapped history is an error',()=>{
  const rs=rows('persist')
  const bank=persistence()
  const t=bank[5]
  const r=rs.find(x=>x.task===t.id&&x.lang==='v3'&&x.score.recall)
  const good=structuredClone(r)
  good.writes=[{actor:'lab',ok:true,name:'memory_update'},{actor:'lab',ok:true,name:'memory_update'}]
  good.turns[0].answer='OK'
  good.turns[0].steps=[{calls:[
    {name:'memory_read',args:{file:t.file},output:'{"ok":true}'},
    {name:'memory_update',output:'{"ok":true,"written":false,"unchanged":true}'},
    {name:'memory_update',output:'{"ok":true,"written":true}'}
  ]}]
  const state=good.final.find(x=>x.file===t.file)
  state.body=encode(t.wanted.map(v=>['E',v]),'v3')
  assert.equal(stored(t,good,true).pass,false)
  assert.equal(stored(t,good).pass,true)
  state.body=state.body.replace('= 43','= 66').replace('= 66\nE b185','= 43\nE b185')
  assert.equal(stored(t,good).pass,false)
})
test('raw sessions, token ledger and summary reconcile',()=>{
  const summary=JSON.parse(fs.readFileSync(new URL('results/summary.json',import.meta.url)))
  const receipts=[]
  for(const [s,stage] of Object.entries(summary.stages)){
    const rs=rows(s)
    const info=group(rs)
    assert.equal(info.tokens,stage.summary.tokens)
    assert.equal(info.pass,s==='persist'?Object.values(stage.original).reduce((a,g)=>a+g.pass,0):stage.summary.pass)
    receipts.push(...steps(rs))
    if(['dev','tune','select'].includes(s))continue
    for(const r of rs){
      assert.equal(r.turns.length<=2,true)
      if(r.kind==='persist'){
        assert.ok(!r.turns[1].tools.includes('memory_update'))
        const task=persistence().find(t=>t.id===r.task)
        const q=r.turns[1].question
        assert.equal(q,(defs[r.lang]?defs[r.lang]+'\n':'')+encode(task.next,r.lang))
        assert.deepEqual(q.match(/b\d{3}/gu),['b186',task.next[2][1][6],'b187'])
        for(const v of task.expected.split('|'))assert.ok(!(q+r.turns[1].opening).includes(v.split('@')[1]))
      }
    }
  }
  for(const stage of ['seed','revise','revise2'])receipts.push(...read(stage,'design').steps)
  for(const row of read('meter','totals').records)receipts.push(...read('meter',row.id).steps)
  assert.equal(receipts.length,summary.overall.requests)
  assert.equal(receipts.reduce((s,x)=>s+(x.usage?.total_tokens??0),0),summary.overall.tokens)
  assert.equal(receipts.filter(r=>!r.usage).length,summary.overall.lost)
  assert.ok(receipts.every(r=>!r.usage||r.model==='deepseek-flash'))
  for(const s of Object.keys(summary.stages)){
    const f=read(s,'frozen')
    for(const id of f.order){
      const path=root+s+'/'+id+'.json'
      const text=fs.readFileSync(fs.existsSync(path)?path:root+s+'/interrupted-'+id+'.json','utf8')
      assert.ok(!text.includes('"reasoning_content"'))
      assert.ok(!process.env.DEEPSEEK_API_KEY||!text.includes(process.env.DEEPSEEK_API_KEY))
    }
  }
})
