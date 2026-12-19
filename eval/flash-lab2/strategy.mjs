import {tableQuestion,tableScore} from './ledger.mjs'
import {codeQuestion} from './fixes.mjs'
import {clean,evaluate,helper,verifyCode} from './wasm.mjs'

export const fixed={
 B:['high',false,'nl'],L:['low',false,'nl'],M:['max',false,'nl'],
 T:['high',true,'nl'],F:['low',true,'nl'],S:['high',true,'csv'],P:['high',false,'csv']
}
// Contract checks are derived only from the output type, not from expected values.
const int=Number.isSafeInteger
const str=x=>typeof x==='string'
export function shape(kind,v){
  if(!Array.isArray(v))return false
  const vector=(...types)=>v.length===types.length&&types.every((fn,i)=>fn(v[i]))
  const ids=a=>Array.isArray(a)&&a.every(str)
  if(kind==='graph')return vector(int,int,ids,ids)
  if(kind==='timing')return shape('reconcile',v)
  if(kind==='plan')return vector(int,ids,int,int)
  if(kind==='reconcile')return vector(a=>Array.isArray(a)&&a.length>0&&a.every(g=>Array.isArray(g)&&g.length===4&&str(g[0])&&g.slice(1).every(int)),str)
  if(kind==='git')return vector(int,ids,int,int)
  return vector(int,int,str,int)||vector(int,int,int,str)||vector(int,int,int,int,int)
}
function program(t,compact){
  return '任务：'+t.goal+'\n宿主提供 rows 数组，共 '+t.rows.length+' 条，顺序与原档一致。'+
    (compact?'只展示前两条作为字段与类型示例，程序运行时能访问完整原档。':'全量输入如下。')+
    '\n'+JSON.stringify(compact?t.rows.slice(0,2):t.rows)+
    '\n输出一段纯 JavaScript 函数体。rows 已绑定，禁止重定义或自行录入原档。没有 Node 或网络 API。只用 ES2020 标准对象，最后 return 任务所需的完整数组。宿主将实际执行程序并把返回值直接交卷。不要说明。'
}
export async function solve(j,r,ask){
  const t=j.task, code=t.kind==='code'
  const ordinary=fixed[j.arm]
  let text='',attempts=[]
  if(ordinary){
    const [effort,tools,form]=ordinary
    const q=code?codeQuestion(t,form):tableQuestion(t,form)
    text=await ask(r,effort,q,{tools:tools?[helper(t)]:[]})
  } else {
    const p=j.policy
    if(!p)throw Error('unknown route')
    const q=code?codeQuestion(t,p.form):program(t,p.form==='sample')
    let feedback=''
    for(const effort of p.efforts){
      const reply=await ask(r,effort,q+feedback,{note:feedback?'repair':'draft'})
      if(!reply)break
      const start=performance.now()
      let error
      if(code){
        const v=verifyCode(t,reply,true)
        if(v.first)error='公开样例失败：'+JSON.stringify(v.first).slice(0,3000)
        text=reply
      }else{
        const out=evaluate('const rows='+JSON.stringify(t.rows)+';\n'+clean(reply))
        text=JSON.stringify(out.value)??''
        if(out.error||!shape(t.kind,out.value))error=out.error??'返回值形状与题面要求不符'
      }
      attempts.push({effort,error,ms:performance.now()-start})
      if(!error)break
      feedback='\n上个候选：\n'+reply+'\n环境回执：'+error+'\n请修复并重新交付完整代码。'
    }
  }
  const units=code?verifyCode(t,text):null
  const pass=units?units.passed===units.total:tableScore(t,text)
  return {pass,issue:pass?undefined:r.turns.at(-1)?.error??(units?'tests':'wrong'),units,attempts,delivered:text}
}
