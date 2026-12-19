import {create,ordered,fromRun} from './engine.mjs'
const mode=process.argv[2]
if(!['seed','revise'].includes(mode))throw Error('seed | revise')
const tasks=[{id:mode,kind:'design'}]
const jobs=ordered(tasks,mode==='seed'?['low','high','max']:['high'],1)
const askText='你是本实验使用的 deepseek-flash，评估自己在当前系统提示下如何做好复杂历史代码修复、真实用量报表计算、跨多次会话的记忆更正。可以用执行受限的纯JS、公开样例检查、插件笔记。输出上限放到接口最大。仅交付简短的可检验策略与淘汰条件，禁止写思考过程，不要题解。分别讨论 low/high/max、工具调用、数据格式、什么时候值得升级预算。'
const feedback=mode==='seed'?'':JSON.stringify([...fromRun('dev'),...fromRun('challenge')].map(r=>[r.task,r.arm,r.result.pass,r.result.issue,r.turns.flatMap(t=>t.steps).reduce((a,b)=>a+(b.usage?.total_tokens??0),0),r.turns.flatMap(t=>t.steps.flatMap(s=>s.calls)).length]))
const {run}=create(mode,{ids:jobs.map(j=>j.id)},jobs.length)
await run(jobs,async(j,r,ask)=>{
 const a=await ask(r,j.arm,askText+(feedback?'\n开发集反馈依次为任务、策略、通过、失败类别、token、工具数。B=high自然无计算，L=low自然，M=max自然，T=high+工具，F=low+工具，S=high+工具+结构化。请据此修订。'+feedback:''))
 return {pass:!!a,issue:a?undefined:r.turns[0].error}
})
