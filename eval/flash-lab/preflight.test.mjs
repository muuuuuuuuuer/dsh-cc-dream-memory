import {test} from 'node:test'
import assert from 'node:assert/strict'
import {held,replay} from './cases.mjs'
import {dev} from './dev.mjs'
import {practice} from './practice.mjs'
import {encode,decode,event,policy} from './protocol.mjs'
import {sandbox} from '../adversarial-037/archive.mjs'
import {fixes,checkRepair} from './repair.mjs'
import {score} from './score.mjs'

test('independent IDs, deterministic tasks and valid payload sizes',()=>{
  const suite=[...held(),...replay()]
  assert.equal(held().length,48)
  assert.equal(new Set([...practice(),...suite].map(t=>t.id)).size,suite.length+practice().length)
  assert.deepEqual(suite,[...held(),...replay()])
  for(const t of suite){
    for(const lang of ['nl','v3']){
      const q=encode(t.rows,lang)
      assert.ok(Buffer.byteLength(JSON.stringify(q))<150000)
      assert.doesNotMatch(q,/DEEPSEEK_API_KEY|[a-z]:[\\/]users|\/home\//iu)
    }
    assert.ok(t.expected||t.kind==='code')
    if(t.expected)assert.equal(score(t,{turns:[{steps:[]}],initial:[],final:[],writes:[]}).pass,false)
  }
})
test('all structured wires round-trip, including continuations and escaped atoms',()=>{
  const lists=[...practice(),...held(),...replay()].flatMap(t=>[t.rows,...(t.relay?[t.relay]:[])])
  lists.push([['D','特殊%\r\n%20\n|x\nO 覆盖\n\n'],event('r3','X Y','甲','t','~','a\n "b" \\ %0A','r2')])
  for(const lang of ['v1','v2','v3']) for(const rows of lists) assert.deepEqual(decode(encode(rows,lang),lang),rows)
  for(const bad of ['X x','E id a b x ? 17','E i s','G a\nz']) assert.throws(()=>decode(bad,'v3'))
})
test('every broken expression fails at least one unit, reference implementations pass',()=>{
  const good=[
    /\b\d{1,2}:\d{2}\b|(?<![A-Za-z][-_])\b\d+(?:\.\d+)*\b/,
    /\bsteps? \d+(?:(?:\s*,\s*|\s+(?:and|or|to)\s+|\s*[-–]\s*)\d+)*\b|(?:见|重复|返回|回到)第?\s*\d+\s*步|第\s*\d+\s*步/,
    /^[ \t]*\|[ \t]*\d{1,3}[ \t]*(?=\|)/,
    /\[(?:exit[ \t]+(?:code|status)|退出码)[ \t]*[:：][ \t]*[+-]?\d+\]/,
    /(?<![\w.\/-])(?:wiki|project)_[a-z0-9_-]+\.md(?![\w.\/-])/,
    /(?<![\d:])(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?![\d:])/
  ]
  for(const [i,f] of fixes.entries()){
    assert.ok(checkRepair(i,f[3])<f[4].length)
    assert.equal(checkRepair(i,good[i].source),f[4].length)
  }
})
test('live plugin sandbox is scoped and race detection verifies stored content',async()=>{
  for(const task of held().filter(t=>t.data)){
    const env=await sandbox(task.data)
    try{
      const open=await env.promptFor(true,'lab',!!task.edit)
      assert.equal(open.system,policy('base',!!task.edit))
      const tools=env.reader(true,'lab')
      if(task.edit) {
        const read=()=>tools.find(t=>t.name==='memory_read').run({file:task.edit.file}).then(JSON.parse)
        const write=hash=>tools.find(t=>t.name==='memory_update').run({file:task.edit.file,expectedHash:hash,old_text:'B12',content:task.expected.split('|')[1]}).then(JSON.parse)
        const first=await read()
        assert.equal((await write(first.hash)).error,'STALE')
        const current=await read()
        if(task.edit.change) assert.equal((await write(current.hash)).ok,true)
        const r={initial:env.initial,final:await env.snapshot(),writes:env.writes,turns:[{answer:task.expected,steps:[]}]}
        assert.ok(score(task,r).pass)
        const saved=r.final.find(row=>row.file===task.edit.file)
        saved.body=saved.body.replace('周日停运','周日开工')
        assert.ok(!score(task,r).pass)
      } else {
        const output=await tools.find(t=>t.name==='archive_list').run({})
        assert.ok(output.includes(task.required[0]))
        assert.ok(!open.context.includes(task.required[1]))
      }
    }finally{await env.close()}
  }
})
test('development scorer accepts old facts only via plugin currentBody semantics',()=>{
  const task=dev().find(t=>t.id==='q08A')
  const r={initial:[{file:task.edit.file}],final:[{file:task.edit.file,body:task.edit.body+'\n\n- Superseded: 青禾直邮截单 14:00。'}],writes:[{actor:'other'},{actor:'lab',name:'memory_update',ok:true}],turns:[{answer:task.expected,steps:[]}]}
  assert.ok(score(task,r).pass)
  r.final[0].body=r.final[0].body.replace('M8','M1')
  assert.ok(!score(task,r).pass)
})
