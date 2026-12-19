import {create,ordered,sha} from './engine.mjs'
import {external} from './external.mjs'
import {fixed,solve} from './strategy.mjs'
const variants={
  X:{form:'json',efforts:['low']},
  R:{form:'sample',efforts:['low','high']},
  H:{form:'sample',efforts:['high','max']}
}
const tasks=external()
const jobs=ordered(tasks,['B','S','X','R','H'],2)
for(const j of jobs)j.policy=variants[j.arm]
const {run}=create('external',{ids:jobs.map(j=>j.id),fixed,variants,tasks:tasks.map(t=>[t.id,sha(t)])},jobs.length*12)
await run(jobs,solve)
