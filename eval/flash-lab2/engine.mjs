import fs from 'node:fs'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {makeDriver,extended} from '../adversarial-037/model.mjs'
import {prefix,policy} from '../flash-lab/protocol.mjs'

export const root='eval/runs/'+(process.env.FLASH2_RUN??'flash-lab2')
if(!/^eval\/runs\/[a-z0-9_-]+$/u.test(root))throw Error('bad experiment name')
export const sha=x=>createHash('sha256').update(typeof x==='string'?x:JSON.stringify(x)).digest('hex')
export const load=(name)=>JSON.parse(fs.readFileSync(root+'/'+name+'.json'))
export function save(name,o){
  fs.writeFileSync(root+'/'+name+'.json',JSON.stringify(o,null,2)+'\n',{flag:'wx'})
}
export const settings={...extended,perCall:393216,maxCalls:12,maxTools:48,outputBudget:null,timeout:3600000,
  maxPayloadBytes:3800000,rounds:1,concurrency:16}
const b=write=>policy('focus',write)
for(const write of [false,true]) assert.equal(prefix+'\n\n'+b(write),fs.readFileSync('eval/flash-lab/results/focus-'+(write?'write':'read')+'.txt','utf8'))
function sources(){
  const result={}
  for(const dir of ['eval/flash-lab2','eval/adversarial-037','src','eval/flash-lab']){
    for(const f of fs.readdirSync(dir).filter(f=>/\.(m?js|json)$/.test(f)).sort()){
      result[dir+'/'+f]=sha(fs.readFileSync(dir+'/'+f,'utf8'))
    }
  }
  return result
}
export function create(name,info,cap){
  assert.match(name,/^[\w-]+$/u)
  if(process.argv.at(-1)!=='--live')throw Error('must opt into live calls')
  if(!process.env.DEEPSEEK_API_KEY)throw Error('missing key')
  fs.mkdirSync(root,{recursive:true})
  const dir=root+'/'+name
  fs.mkdirSync(dir)
  fs.writeFileSync(dir+'/attempts.ndjson','',{flag:'wx'})
  save(name+'/manifest',{started:new Date(),settings,cap,bRead:b(false),bWrite:b(true),sources:sources(),...info})
  // Each effort has its own directory but all reservations count against a single stage ceiling.
  const drivers={}
  let spent=0
  const ask=async(r,effort,question,{tools=[],context='',write=false,note=''}={})=>{
    assert.ok(['low','high','max'].includes(effort))
    if(!drivers[effort]){
      const sub=dir+'/'+effort
      fs.mkdirSync(sub)
      fs.writeFileSync(sub+'/attempts.ndjson','',{flag:'wx'})
      drivers[effort]=makeDriver(sub,cap,0,{...settings,reasoning_effort:effort})
    }
    const id=r.id+'_'+r.turns.length
    const t={id,effort}
    r.turns.push(t)
    const reserve=tools.length?settings.maxCalls:1
    if(spent+reserve>cap)throw Error('insufficient stage ceiling')
    spent+=reserve
    const begin=Date.now()
    try{
      await drivers[effort].model(t,id,question,{system:b(write),context},tools)
    }catch(err){
      const last=t.steps?.at(-1)
      if(!last)throw err
      if(!last.usage){
        last.transport=err.cause?.code??(last.http?'HTTP '+last.http:err.name)
        t.error=last.transport
      } else if(['request limit','tool limit','output limit','incomplete response','context or output budget'].includes(err.message)){
        t.error=err.message
      }else throw err
    }finally{
      t.ms=Date.now()-begin
      t.note=note
      fs.appendFileSync(dir+'/attempts.ndjson',JSON.stringify({id,effort,n:t.steps?.length??0})+'\n')
      save(name+'/'+id,t)
    }
    return t.answer?.trim()??''
  }
  async function run(jobs,perform){
    const queue=[...jobs]
    let completed=0
    async function worker(){
      while(queue.length){
        const j=queue.shift()
        const r={id:j.id,arm:j.arm,task:j.task.id,kind:j.task.kind,round:j.round,turns:[]}
        try{
          r.result=await perform(j,r,ask)
          assert.equal(typeof r.result.pass,'boolean')
          completed++
          const turns=r.turns.map(t=>t.id)
          save(name+'/'+j.id,{...r,turns})
          console.log(j.id,r.result.pass?'pass':r.result.issue,r.turns.flatMap(t=>t.steps).length)
        }catch(e){console.error(j.id,e.message);throw e}
      }
    }
    const state=await Promise.allSettled(Array.from({length:settings.concurrency},worker))
    save(name+'/totals',{completed,finished:new Date(),byEffort:Object.fromEntries(Object.entries(drivers).map(([k,v])=>[k,v.tally]))})
    for(const s of state) if(s.status==='rejected')throw s.reason
  }
  return {ask,run}
}
export function ordered(tasks,arms,rounds){
  const jobs=[]
  for(let round=1;round<=rounds;round++)for(const [i,task] of tasks.entries())for(let k=0;k<arms.length;k++){
    const arm=arms[(i+k+round)%arms.length]
    jobs.push({id:[task.id,round,arm].join('-'),task,arm,round})
  }
  return jobs
}
export function fromRun(name){
  const m=load(name+'/manifest')
  return m.ids.map(id=>{
    const r=load(name+'/'+id)
    return {...r,turns:r.turns.map(x=>load(name+'/'+x))}
  })
}
