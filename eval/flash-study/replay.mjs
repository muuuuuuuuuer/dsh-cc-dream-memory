// Opt-in execution of the released H programs in QuickJS/WASM. No API key needed.
import assert from 'node:assert/strict'
import {isDeepStrictEqual as eq} from 'node:util'
import {jsonl,index,trialFor,tasks,answers,parse} from './src/read.mjs'
import {calculate} from './src/calculator.mjs'

const programs=index(jsonl('programs'),p=>p.stage+'/'+p.id)
const score={}
let attempts=0
for(const [id,p] of programs){
  const r=trialFor(p)
  assert.equal(r.arm,'H')
  const t=tasks.get(r.task)
  let i=0
  const result=await calculate({
    goal:t.goal,rows:t.rows,shape:Array.isArray,
    chat:async()=>{
      assert.ok(i<p.code.length,'No recorded candidate left for '+id)
      attempts++
      return {answer:p.code[i++]}
    }
  })
  assert.equal(i,p.code.length)
  assert.ok(result.ok,id)
  assert.deepEqual(result.value,parse(answers.get(id).output),id)
  const passed=eq(result.value,t.expected)
  assert.equal(passed,r.pass==='1',id)
  const s=score[r.stage]??={passed:0,runs:0}
  s.runs++
  s.passed+=Number(passed)
}
assert.deepEqual(score,{tables:{passed:32,runs:32},external:{passed:12,runs:16}})
assert.equal(attempts,49)
console.table(score)
console.log('49 recorded programs, 48 results matched, including 4 incorrect answers. No live calls.')
