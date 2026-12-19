import {create,ordered,sha} from './engine.mjs'
import {tables,complex} from './ledger.mjs'
import {devFixes} from './fixes.mjs'
import {solve} from './strategy.mjs'
const tasks=[...tables(true),...complex(true),...devFixes()]
const variants={
  X:{form:'json',efforts:['low']},
  Y:{form:'sample',efforts:['low']},
  R:{form:'sample',efforts:['low','high']},
  H:{form:'sample',efforts:['high','max']}
}
const jobs=ordered(tasks,Object.keys(variants),2)
for(const j of jobs){
  j.policy=variants[j.arm]
  if(j.task.kind==='code')j.policy={...j.policy,form:['X','H'].includes(j.arm)?'nl':'csv'}
}
const {run}=create('routeDev',{ids:jobs.map(j=>j.id),variants,tasks:tasks.map(t=>[t.id,sha(t)]),policies:jobs.map(j=>j.policy)},jobs.length*2)
await run(jobs,solve)
