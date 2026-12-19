import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {isDeepStrictEqual} from 'node:util'
import {sandbox} from '../adversarial-037/archive.mjs'
import {protocol,makeDriver} from '../adversarial-037/model.mjs'
import {policy,encode,decode,defs} from './protocol.mjs'
import {dev} from './dev.mjs'
import {practice} from './practice.mjs'
import {score} from './score.mjs'
import {locked} from './lock.mjs'
import {root} from './stats.mjs'
import {held,replay} from './cases.mjs'
import {transfer} from './transfer.mjs'
import {persistence,writerRequest,stored} from './persistence.mjs'

const [phase,flag] = process.argv.slice(2)
const test=['held','replay','budget','transfer','persist','codebudget'].includes(phase)
if ((!test&&!['dev','tune','select'].includes(phase)) || flag!=='--live') throw Error('stage --live required')
const dir=root+phase
const arms=test?locked().arms:phase==='dev'?{A:['base','nl'],B:['gate','nl'],S:['state','nl'],C:['base','v1'],D:['state','v1']}:
  phase==='tune'?{A:['base','nl'],B:['deliver','nl'],S:['lean','nl'],C:['base','v2'],D:['deliver','v2'],V:['base','v1']}:
  {A:['base','nl'],B:['focus','nl'],S:['short','nl'],C:['base','v3'],D:['focus','v3'],T:['short','v3']}
const tasks=phase==='codebudget'?held().filter(t=>t.kind==='code'):phase==='persist'?persistence():phase==='budget'?held().filter(t=>['math','plan'].includes(t.kind)):
  phase==='transfer'?transfer():phase==='held'?held():phase==='replay'?replay():phase==='dev'?dev():practice()
const rounds=phase.endsWith('budget')?1:test?3:phase==='select'?2:1
const settings={...protocol,maxCalls:6,maxTools:24,perCall:test?8192:6144,outputBudget:12288,rounds,concurrency:test?24:16,stageCostLimitMicros:null}
if(phase.endsWith('budget'))Object.assign(settings,{perCall:32768,outputBudget:32768,timeout:480000})
const jobs=[]
for (let round=1;round<=rounds;round++) for(const [i,task] of tasks.entries()) {
  const keys=Object.keys(arms)
  for(let j=0;j<keys.length;j++) {
    const arm=keys[(j+i+round)%keys.length]
    jobs.push({arm,task,round,id:[task.id,round,arm].join('-')})
  }
}
const cap=jobs.reduce((n,j)=>n+(j.task.data?settings.maxCalls:1)+(j.task.relay?1:0)+(j.task.next?settings.maxCalls:0),0)
const sha=x=>createHash('sha256').update(x).digest('hex')
const files=['eval/flash-lab','eval/adversarial-037','src'].flatMap(d=>fs.readdirSync(d).filter(f=>/\.(m?js|json)$/.test(f)).map(f=>path.posix.join(d,f)))
const frozen={phase,settings,arms,cap,started:new Date(),tasks:tasks.map(t=>[t.id,sha(JSON.stringify(t))]),order:jobs.map(j=>j.id),sources:Object.fromEntries(files.map(f=>[f,sha(fs.readFileSync(f))]))}
fs.mkdirSync(dir)
function save(id,data){fs.writeFileSync(dir+'/'+id+'.json',JSON.stringify(data)+'\n',{flag:'wx'})}
save('frozen',frozen)
fs.writeFileSync(dir+'/attempts.ndjson','',{flag:'wx'})
const driver=makeDriver(dir,cap,0,settings)
async function run({id,arm,round,task}) {
  const [p,lang]=arms[arm]
  const env=task.data?await sandbox(task.data):null
  const r={id,arm,round,task:task.id,kind:task.kind,p,lang,turns:[],codec:[]}
  try {
    const writable=!!(task.edit||task.next)
    const opening=env?await env.promptFor(true,'lab',writable):{system:policy('base',false),context:''}
    assert.equal(opening.system,policy('base',writable))
    const tools=env?env.reader(true,'lab'):[]
    const ask=async(rows,available=[],context=opening,write=writable)=>{
      let start=performance.now()
      const wire=encode(rows,lang)
      const mid=performance.now()
      const back=lang==='nl'?null:decode(wire,lang)
      const end=performance.now()
      if (back) assert.ok(isDeepStrictEqual(rows,back))
      const intro=defs[lang]??''
      const question=(intro?intro+'\n':'')+wire
      r.codec.push({encMs:mid-start,decMs:back?end-mid:0,bytes:Buffer.byteLength(wire),definitionBytes:Buffer.byteLength(intro),rows:rows.length})
      const trace={}
      r.turns.push(trace)
      try {await driver.model(trace,id,question,{...context,system:policy(p,write)},available)}
      catch(e) {
        if(test&&['fetch failed','TimeoutError'].includes(e.name==='TimeoutError'?e.name:e.message)){
          const last=trace.steps.at(-1)
          if(!last||last.usage)throw e
          last.transport=e.cause?.code??e.name
          trace.error='transport'
          return
        }
        if(!['request limit','tool limit','output limit','context or output budget','incomplete response'].includes(e.message)) {
          save('interrupted-'+id,r)
          throw e
        }
        trace.error=e.message
      }
      return trace.answer
    }
    if(task.next){
      await ask(writerRequest(task,lang),tools.filter(t=>['memory_read','memory_update'].includes(t.name)))
      const second=await env.promptFor(true,'receiver',false)
      assert.equal(second.system,policy('base',false))
      await ask(task.next,env.reader(true,'receiver').filter(t=>['memory_read','memory_search'].includes(t.name)),second,false)
    } else if(task.relay) {
      const format=lang==='nl'?'用中文短句。':'用上面的行协议，只发 E 事件行。'
      const message=await ask([...task.rows,['O','只交接所需信息，最多360个Unicode字符。'+format]])
      if(message) {
        r.length=[...message].length
        const forwarded=[...message].slice(0,360).join('')
        if(lang!=='nl') {
          try {r.valid=decode(forwarded,lang).every(([tag])=>tag==='E')} catch {r.valid=false}
        }
        await ask([task.relay[0],['M',forwarded],...task.relay.slice(1)])
      }
    } else await ask(task.rows,tools)
    if(env) Object.assign(r,{initial:env.initial,final:await env.snapshot(),writes:env.writes})
    r.score=task.next?stored(task,r):score(task,r)
    save(id,r)
    console.log(id,r.score.issue??'pass',r.turns.flatMap(t=>t.steps).length)
  } finally {if(env) await env.close()}
}
async function work(){while(jobs.length) await run(jobs.shift())}
const done=await Promise.allSettled(Array.from({length:settings.concurrency},work))
save('totals',driver.tally)
for (const item of done) if(item.status==='rejected') throw item.reason
console.log(driver.tally)
