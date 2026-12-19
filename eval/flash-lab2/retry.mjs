// Sensitivity check only: fresh starts for every transport failure, no best-of sampling.
import {create,fromRun,load,sha} from './engine.mjs'
import {historical} from './historical.mjs'
import {solve} from './strategy.mjs'
const source='repairs'
const old=load(source+'/manifest')
const tasks=historical()
const jobs=fromRun(source).filter(r=>r.turns.some(t=>t.steps.some(s=>!!s.transport))).map(r=>({
 id:r.id,task:tasks.find(t=>t.id===r.task),round:r.round,arm:r.arm,policy:old.variants[r.arm]
}))
if(!jobs.length)throw Error('no lost requests')
const {run}=create('recovery',{ids:jobs.map(j=>j.id),source,tasks:tasks.map(t=>[t.id,sha(t)]),variants:old.variants},jobs.length*12)
await run(jobs,solve)
