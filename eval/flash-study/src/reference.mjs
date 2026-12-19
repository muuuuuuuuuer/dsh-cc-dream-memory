// A second implementation of the scoring keys. No model code is executed here.
import assert from 'node:assert/strict'
const sum = (a,f) => a.reduce((v,r)=>v+f(r),0)
const cmp = (a,b) => a<b?-1:a>b?1:0
const dec = f => (a,b)=> f(b)-f(a)||cmp(a.id,b.id)
function plan(rows) {
  const weight = r=>r.output*4+r.miss
  const total = sum(rows,weight)
  let best
  function choose(i,left,ids) {
    if (ids.length===rows.length/2) {
      const candidate = [Math.abs(total-2*left),[...ids].sort(),left,total-left]
      if (!best||candidate[0]<best[0]||(candidate[0]===best[0]&&candidate[1].join(',')<best[1].join(','))) best=candidate
      return
    }
    for (let j=i;j<rows.length;j++) choose(j+1,left+weight(rows[j]),[...ids,rows[j].id])
  }
  choose(1,weight(rows[0]),[rows[0].id])
  return best
}
function graph(rows,start,removed) {
  // Run a forward breadth-first search from every module.
  const links=new Map(rows.map(r=>[r.id,r.imports.split('|').filter(Boolean)]))
  function distance(name,skip) {
    const seen=new Set([name]), work=[[name,0]]
    for (const [node,d] of work) {
      if (node===start) return d
      for (const next of links.get(node)) {
        if (next!==skip&&!seen.has(next)) {seen.add(next);work.push([next,d+1])}
      }
    }
    return Infinity
  }
  const nodes=[...links.keys()].filter(k=>k!==start&&Number.isFinite(distance(k)))
  const depth=Math.max(...nodes.map(n=>distance(n)))
  return [nodes.length,depth,nodes.filter(n=>distance(n)===depth).sort(),
    nodes.filter(n=>n!==removed&&!Number.isFinite(distance(n,removed))).sort()]
}
export function reference({id,kind,rows}) {
  if (kind==='plan') return plan(rows)
  if (kind==='graph') {
    const params={graph1:['policy','recall'],graph2:['memory-body','store'],
      graph3:['policy','tool-common'],graph4:['store','runtime']}
    return graph(rows,...params[id])
  }
  if (kind==='git') {
    const edited=rows.filter(r=>r.add>0&&r.del>0).sort(dec(r=>r.add+r.del))
    const top=edited.slice(0,3)
    return [edited.length,top.map(x=>x.id),sum(top,x=>x.add-x.del),sum(edited.slice(3),x=>x.del)]
  }
  const cost=r=>50*r.input-49*r.cached+200*r.output
  if(id.startsWith('bill')) {
    const failed=rows.filter(r=>!r.pass).sort(dec(cost))
    return [sum(rows,cost),sum(failed,cost),failed[0].id,cost(failed[0])]
  }
  if(id.startsWith('pair')) {
    const [a,b]=id==='pairA'?['A','B']:['C','D']
    const left=rows.filter(r=>r.arm===a)
    const changes=left.map(r=>[r,rows.find(q=>q.task===r.task&&q.round===r.round&&q.arm===b)])
    const gains=changes.filter(([l,r])=>!l.pass&&r.pass),losses=changes.filter(([l,r])=>l.pass&&!r.pass)
    return [changes.length,gains.length,losses.length,sum(gains,([l,r])=>r.tools-l.tools),sum(losses,([,r])=>r.requests)]
  }
  function p90(values) {
    if(!values.length)return -1
    return values.find(v=>10*values.filter(x=>x<v).length<9*values.length&&10*values.filter(x=>x<=v).length>=9*values.length)
  }
  if(id.startsWith('tail')){
    const ok=rows.filter(r=>r.pass&&r.requests>=2)
    const threshold=p90(ok.map(r=>r.output))
    const top=ok.filter(r=>r.output>=threshold).sort(dec(r=>r.tools))
    return [ok.length,threshold,sum(top,r=>r.tools),top[0].id]
  }
  assert.ok(['timing','reconcile'].includes(kind))
  const timing=kind==='timing'
  const groups=[...new Set(rows.map(r=>r.arm))].sort().map(arm=>{
    const g=rows.filter(r=>r.arm===arm),ok=g.filter(r=>r.pass),fail=g.filter(r=>!r.pass)
    return [arm,ok.length,timing?p90(ok.map(r=>r.ms)):2*sum(g,cost),sum(fail,r=>timing?r.ms:r.tools)]
  })
  const ranked=groups.filter(g=>g[1]>0)
  if(timing)ranked.sort((a,b)=>b[1]-a[1]||a[2]-b[2]||a[3]-b[3]||cmp(a[0],b[0]))
  else ranked.sort((a,b)=>a[2]/a[1]-b[2]/b[1]||cmp(a[0],b[0]))
  return [groups,ranked[0][0]]
}
