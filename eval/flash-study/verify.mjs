// This script reads data only. It never evaluates generated programs or calls an API.
import assert from 'node:assert/strict'
import {isDeepStrictEqual as eq} from 'node:util'
import {answers,csv,key,parse,tasks,trialFor,trials,index} from './src/read.mjs'
import {reference} from './src/reference.mjs'

const calls=csv('requests')
index(calls,r=>key(r)+'/'+r.turn+'/'+r.call)
const receipts=Object.groupBy(calls,key)
assert.equal(Object.keys(receipts).length,trials.size)
for(const r of trials.values()) {
  assert.ok(receipts[key(r)]?.length,'Missing request for '+key(r))
  assert.ok(['0','1',''].includes(r.pass))
  assert.equal(r.pass==='', ['overhead','design'].includes(r.family))
}
function cost(rows) {
  let input=0,cached=0,output=0,lost=0
  for(const r of rows) {
    assert.ok(trials.has(key(r)))
    if(r.input==='') {
      assert.equal(r.cached+r.output,'')
      lost++
      continue
    }
    for(const v of [r.input,r.cached,r.output])assert.match(v,/^\d+$/u)
    assert.ok(+r.cached<=+r.input)
    input+=+r.input
    cached+=+r.cached
    output+=+r.output
  }
  return {requests:rows.length,lost,input,cached,output,tokens:input+output,
    yuan:+((50*(input-cached)+cached+200*output)/50000000).toFixed(8)}
}
const total=cost(calls)
assert.deepEqual([total.requests,total.lost,total.tokens],[6957,5,25086063])
console.table({phase1:cost(calls.filter(r=>r.phase==='1')),phase2:cost(calls.filter(r=>r.phase==='2')),combined:total})

const all=[...trials.values()]
const choose=(stage,arm,phase='2')=>all.filter(r=>r.phase===phase&&r.stage===stage&&(!arm||r.arm===arm))
const stats=rs=>({passed:rs.filter(r=>r.pass==='1').length,n:rs.length,...cost(rs.flatMap(r=>receipts[key(r)]))})
const byArm=(stage,p='2')=>Object.fromEntries(Object.entries(Object.groupBy(choose(stage,null,p),r=>r.arm)).sort().map(([k,g])=>[k,stats(g)]))
const examples=new Set()
for(const t of tasks.values()) assert.deepEqual(reference(t),t.expected,t.id)
for(const a of answers.values()){
  const r=trialFor(a)
  assert.ok(['tables','external'].includes(a.stage))
  assert.equal(eq(parse(a.output),tasks.get(r.task).expected),r.pass==='1',a.id)
  examples.add(r.task)
}
assert.equal(examples.size,24)
assert.equal(answers.size,368)
for(const stage of ['tables','external']){
  const group=choose(stage)
  for(const r of group)assert.ok(answers.has(stage+'/'+r.id))
  const b=choose(stage,'B'), h=choose(stage,'H')
  const matched=rs=>new Set(rs.map(r=>r.task+'/'+r.round))
  assert.deepEqual(matched(b),matched(h))
  assert.equal(matched(b).size,b.length)
  assert.equal(h.length,b.length)
  assert.equal(new Set(h.map(r=>r.task)).size*2,h.length)
  const gains=[...new Set(b.map(r=>r.task))].map(id=>{
    const count=rs=>rs.filter(r=>r.task===id&&r.pass==='1').length
    return count(h)-count(b)
  })
  const w=gains.filter(d=>d>0).length,l=gains.filter(d=>d<0).length
  const saving=100*(1-stats(h).tokens/stats(b).tokens)
  console.log(stage,{winsByTask:w,lossesByTask:l,tiesByTask:gains.length-w-l,savedPct:saving.toFixed(2)})
  console.table(byArm(stage))
}
assert.deepEqual(['B','H'].map(k=>stats(choose('tables',k)).passed),[28,32])
assert.deepEqual(['B','H'].map(k=>stats(choose('external',k)).passed),[7,12])
// Diagnostic only. Strip array delimiters and whitespace, preserving numbers, strings and order.
const sequence=s=>s.replace(/[\[\]\s]/gu,'')
const formatOnly=choose('tables','B').filter(r=>r.pass==='0'&&
  sequence(answers.get('tables/'+r.id).output)===sequence(JSON.stringify(tasks.get(r.task).expected)))
assert.deepEqual(formatOnly.map(r=>r.id).sort(),['rec1-1-B','rec2-2-B','rec4-1-B'])
console.log('B differences confined to array delimiters:',formatOnly.map(r=>r.id))
for(const [stage,phase] of [['held','1'],['repairs','2'],['memory','2'],['invariance','2'],['rescue','2']]){
  console.log('Recorded scores:',stage)
  console.table(byArm(stage,phase))
}
const long=choose('held',null,'1').filter(r=>r.family==='long')
const merged=arms=>stats(long.filter(r=>arms.includes(r.arm)))
console.log('Long logs, phase 1')
console.table({nl:merged('AB'),v3:merged('CD')})
console.log('Verified the accounting ledger, 24 reference keys and 368 response scores.')
