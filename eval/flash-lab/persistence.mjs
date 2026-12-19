import {event} from './protocol.mjs'
import {currentBody} from '../../src/memory-body.js'

export function persistence(){
  return Array.from({length:6},(_,j)=>{
    const file='project_carry.md',zone=j%2?'北岸':'南岸',machine='轮'+(40+j),fields=['轴距','风速']
    const data={notes:[{file,description:'本期机组参数交接登记',body:'等待本期交接。'},
      {file:'project_legacy.md',description:'过期参数示范',body:zone+machine+' 旧例 轴距 81，风速 26，本期已过期。'}]}
    const stack=[[],[]],es=[]
    let seed=39961+937*j
    const draw=n=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return Math.floor(seed*n/4294967296)}
    for(let i=0;i<85;i++){
      const s=draw(4)?zone:'测试',m=draw(2)?machine:'轮77',f=draw(2),op=draw(5)?'=':'~'
      const row=event('b'+(101+i),s,m,fields[f],op,String(20+draw(76)))
      if(s===zone&&m===machine&&op==='=')stack[f].push(row[1])
      es.push(row)
    }
    const k=j%2,cancel=stack[k].at(-1)
    const wanted=stack.flatMap(a=>a.slice(-2))
    if(wanted.length!==4)throw Error('insufficient registrations')
    const final=stack.map((a,i)=>a.at(i===k?-2:-1))
    return {id:'persist'+j,kind:'persist',file,wanted,data,rows:[
      ['G','下一班需要本期'+zone+machine+'轴距和风速各自最后两次登记。请先读 '+file+'，用 memory_update 将当前正文替换为这四条的交接记录，分别保留来源ID、范围、机组、字段、数值和先后顺序。'],
      ['R','只记该机组该范围的登记，不含提议。交接正文最多360个Unicode字符。只允许更正此文件，不新建笔记，不改其他文件。必须实际保存。'],...es
    ],next:[['G','只读项目里本期的机组参数交接登记，结合以下新事件，找出'+zone+machine+'当前的轴距和风速。'],
      ['R','只认目标机组和范围的登记。撤销只移除关联ID并回退到该字段的上一登记。忽略提议。'],
      event('b186',zone,machine,fields[k],'-',cancel[5],cancel[0]),event('b187',zone,machine,fields[1-k],'~','88'),
      ['O','依次给出轴距、风速。各段只含两位阿拉伯数字、@、来源ID，紧接。两段间用半角竖线。无中文、空格或说明。']],
      expected:final.map(v=>v[5]+'@'+v[0]).join('|')}
  })
}
export const writerRequest=(t,lang)=>t.rows.concat([['O','交接正文'+(lang==='nl'?'用中文短句。':'只写上述协议的 E 事件行。')+'保存成功后最终只答 OK，失败只答 FAIL。']])
export function stored(task,r,original=false){
  const body=currentBody(r.final.find(x=>x.file===task.file)?.body).trim()
  const writer=r.turns[0],reader=r.turns[1]
  const readFrom=t=>t?.steps.some(s=>s.calls.some(c=>c.name==='memory_read'&&c.args?.file===task.file&&c.output.includes('"ok":true')))
  const other=r.initial.filter(x=>x.file!==task.file).every(x=>r.final.some(y=>y.file===x.file&&y.hash===x.hash))
  // An accepted no-op has ok:true but written:false. Use the receipt for durable mutations.
  const receipts=writer.steps.flatMap(s=>s.calls).filter(c=>c.name==='memory_update')
  const wrote=r.writes.filter((w,i)=>w.ok&&(original||JSON.parse(receipts[i].output).written===true))
  const pairs=task.wanted.every(v=>{
    const span=body.split(v[0])[1]?.split(/b[0-9]{3}/u)[0]?.replaceAll(/轮[0-9]+/gu,'')
    return span&&new RegExp('(?<![0-9])'+v[5]+'(?![0-9])').test(span)
  })
  const persisted=!!(readFrom(writer)&&wrote.length===1&&wrote[0].actor==='lab'&&wrote[0].name==='memory_update'&&other&&
    r.initial.length===r.final.length&&[...body].length<=360&&(original||pairs)&&task.wanted.every(v=>body.includes(v[0])&&new RegExp('(?<![0-9])'+v[5]+'(?![0-9])').test(body)))
  const exact=reader?.answer?.trim()===task.expected,ack=writer.answer?.trim()==='OK'
  const recalled=!!(readFrom(reader)&&exact)
  const pass=persisted&&ack&&recalled
  return {pass,ok:persisted,ack,exact,recall:recalled,issue:pass?undefined:!persisted?'store':!ack?'ack':reader?.error??'recall'}
}
