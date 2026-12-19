// Standalone integration point. No key, network or filesystem access.
// Provide your own chat function, already bound to the phase-1 B system prompt.
import {isDeepStrictEqual} from 'node:util'
import {clean,evaluate} from './wasm.mjs'

export function request(goal,rows){
  if(!Array.isArray(rows)||!rows.length||!goal?.trim())throw Error('goal and nonempty rows required')
  return '任务：'+goal+'\n宿主提供 rows 数组，共 '+rows.length+' 条，顺序与原档一致。只展示前两条作为字段与类型示例，程序运行时能访问完整原档。\n'+JSON.stringify(rows.slice(0,2))+
    '\n输出一段纯 JavaScript 函数体。rows 已绑定，禁止重定义或自行录入原档。没有 Node 或网络 API。只用 ES2020 标准对象，最后 return 任务所需的完整数组。宿主将实际执行程序并把返回值直接交卷。不要说明。'
}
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
