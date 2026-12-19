import fs from 'node:fs'
import {isDeepStrictEqual} from 'node:util'
import {create,ordered,sha} from './engine.mjs'
import {clean,evaluate} from './wasm.mjs'
import {tableScore} from './ledger.mjs'

// New operational measurements, no phase 1 answers/pass flags. All output contracts here are order-independent.
function source(stage,kind){
  const dir='eval/runs/flash-lab/'+stage+'/'
  const get=id=>JSON.parse(fs.readFileSync(dir+id+'.json'))
  return get('frozen').order.filter(id=>id.startsWith(kind)).flatMap(id=>{
    const t=get(id)
    return t.turns.flatMap((u,i)=>u.steps.map((s,k)=>({id:id+'_'+i+'_'+k,g:t.arm,
      ms:s.ms,miss:s.usage.prompt_cache_miss_tokens,tokens:s.usage.completion_tokens})))
  })
}
export function challengeSet(){
  const specs=[['dev','q'],['tune','q'],['persist','persist'],['held','long'],['held','fix'],['held','plan'],['held','math'],['tune','relay']]
  return specs.map(([stage,kind],i)=>{
    const rows=source(stage,kind)
    const measure=i%2?'tokens':'ms'
    const p=[90,75,95,60][i%4]
    const goal='对每个 g 各自取 '+measure+' 的 P'+p+'：仅保留 miss>0 的记录，按 '+measure+' 从小到大排序后，取第 ceil(n×'+p+'/100) 项，位置从1开始。完全忽略无保留记录的组。然后对各组保留记录，找出不低于该组阈值的所有项，累加其 miss。返回按组名 ASCII 升序的二维数组，每一行 [组名,保留条数,分位阈值,不低于阈值的miss之和]。结果与输入行顺序无关。'
    const expected=Object.entries(Object.groupBy(rows.filter(r=>r.miss>0),r=>r.g)).sort(([x],[y])=>x<y?-1:1).map(([g,xs])=>{
      // Rank by counting smaller/equal values, independently of the implementation emitted by the model.
      const rank=Math.ceil(p*xs.length/100)
      const threshold=xs.find(x=>xs.filter(y=>y[measure]<x[measure]).length<rank&&xs.filter(y=>y[measure]<=x[measure]).length>=rank)[measure]
      return [g,xs.length,threshold,xs.reduce((s,x)=>s+(x[measure]>=threshold?x.miss:0),0)]
    })
    return {id:'quant'+i,kind:'quantile',rows,goal,expected,stage,subset:kind}
  })
}
export function runCheck(rows,src,check){
  const execute=xs=>evaluate('const rows='+JSON.stringify(xs)+';\n'+clean(src))
  const a=execute(rows)
  if(a.error)return {error:a.error}
  const v=a.value
  if(!Array.isArray(v)||!v.length||v.some(g=>!Array.isArray(g)||g.length!==4||typeof g[0]!=='string'||!g.slice(1).every(Number.isSafeInteger)))return {error:'检查四列数组和字段类型',value:v}
  if(check){
    const b=execute([...rows].reverse())
    if(!isDeepStrictEqual(b.value,v))return {value:v,error:'同样的行按反序执行后结果不同。此任务与行顺序无关，请排查。'}
  }
  return {value:v}
}
const variants={R:['low',false],H:['high',false],U:['low',true],V:['high',true]}
if(import.meta.main){
  const tasks=challengeSet()
  const jobs=ordered(tasks,Object.keys(variants),3)
  const {run}=create('invariance',{ids:jobs.map(j=>j.id),variants,tasks:tasks.map(t=>[t.id,sha(t)])},jobs.length*2)
  await run(jobs,async (j,r,ask)=>{
    const t=j.task
    const prompt='任务：'+t.goal+'\n宿主提供 rows 数组，共 '+t.rows.length+' 条。只展示前两条作为字段与类型示例，程序运行时能访问完整原档。\n'+JSON.stringify(t.rows.slice(0,2))+
      '\n输出一段纯 JavaScript 函数体。rows 已绑定，禁止重定义或自行录入原档。没有 Node 或网络 API。只用 ES2020 标准对象，最后 return 任务所需的完整数组。宿主将实际执行程序并把返回值直接交卷。不要说明。'
    const [first,check]=variants[j.arm]
    let correction=''
    const attempts=[]
    for(const effort of [first,first==='low'?'high':'max']){
      const src=await ask(r,effort,prompt+correction)
      if(!src)break
      const start=performance.now()
      const x=runCheck(t.rows,src,check)
      attempts.push({...x,effort,ms:performance.now()-start})
      if(!x.error)break
      correction='\n上个候选：\n'+src+'\n环境回执：'+x.error+'\n请修复并重新提交完整代码。'
    }
    const delivered=JSON.stringify(attempts.at(-1)?.value)??''
    const pass=tableScore(t,delivered)
    return {pass,issue:pass?undefined:r.turns.at(-1).error??'wrong',attempts,delivered}
  })
}
