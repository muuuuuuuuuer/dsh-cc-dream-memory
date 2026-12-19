import fs from 'node:fs'
import {execFileSync} from 'node:child_process'
import {isDeepStrictEqual} from 'node:util'
import {clean} from './wasm.mjs'

// Explicit projection. Stage 1 gold, questions, answers and trace text never leave disk.
const data=fs.readFileSync('eval/flash-lab/results/cases.jsonl','utf8').trim().split('\n').map(s=>JSON.parse(s))
const apiRows=data.map(({stage,id,kind,task,round,arm,pass,input,cached,output,tools,requests})=>({stage,id,kind,task,round,arm,pass,input,cached,output,tools,requests}))
const order=(a,b)=>a<b?-1:a>b?1:0
const sum=(xs,f)=>xs.reduce((v,x)=>v+f(x),0)
const cost=x=>50*(x.input-x.cached)+x.cached+200*x.output
const max=(xs,key)=>[...xs].sort((a,b)=>key(b)-key(a)||order(a.id,b.id))[0]
function ask(id,rows,goal,expected,kind='ledger'){
  return {id,kind,rows,goal,expected}
}
function price(name,set){
  const rows=set.map(({id,pass,input,cached,output})=>({id,pass,input,cached,output}))
  const failed=rows.filter(r=>!r.pass)
  return ask(name,rows,'复核一次实际调用账单。input 已含 cached，成本单位按未命中×50、缓存命中×1、输出×200 计算。找出所有失败任务中最贵的一项，平手按 id 字典序取最小。按序交付 [总成本,全部失败成本,最贵失败id,它的成本]。', [sum(rows,cost),sum(failed,cost),max(failed,cost).id,cost(max(failed,cost))])
}
function pair(name,set,a,b){
  const rows=set.filter(r=>[a,b].includes(r.arm)).map(({id,arm,task,round,pass,requests,tools})=>({id,arm,task,round,pass,requests,tools}))
  const pairs=Object.values(Object.groupBy(rows,x=>x.task+' '+x.round)).map(xs=>[a,b].map(k=>xs.find(x=>x.arm===k)))
  if(pairs.some(p=>p.some(x=>!x)))throw Error('unpaired')
  const win=pairs.filter(([l,r])=>!l.pass&&r.pass),loss=pairs.filter(([l,r])=>l.pass&&!r.pass)
  return ask(name,rows,'按 task 与 round 联合配对。由 '+a+' 换到 '+b+'，新增成功指先失败后成功，退步相反。按序交付 [配对数,新增成功数,退步数,仅新增成功对中后者减前者的工具次数净差合计,仅退步对中后者请求次数合计]。无对应项时计0。',[pairs.length,win.length,loss.length,sum(win,([x,y])=>y.tools-x.tools),sum(loss,([,y])=>y.requests)])
}
function tail(name,set){
  const rows=set.map(({id,pass,requests,output,tools})=>({id,pass,requests,output,tools}))
  const xs=rows.filter(x=>x.pass&&x.requests>=2).sort((a,b)=>a.output-b.output||order(a.id,b.id))
  const p=xs[Math.ceil(.9*xs.length)-1]
  if(!p)throw Error('empty')
  const hot=xs.filter(x=>x.output>=p.output)
  return ask(name,rows,'仅保留通过且请求数至少2的记录。按输出 Token 升序取 nearest-rank P90（序号为 0.9n 向上取整，从1开始）。在输出不低于阈值的所有记录中，工具次数最多的是谁？同分按 id 字典序最小。交付 [筛后条数,P90输出,阈值及以上的工具总数,该子集中工具次数最多的id]。',[xs.length,p.output,sum(hot,x=>x.tools),max(hot,x=>x.tools).id])
}
function gitRows(before,after){
  const text=execFileSync('git',['diff','--no-renames','--numstat',before,after,'--','src','web','test'],{encoding:'utf8'})
  return text.trim().split('\n').map(s=>s.split('\t')).filter(a=>a.length===3&&/^[a-zA-Z0-9_./-]+$/.test(a[2])&&a[0]!=='-').map(([p,m,id])=>({id,add:+p,del:+m}))
}
function diff(name,lo,hi,skip,take){
  const rows=gitRows(lo,hi).slice(skip,skip+take)
  const remaining=rows.filter(x=>x.add&&x.del)
  const k=max(remaining,x=>x.del+x.add)
  return ask(name,rows,'复核 '+lo+' 到 '+hi+' 的 Git numstat 节选，仅考虑同时有增加和删除的文件。按增删合计从大到小选前三，平手按文件名升序。交付 [符合条件文件数,前三文件路径数组,前三文件新增减删除的净行数之和,剩余符合条件文件的总删除行数]。',(()=>{
    const top=remaining.sort((x,y)=>y.add+y.del-x.add-x.del||order(x.id,y.id)).slice(0,3)
    if(!k||top.length!==3)throw Error('not enough edits')
    return [remaining.length,top.map(x=>x.id),sum(top,x=>x.add-x.del),sum(remaining.slice(3),x=>x.del)]
  })(),'git')
}
function select(stage,kinds,round){return apiRows.filter(x=>x.stage===stage&&kinds.includes(x.kind)&&(!round||x.round===round))}
export function tables(dev){
  if(dev)return [price('billDev',select('dev',['plugin']).slice(0,19)),pair('pairDev',select('tune',['plugin']),'A','C'),diff('diffDev','v0.29.0','v0.30.0',0,23)]
  return [
    price('billA',select('held',['lookup'],1)),price('billB',select('replay',['replay'],1).slice(0,25)),
    pair('pairA',select('held',['relay','race']),'A','B'),pair('pairB',select('replay',['replay']),'C','D'),
    tail('tailA',select('persist',['persist'],1)),tail('tailB',select('transfer',['relay'],2)),
    diff('diffA','v0.33.0','v0.35.0',4,38),diff('diffB','v0.36.0','v0.37.0',0,54)
  ]
}
function schedule(id,stage,round,n,offset){
  const rows=select(stage,stage==='held'?['lookup','race']:['replay'],round).slice(offset,offset+n).map(({id,output,input,cached})=>({id,output,miss:input-cached}))
  if(rows.length!==n)throw Error('short slice')
  const load=x=>4*x.output+x.miss
  const total=sum(rows,load)
  let best
  for(let mask=1;mask<(1<<n);mask+=2){
    const side=rows.filter((x,i)=>mask&(1<<i))
    if(side.length!==n/2)continue
    const left=sum(side,load)
    const key=side.map(x=>x.id).sort()
    const score=Math.abs(total-left*2)
    if(!best||score<best[0]||score===best[0]&&key.join(',')<best[1].join(','))best=[score,key,left,total-left]
  }
  return {id,kind:'plan',rows,expected:best,
    goal:'为真实回放分配两个等并发队列。每条工作量=4×output+miss。每队条数必须相等，第一条固定分给甲，其余各条恰分一次。最小化两队总工作量差的绝对值。若并列，把甲队 id 按 ASCII 升序排列，取该数组字典序最小者。输出 [最小绝对差,甲队升序id数组,甲队工作量,乙队工作量]。'}
}
function reconcile(name,xs){
  const rows=xs.map(({id,kind,arm,pass,output,input,cached,tools})=>({id,kind,arm,pass,output,input,cached,tools}))
  const byArm=Object.entries(Object.groupBy(rows,x=>x.arm)).sort()
  const cost100=x=>100*(x.input-x.cached)+2*x.cached+400*x.output
  const a=byArm.map(([k,g])=>[k,g.filter(x=>x.pass).length,sum(g,cost100),sum(g.filter(x=>!x.pass),x=>x.tools)])
  const valid=a.filter(x=>x[1]).sort((x,y)=>x[2]*y[1]-y[2]*x[1]||order(x[0],y[0]))
  return ask(name,rows,'核对插件批次成本。每条成本单位=100×(input−cached)+2×cached+400×output。按 arm 字典序列出各组 [arm,通过数,所有记录成本总数,仅失败记录的工具次数合计]。再选所有记录成本除以通过数最小的组，零通过排除，平手取字典序最小者。结果为 [各组数组,最优组名]。',[a,valid[0][0]],'reconcile')
}
export function complex(dev){
  return dev?[schedule('balanceDev','held',2,8,4),reconcile('recDev',select('select',['plugin'],1))]:
   [schedule('balance1','held',3,10,0),schedule('balance2','replay',2,10,10),
    schedule('balance3','held',2,12,20),schedule('balance4','replay',3,12,30),
    reconcile('rec1',select('held',['race','lookup','relay'],3)),reconcile('rec2',select('replay',['replay'],2)),
    reconcile('rec3',select('transfer',['relay'])),reconcile('rec4',select('held',['math','code','rules'],2))]
}
export function tableQuestion(t,form){
  const keys=Object.keys(t.rows[0])
  const records=form==='csv'?[keys.join(','),...t.rows.map(r=>Object.values(r).join(','))].join('\n'):
    t.rows.map((r,i)=>'第'+(i+1)+'条，'+Object.entries(r).map(([k,v])=>k+' 为 '+v).join('，')+'。').join('\n')
  return '任务：'+t.goal+'\n材料：以下是本次全部记录，仅按给定范围。字段为 '+keys.join('、')+'。\n'+records+'\n交付：只输出一个 JSON 数组，计数及成本是整数，不带围栏或解释。'
}
export function tableScore(t,text){
  try{return isDeepStrictEqual(JSON.parse(clean(text)),t.expected)}catch{return false}
}
