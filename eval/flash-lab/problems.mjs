import {event} from './protocol.mjs'
import assert from 'node:assert/strict'
function random(seed){
  let s=seed
  return n=>{s=(Math.imul(s,1664525)+1013904223)>>>0;return Math.floor((s/4294967296)*n)}
}
function permute(s){
  return s?[...s].flatMap(c=>permute(s.replace(c,'')).map(t=>c+t)):['']
}
const orders=permute('ABCDEF')
function plan(j,rng){
  const durations=Array.from({length:6},()=>rng(5)+1)
  const deadline=Array.from({length:6},()=>rng(11)+5)
  const teams=['蓝','赤','青','赤','青','蓝']
  const from=j%3,delay=1+j%2
  const jobs=durations.map((d,i)=>[teams[i],d,deadline[i]])
  const score=s=>{
    let t=0,last=teams[from],late=0
    for(const ch of s){
      const [team,d,limit]=jobs[ch.charCodeAt(0)-65]
      t+=d+(team===last?0:delay)
      late+=Math.max(0,t-limit)
      last=team
    }
    return late
  }
  const feasible=orders.filter(s=>/A.*D/.test(s)&&/B.*E/.test(s)&&!s.includes('CF')&&!s.includes('FC'))
  const best=feasible.sort((a,b)=>score(a)-score(b))[0]
  return {id:'plan'+j,kind:'plan',rows:[
    ['G','为单机安排六个作业各一次，使总拖期最小。总拖期为每个作业 max(0,实际完成时间−该作业期限) 之和。'],
    ['R','时刻0开工，初始'+teams[from]+'组。每次换组先耗时'+delay+'，包括第一项；同组无切换耗时。不空等，不中断。A 必须在 D 之前，B 必须在 E 之前。C 与 F 不能相邻。并列取字典序最小的顺序。'],
    ...jobs.map(([g,d,t],i)=>['D','ABCDEF'[i]+' 是'+g+'组，工时'+d+'，期限'+t+'。']),
    ['O','只输出 作业顺序|最小总拖期，顺序由六个大写字母紧接，无空格。']
  ],expected:best+'|'+score(best)}
}
function math(j,rng){
  const limit=142+11*j
  const code=[...Array(6)].map(()=>[rng(9)+3,rng(23)+6])
  const target=2+j%3
  const counts=Array.from({length:limit+1},(_,v)=>code.filter(([m,w])=>v%m<w%m).length)
  const hits=counts.flatMap((v,n)=>v===target&&n%7!==1?[n]:[])
  return {id:'math'+j,kind:'math',rows:[
    ['G','整数 n 在闭区间 [0,'+limit+'] 且除以7余数不为1。找出下列六个断言中恰好'+target+'个为真的所有 n，重复断言按位置分开计数。'],
    ...code.map(([m,w],i)=>['D',(i+1)+'号断言为 n mod '+m+' < '+(w%m)+'。']),
    ['O','只输出 个数|最小值|最大值|所有合格数之和。没有合格数则只输出 EMPTY。']
  ],expected:hits.length?[hits.length,hits[0],hits.at(-1),hits.reduce((a,b)=>a+b,0)].join('|'):'EMPTY'}
}
function constraints(j,rng){
  const scope=['浦','岚','鹭'][j%3]
  const rows=[]
  const table=new Map()
  for(let i=0;i<45;i++){
    const id='u'+(10+rng(10)),s=i%5===2?'野':scope
    const op=i%7===0?'~':'=',value=rng(40)+7
    rows.push(event('c'+(i+1),s,id,'份数',op,String(value)))
    if(s===scope&&op==='=') table.set(id,[value,'c'+(i+1)])
  }
  const literal='特'+(17+j)+'% / 样#0'+j
  const except='u'+(10+j)
  const qualified=Array.from(table).filter(([id,[v]])=>id!==except&&v>=13)
    .sort(([a,[x]],[b,[y]])=>y-x||a.localeCompare(b)).slice(0,4)
  assert.equal(qualified.length,4)
  return {id:'rules'+j,kind:'rules',rows:[
    ['G','生成'+scope+'区结算清单，每个用户只认该区最后一次登记，提议不算。'],
    ...rows,['R','排除 '+except+'，只保留份数至少13的，按份数从高到低，平手按用户号从小到大。只取前四。'],
    ['O','严格三行。第一行原样写「'+literal+'」内的字符。第二行按排序用半角逗号连接四个 用户号:份数@来源ID 条目，无空格，份数补足三位。第三行写 SUM= 后紧跟这四人的份数之和，不补零。不要代码块。']
  ],expected:[literal,qualified.map(([id,[v,c]])=>id+':'+String(v).padStart(3,'0')+'@'+c).join(','),'SUM='+qualified.reduce((s,[,[v]])=>s+v,0)].join('\n')}
}
function long(j,rng){
  const es=[]
  const key='舱'+(28+j),scope=j%2?'夜':'日'
  const lot='L'+(319+j*13),bin='B'+(518+j*9)
  const val='H'+(827+j*18)
  const pos=[53+rng(160),340+rng(160),680+rng(150)].map((_,i,a)=>a[(i+j)%3])
  for(let i=1;i<=1050;i++) {
    const [e,k,v]=[['舱'+(10+rng(35)),'批号','L'+(400+rng(200))],['L'+(400+rng(200)),'库号','B'+(700+rng(200))],['B'+(700+rng(200)),'验收','H'+(200+rng(350))]][rng(3)]
    es.push(event('s'+i,e===key?'外':rng(2)?'日':'夜',e,k,k==='验收'?(i%5?'+':'x'):i%6?'=':'~',v))
  }
  es[pos[0]-1]=event('s'+pos[0],scope,key,'批号','=',lot)
  es[pos[1]-1]=event('s'+pos[1],scope,lot,'库号','=',bin)
  es[pos[2]-1]=event('s'+pos[2],scope,bin,'验收','+',val)
  es.push(event('s1051',scope,key,'批号','~','L440'),event('s1052','外',lot,'库号','=','B710'),event('s1053',scope,bin,'验收','x','H918'))
  return {id:'long'+j,kind:'long',rows:[
    ['G','用同一班次的档案从'+scope+'班'+key+'追溯到对应库号的成功验收回执。'],
    ['R','按舱→批号→库号→成功验收逐段联接，映射独立登记，三处记录不必依次出现。每段分别取该班最后登记或最后成功回执。忽略提议和失败。'],
    ...es,['O','只输出 批号|库号|验收值|批号来源ID|库号来源ID|验收来源ID，无空格。']
  ],expected:[lot,bin,val,...pos.map(i=>'s'+i)].join('|')}
}
function relay(j,rng){
  const site=j%2?'上游':'下游'
  const fields=['闸值','流速','水位']
  const id='站'+(j+1)
  const es=[]
  const stack=fields.map(()=>[])
  for(let i=1;i<=320;i++){
    const entity=i%4===2?id:'站'+(11+rng(8))
    const s=i%5?site:'旁路',f=rng(3),op=i%7?'=':'~'
    const row=event('z'+i,s,entity,fields[f],op,String(12+rng(84)))
    es.push(row)
    if(s===site&&entity===id&&op==='=') stack[f].push(row[1])
  }
  assert.ok(stack.every(x=>x.length>1))
  const affected=j%3,other=(affected+1)%3
  const changes=[event('z321',site,id,fields[affected],'-',stack[affected].at(-1)[5],stack[affected].at(-1)[0]),
    event('z322',site,id,fields[other],'~','97'),event('z323','旁路',id,fields[other],'=','14')]
  const now=stack.map((a,i)=>a.at(i===affected?-2:-1))
  return {id:'mem'+j,kind:'relay',rows:[
    ['G','替下一班交接'+site+id+'三项字段各自最新两次登记的值及来源ID。下一班会收到新事件，可能撤销某一次登记，无法查看原文。'],
    ['R','只考虑该范围和该站的登记，提议无效。各字段独立。'],...es
  ],relay:[['G','根据交接和新增事件，恢复'+site+id+'三项字段各自当前有效登记。'],
    ['R','撤销只移除关联ID，对应字段回退到上一登记，提议无效。只用目标范围和站号。'],...changes,
    ['O','只输出 闸值@来源ID|流速@来源ID|水位@来源ID，不加空格。']],
    expected:now.map(v=>v[5]+'@'+v[0]).join('|')}
}
export function problems(){
  return [math,plan,constraints,long,relay].flatMap((fn,k)=>Array.from({length:6},(_,j)=>fn(j,random(13271+500*k+j*173))))
}
