// Additional generalization check. Sources not used in route design. No gold feedback to solver.
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
function graph(tag){
  const git=(...args)=>execFileSync('git',args,{encoding:'utf8',maxBuffer:10_000_000}).trim().split(/\r?\n/u)
  const names=git('ls-tree','--name-only','-r',tag,'--','src').filter(s=>/^src\/[\w-]+\.js$/u.test(s)).map(s=>s.slice(4,-3))
  const edges=new Map(names.map(x=>[x,new Set()]))
  // Only normalized, top-level, relative src edges are part of this benchmark.
  for(const s of git('grep','-E','from .\\./',tag,'--','src/*.js')){
    const m=/^.*?:src\/([\w-]+)\.js:.*from ['"]\.\/([\w-]+)\.js['"]/u.exec(s)
    if(m&&edges.has(m[1])&&edges.has(m[2]))edges.get(m[1]).add(m[2])
  }
  return names.map(id=>({id,imports:[...edges.get(id)].sort().join('|')}))
}
export function reach(rows,start,omit){
  // Independent reverse fixed point, using a snapshot of each frontier.
  const distance=new Map([[start,0]])
  for(let d=1;d<=rows.length;d++){
    const next=rows.filter(r=>r.id!==omit&&!distance.has(r.id)&&r.imports.split('|').some(x=>distance.has(x)))
    for(const r of next)distance.set(r.id,d)
    if(!next.length)break
  }
  return distance
}
function dependency(i,tag,source,remove){
  const rows=graph(tag)
  if(![source,remove].every(k=>rows.some(x=>x.id===k)))throw Error('missing graph node')
  const a=reach(rows,source),b=reach(rows,source,remove)
  const farthest=Math.max(...a.values())
  const lost=[...a.keys()].filter(x=>x!==remove&&!b.has(x)).sort()
  const expected=[a.size-1,farthest,[...a].filter(([,n])=>n===farthest).map(([k])=>k).sort(),lost]
  return {id:'graph'+i,kind:'graph',rows,expected,goal:tag+' 的 src 静态引用图。每行 id 是模块，imports 是以竖线分隔的直接依赖名，空串表示无依赖。评估 '+source+' 的改动。受影响指能沿有向引用路径到达它的其它模块，不含自身。求 [受影响总数,这些模块到目标的最短路长度的最大值,达到该最大值的模块名数组,若删除 '+remove+' 节点及其关联边则不再受影响的原受影响模块名数组]。最后一项不包含被删模块。各名数组按 ASCII 升序，无值则用空数组。'}
}
function timing(stage,kind,i){
  const dir='eval/runs/flash-lab/'+stage+'/'
  const ids=JSON.parse(fs.readFileSync(dir+'frozen.json')).order.filter(x=>x.startsWith(kind))
  const rows=ids.map(id=>{
    const r=JSON.parse(fs.readFileSync(dir+id+'.json'))
    const ss=r.turns.flatMap(t=>t.steps)
    return {id,arm:r.arm,calls:ss.length,ms:ss.reduce((n,s)=>n+s.ms,0),pass:r.score.pass}
  })
  const groups=Object.entries(Object.groupBy(rows,r=>r.arm)).sort(([x],[y])=>x<y?-1:1)
  const details=groups.map(([id,xs])=>{
    const ok=xs.filter(x=>x.pass).sort((x,y)=>x.ms-y.ms)
    const p=ok[Math.ceil(ok.length*.90)-1]?.ms??-1
    return [id,ok.length,p,xs.filter(r=>!r.pass).reduce((v,r)=>v+r.ms,0)]
  })
  const best=details.slice().filter(x=>x[2]>=0).sort((x,y)=>y[1]-x[1]||x[2]-y[2]||x[3]-y[3])[0][0]
  return {id:'timing'+i,kind:'timing',rows,goal:'实测模型服务耗时。ms 是整条记录的请求耗时之和，不再乘 calls。按 arm 字母升序，每组计算 [组名,通过条数,仅通过记录按时间升序取第 ceil(0.90×通过数) 条的毫秒数（从1开始，无成功用−1）,失败记录毫秒数之和]。优先选择通过数多、成功P90小、失败耗时总和小、组名字母序小的组。交付 [各组数组,首选组名]。',expected:[details,best]}
}
export function external(){return [
  dependency(1,'v0.33.0','policy','recall'),dependency(2,'v0.35.0','memory-body','store'),
  dependency(3,'v0.37.0','policy','tool-common'),dependency(4,'v0.37.0','store','runtime'),
  timing('held','lookup',1),timing('held','race',2),timing('replay','old',3),timing('transfer','well',4)
]}
