import fs from 'node:fs'
import assert from 'node:assert/strict'
import {score} from './score.mjs'
import {dev} from './dev.mjs'
export const runName=process.env.FLASH_TRIAL??'flash-lab'
if(!/^[a-z][a-z0-9-]{0,50}$/u.test(runName)) throw Error('Use a simple trial directory name')
export const root='eval/runs/'+runName+'/'
export const read=(s,id)=>JSON.parse(fs.readFileSync(root+s+'/'+id+'.json'))
export const sum=(xs,f)=>xs.reduce((n,x)=>n+Number(f(x)),0)
export function cost(steps){
  let input=0,cached=0,output=0,reason=0,micro=0,tools=0
  for(const s of steps){
    if(!s.usage){assert.ok(s.transport);continue}
    const u=s.usage
    assert.equal(s.model,'deepseek-flash')
    assert.equal(u.prompt_cache_hit_tokens+u.prompt_cache_miss_tokens,u.prompt_tokens)
    assert.equal(u.prompt_tokens+u.completion_tokens,u.total_tokens)
    const beijing=new Date(+new Date(s.started)+8*3600*1000)
    const h=beijing.getUTCHours()
    // This trial was on a non-holiday weekday, far from peak transitions.
    const peak=beijing.getUTCDay()%6!==0&&((h>=9&&h<12)||(h>=14&&h<18))
    input+=u.prompt_tokens
    cached+=u.prompt_cache_hit_tokens
    output+=u.completion_tokens
    reason+=u.completion_tokens_details?.reasoning_tokens??0
    tools+=s.calls.length
    micro+=(u.prompt_cache_hit_tokens*0.02+u.prompt_cache_miss_tokens+4*u.completion_tokens)*(peak?2:1)
  }
  return {requests:steps.length,lost:steps.filter(s=>!s.usage).length,tools,input,cached,output,reason,tokens:input+output,yuan:+(micro/1e6).toFixed(8)}
}
export const steps=rs=>rs.flatMap(r=>r.turns.flatMap(t=>t.steps))
export function group(rs){
  const pass=sum(rs,r=>r.score.pass),n=rs.length
  const c=cost(steps(rs))
  return {pass,n,pct:+(100*pass/n).toFixed(2),...c,perPass:pass?Math.round(c.tokens/pass):null}
}
export function rows(stage){
  const f=read(stage,'frozen')
  const rs=f.order.map(id=>{
    if(stage!=='select'||id!=='relay2-2-D'||fs.existsSync(root+stage+'/'+id+'.json'))return read(stage,id)
    const r=read(stage,'interrupted-'+id)
    r.turns[1].steps[0].transport='ECONNRESET'
    r.score={pass:false,issue:'transport'}
    return r
  })
  if(stage==='dev')for(const r of rs) r.score=score(dev().find(t=>t.id===r.task),r)
  const ledger=fs.readFileSync(root+stage+'/attempts.ndjson','utf8').trim().split('\n').map(x=>JSON.parse(x))
  assert.equal(ledger.length,steps(rs).length)
  assert.ok(ledger.length<=f.cap)
  const calls=Object.groupBy(ledger,l=>l.id)
  for(const r of rs)assert.deepEqual(calls[r.id].map(a=>a.started),steps([r]).map(a=>a.started))
  const c=cost(steps(rs))
  assert.deepEqual(read(stage,'totals'),{calls:c.requests,input:c.input,cached:c.cached,output:c.output})
  return rs
}
export const groups=(rs,key='arm')=>Object.fromEntries(Object.entries(Object.groupBy(rs,r=>r[key])).sort().map(([k,a])=>[k,group(a)]))
if (import.meta.main) for(const s of process.argv.slice(2)){
  const rs=rows(s)
  console.log(s)
  console.table(groups(rs))
  console.table(groups(rs.filter(r=>r.kind==='plugin')))
  console.table(groups(rs.filter(r=>['log','relay'].includes(r.kind))))
  console.table(groups(rs,'p'))
}
