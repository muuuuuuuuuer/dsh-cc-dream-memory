import {create,ordered,sha} from './engine.mjs'
import {tables,complex,tableQuestion,tableScore} from './ledger.mjs'
import {devFixes,codeQuestion} from './fixes.mjs'
import {helper,verifyCode} from './wasm.mjs'
const plans={
 B:['high',false,'nl'],L:['low',false,'nl'],M:['max',false,'nl'],
 T:['high',true,'nl'],F:['low',true,'nl'],S:['high',true,'csv'],P:['high',false,'csv']
}
const name=process.argv[2]
if(!['dev','challenge'].includes(name))throw Error('dev only')
const tasks=name==='challenge'?complex(true):[...tables(true),...devFixes()]
const jobs=ordered(tasks,Object.keys(plans),1)
const {run}=create(name,{ids:jobs.map(j=>j.id),plans,tasks:tasks.map(t=>[t.id,sha(t)])},jobs.length*12)
await run(jobs,async(j,r,ask)=>{
  const [effort,tools,form]=plans[j.arm],t=j.task
  const question=t.kind==='code'?codeQuestion(t,form):tableQuestion(t,form)
  const answer=await ask(r,effort,question,{tools:tools?[helper(t)]:[]})
  const units=t.kind==='code'?verifyCode(t,answer):null
  const pass=units?units.passed===units.total:tableScore(t,answer)
  return {pass,issue:pass?undefined:r.turns.at(-1).error??(units?'tests':'wrong'),units}
})
