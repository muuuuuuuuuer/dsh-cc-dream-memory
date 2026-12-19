import {getQuickJS,shouldInterruptAfterDeadline} from 'quickjs-emscripten'
import {isDeepStrictEqual} from 'node:util'

const qjs=await getQuickJS()
// No host bindings. The caller supplies data only, never a filesystem or network handle.
export function evaluate(source){
  if(typeof source!=='string'||source.length>500000)return {error:'bad source size'}
  try {
    const value=qjs.evalCode('JSON.stringify((()=>{"use strict";\n'+source+'\n})())',
      {memoryLimitBytes:24*1024*1024,maxStackSizeBytes:512*1024,shouldInterrupt:shouldInterruptAfterDeadline(Date.now()+1200)})
    if(typeof value!=='string'||value.length>80000)return {error:'return JSON data of at most 80000 characters'}
    return {value:JSON.parse(value)}
  }catch(e){return {error:String(e?.message??e).slice(0,320)}}
}
export function runFunction(program,input){
  // A fresh runtime per invocation, with no tests, gold outputs or subsequent calls in scope.
  return evaluate(program+'\nreturn solve('+JSON.stringify(input)+');')
}
export function clean(s){return s.trim().replace(/^\x60{3}(?:javascript|js|json)?\s*\n/iu,'').replace(/\n\x60{3}$/u,'').trim()}
export function verifyCode(task,source,examples=false){
  let count=0,first
  const cases=examples?task.visible:task.hidden
  for(const [input,want] of cases){
    const out=runFunction(clean(source),input)
    if(!out.error&&isDeepStrictEqual(out.value,want))count++
    else {
      first??={input,want,...out}
      if(out.error)break
    }
  }
  return {passed:count,total:cases.length,first}
}
export function helper(t){
  const code=t.kind==='code'
  return {name:code?'test_patch':'calculate',description:code?
    '执行完整候选 function solve(x) 与题面中公开的样例，返回首个失败。无隐藏用例。最终仍须提交完整函数。':
    '本地执行你编写的纯 JS 函数体。变量 rows 为题面的全部原始对象数组。用 return 返回可序列化结果。无外部权限。',
    parameters:{type:'object',properties:{source:{type:'string'}},required:['source'],additionalProperties:false},
    run:async({source})=>{
      if(typeof source!=='string')return 'source must be a string'
      const result=code?verifyCode(t,source,true):evaluate('const rows='+JSON.stringify(t.rows)+';\n'+source)
      return JSON.stringify(result).slice(0,5000)
    }}
}
