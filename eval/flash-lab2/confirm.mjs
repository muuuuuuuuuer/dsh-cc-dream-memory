import {create,ordered,sha} from './engine.mjs'
import {tables,complex} from './ledger.mjs'
import {fixed,solve} from './strategy.mjs'
const name=process.argv[2]
if(!['tables','repairs'].includes(name)) throw Error('tables | repairs')
const code=name==='repairs'
const tasks=code?(await import('./historical.mjs')).historical():[...tables(false),...complex(false)]
const variants=code?{
  R:{form:'csv',efforts:['low','high']},H:{form:'nl',efforts:['high','max']}
}:{
  X:{form:'json',efforts:['low']},
  R:{form:'sample',efforts:['low','high']},
  H:{form:'sample',efforts:['high','max']}
}
const arms=['B','L','M','T','S','P',...Object.keys(variants)]
const jobs=ordered(tasks,arms,2)
for(const j of jobs)j.policy=variants[j.arm]
const {run}=create(name,{ids:jobs.map(j=>j.id),fixed,variants,tasks:tasks.map(t=>[t.id,sha(t)])},jobs.length*12)
await run(jobs,solve)
