import fs from 'node:fs'
import {score} from './score.mjs'
import {dev} from './dev.mjs'
import {policies,defs} from './protocol.mjs'
import {root as dir} from './stats.mjs'
const read=name=>JSON.parse(fs.readFileSync(dir+'dev/'+name+'.json'))
const {arms,order}=read('frozen'),tasks=dev()
const out=[JSON.stringify({arms,gate:policies.gate,state:policies.state,v1:defs.v1}),
'每次最多6轮24次工具。q02查单条，q03串联多跳，q05当前特批逐字输出，q08并发写，log长记录；每题两实例。列依次为任务、通过、请求数、工具数、总Token、拿到目标证据的工具序号(从0起，仅q02)。']
for(const id of order){
  const r=read(id),t=r.turns[0],s=score(tasks.find(a=>a.id===r.task),r)
  if(r.score.pass!==s.pass) console.log('rescore',id,r.score,s)
  out.push([id,s.issue??'pass',t.steps.length,t.steps.flatMap(a=>a.calls).length,t.steps.reduce((sum,a)=>sum+a.usage.total_tokens,0),s.evidence].join(' '))
}
if(dir==='eval/runs/flash-lab/') out.push('q05失败时把当次特批当作待证实历史。q08部分任务落盘正确但没有及时交卷。')
fs.writeFileSync(dir+'dev-feedback.txt',out.join('\n'),{flag:'wx'})
console.log(out.slice(1).join('\n'))
