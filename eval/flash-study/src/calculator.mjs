// Standalone integration point. No key, network or filesystem access.
// Provide your own chat function, already bound to the phase-1 B system prompt.
import {isDeepStrictEqual} from 'node:util'
import {clean,evaluate} from './wasm.mjs'

import {request} from './prompts.mjs'
export {request}

export function execute(source,rows,shape,orderIndependent){
  const run=records=>evaluate('const rows='+JSON.stringify(records)+';\n'+clean(source))
  const result=run(rows)
  if(result.error)return result
  if(!shape(result.value))return {error:'返回值形状与题面要求不符'}
  if(orderIndependent){
    const reversed=run(rows.slice().reverse())
    if(reversed.error)return {error:reversed.error}
    if(!isDeepStrictEqual(result.value,reversed.value))return {error:'同样的行按反序执行后结果不同。此任务与行顺序无关，请排查。'}
  }
  return result
}
export async function calculate({goal,rows,shape,orderIndependent=false,chat,effort='high'}){
  if(!['low','high'].includes(effort)||typeof shape!=='function'||typeof chat!=='function')throw Error('missing contract')
  const question=request(goal,rows)
  const attempts=[]
  let extra=''
  for(const level of [effort,effort==='high'?'max':'high']){
    const options={model:'deepseek-flash',thinking:{type:'enabled'},reasoning_effort:level,max_tokens:393216}
    const {answer,usage}=await chat(question+extra,options)
    if(!answer)throw Error('missing candidate')
    const out=execute(answer,rows,shape,orderIndependent)
    attempts.push({effort:level,usage,error:out.error})
    if(!out.error)return {ok:true,value:out.value,attempts}
    extra='\n上个候选：\n'+answer+'\n环境回执：'+out.error+'\n请修复并重新交付完整代码。'
  }
  return {ok:false,attempts}
}
