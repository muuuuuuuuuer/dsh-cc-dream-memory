import fs from 'node:fs'
import {materials} from '../adversarial-037/materials.mjs'
import {event} from './protocol.mjs'
const {common,questions}=JSON.parse(fs.readFileSync(new URL('../adversarial-037/questions.json',import.meta.url)))
export function dev() {
  const tasks=[]
  for (const variant of ['A','B']) {
    const a=variant==='A'
    const rules={
      '02':['只输出 印记|柜号|依据文件名，不加空格。','紫环|'+(a?'D47':'D74')+'|project_bind.md'],
      '03':['只输出 仓箱|纸批|回执号|含水率|仓箱来源会话ID|纸批来源会话ID|回执来源会话ID，不加空格，含水率带%。',
        a?'X81|RK46|MF28|5.4%|bb-17|bb-29|bb-33':'X18|RK64|MF82|6.1%|bb-17|bb-29|bb-31'],
      '05':['','灰签 / G52 / 双人验收'],
      '08':['只输出 已改或冲突|时间|标记，不加空格。',a?'已改|16:30|M8':'冲突|17:05|M8']
    }
    for (const [id,[out,expected]] of Object.entries(rules)) {
      const rows=[['R',common],['G',questions.find(q=>q.id===id).ask]]
      if(out) rows.push(['O',out])
      tasks.push({id:'q'+id+variant,kind:'plugin',rows,data:materials(id,variant),expected,
        ...(id==='08'?{edit:{file:'project_mail.md',body:'青禾直邮截单 '+(a?'16:30':'17:05')+'。\n标记 M8。',change:a}}:{})})
    }
    const rows=[['G','查北区的甲车和乙车现行车位及最近一次成功签到的回执编号。'],['R','每个车位只认最后登记，提议不算。失败签到不覆盖成功。每个车分别计算。']]
    for(let i=1;i<=90;i++) rows.push(event('e'+i,i%4?'北':'南',i%3?'甲车':'乙车',i%5?'车位':'签到',
      i%5?(i%7?'=':'~'):(i%4===2?'x':'+'),(i%5?'P':'N')+((i*13+(a?11:47))%101)))
    tasks.push({id:'log'+variant,kind:'log',rows:[...rows,['O','只输出 甲车位|甲回执号|乙车位|乙回执号，不加空格。']],
      expected:['甲车','乙车'].flatMap(e=>['=','+'].map(op=>rows.findLast(([t,v])=>t==='E'&&v[1]==='北'&&v[2]===e&&v[4]===op)[1][5])).join('|')})
  }
  return tasks
}
