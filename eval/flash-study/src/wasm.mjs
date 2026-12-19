import {getQuickJS,shouldInterruptAfterDeadline} from 'quickjs-emscripten'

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
export function clean(s){return s.trim().replace(/^\x60{3}(?:javascript|js|json)?\s*\n/iu,'').replace(/\n\x60{3}$/u,'').trim()}
