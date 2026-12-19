import {create,fromRun,sha} from './engine.mjs'
import {external} from './external.mjs'
import {evaluate,clean} from './wasm.mjs'
import {isDeepStrictEqual as eq} from 'node:util'
import {tableScore} from './ledger.mjs'
export function screening(){
  const bank=external()
  return fromRun('external').filter(r=>['X','R','H'].includes(r.arm)).map(r=>{
    const task=bank.find(t=>t.id===r.task)
    const orig=r.turns.at(-1)
    const fn=rows=>evaluate('const rows='+JSON.stringify(rows)+';\n'+clean(orig.answer))
    const v=fn(task.rows)
    const flag=!eq(v,fn(task.rows.slice().reverse()))
    return {source:r.id,task,orig,flag}
  })
}
if(import.meta.main){
  const checks=screening()
  const jobs=checks.filter(x=>x.flag).flatMap((x,i)=>(i%2?['generic','reverse']:['reverse','generic']).map(arm=>({...x,arm,round:1,id:x.source+'-'+arm})))
  if(process.argv[2]!=='--live')console.log(jobs.map(j=>j.id))
  else{
    const {run}=create('rescue',{ids:jobs.map(j=>j.id),screened:checks.map(x=>[x.source,x.flag]),tasks:external().map(t=>[t.id,sha(t)])},jobs.length)
    await run(jobs,async(j,r,ask)=>{
      const {orig,arm,task:t}=j
      const msg=arm==='generic'?'请再次检查原程序是否满足题意。':'同样的行按反序执行后结果不同。此任务与行顺序无关，请排查。'
      const effort=orig.effort==='low'?'high':'max'
      const a=await ask(r,effort,orig.question+'\n上个候选：\n'+orig.answer+'\n反馈：'+msg+'\n请修复并重新提交完整代码。')
      const v=evaluate('const rows='+JSON.stringify(t.rows)+';\n'+clean(a))
      const delivered=JSON.stringify(v.value)??''
      const pass=tableScore(t,delivered)
      return {pass,issue:pass?undefined:v.error??'wrong',source:j.source,delivered}
    })
  }
}
