import {create,ordered,sha} from './engine.mjs'
import {memoryCases,play} from './memory.mjs'
const name=process.argv[2]
if(!['memdev','memfix','memory'].includes(name))throw Error('memdev | memfix | memory')
const plans={B:{mode:'nl',writer:'high',reader:'high'},J:{mode:'csv',writer:'high',reader:'high'},
 K:{mode:'ids',writer:'high',reader:'high'},Q:{mode:'ids',writer:'low',reader:'low'}}
if(name!=='memdev'&&name!=='memfix')plans.A={mode:'rebase',writer:'low',reader:'high'}
const tasks=memoryCases(name!=='memory')
const jobs=ordered(tasks,Object.keys(plans),name==='memory'?2:1)
const {run}=create(name,{ids:jobs.map(j=>j.id),plans,tasks:tasks.map(t=>[t.id,sha(t)])},jobs.length*8*12)
await run(jobs,(j,r,ask)=>play(j.task,r,ask,plans[j.arm]))
