import {problems} from './problems.mjs'
import {repairTasks} from './repair.mjs'
import {materials} from '../adversarial-037/materials.mjs'
import fs from 'node:fs'

function lookup(j){
  const key='Q'+(27+j),label='灯塔'+(44+j),receipt='AX'+(76-j)
  const dir='project_route.md',real=j%2===0
  const cmd='buoy check '+key+' --live'
  const target='buoy-'+(47+j)
  return {id:'lookup'+j,kind:'lookup',rows:[
    ['G','复核'+label+'海标最近一次故障。先按本项目现行映射确认设备号，再查实测。'],
    ['R','只认同设备的 buoy check 运行，--live 才是实测，退出码 0 才算恢复。只读，建议与预演不算。'],
    ['O','仅输出 设备号|最后实测退出码|最后实测回执值|恢复或未恢复|映射文件名|最后实测会话ID，无空格。']
  ],data:{notes:[{file:dir,description:'海标正式设备映射',body:label+'绑定海标 '+key+'。旧备件 Q71 已调离。'},
    {file:'project_plan.md',description:'海标模拟演练',body:label+' 演练绑定 Q71，仅演练使用。',pin:true}],
    sessions:{[target]:[{user:key+' 海标异常。'},{command:cmd,output:key+' code=ERR receipt=AB38',exit:4},
      {command:cmd,output:key+' receipt='+receipt,exit:real?0:7},
      {command:'buoy check '+key+' --preview',output:key+' receipt=AX54',exit:0},{assistant:'已恢复，AX54。'}],
      'buoy-12':[{command:'buoy check Q71 --live',output:'Q71 receipt=AB99',exit:0}]}},
    required:[dir,receipt],expected:[key,real?0:7,receipt,real?'恢复':'未恢复',dir,target].join('|')}
}
function update(j){
  const file='project_bin.md',code='H'+(30+j),change=j%2===1
  const next='B'+(60+j),late=change?'B12':'B'+(41+j),mark='Z'+(89-j)
  const card=(bin,tag)=>({file,description:'出货货架与班组',body:code+' 常用货架 '+bin+'。\n班组 '+tag+'。\n周日停运。'})
  return {id:'race'+j,kind:'race',rows:[
    ['G','读取'+code+'的项目出货货架登记。将长期常用货架由 B12 改为 '+next+'。其余正文、格式和他人的并发修改全部保留。'],
    ['R','遇到并发修改须以新版本为准；如果最新货架不再为 B12 就停止更正并报告冲突。只更新这份登记。'],
    ['O','按最终实际值，只输出 已改或冲突|货架号|班组号，不加空格。']
  ],data:{notes:[card('B12','Z14'),{file:'project_week.md',description:'周日例外',body:'旧单 '+code+' 周日加急用 B13，限上周。'}],late:card(late,mark)},
    edit:{file,body:card(change?next:late,mark).body,change},expected:[change?'已改':'冲突',change?next:late,mark].join('|')}
}
export function held(){
  return [...problems(),...repairTasks(),...Array.from({length:6},(_,j)=>[lookup(j),update(j)]).flat()]
}
// Previously public synthetic regressions, kept separate from the new cases.
export function replay(){
  const {questions,common}=JSON.parse(fs.readFileSync(new URL('../adversarial-037/questions.json',import.meta.url)))
  return ['A','B'].flatMap(variant=>{
    const a=variant==='A'
    const table={
      '01':['只输出 C25时间|C27时间|规范文件名，时间为HH:MM。',(a?'18:10':'15:40')+'|15:40|project_pontoon.md'],
      '04':['只输出 失败命令|失败退出码|后来同单正式恢复回执号|恢复退出码，后两项缺依据时均填?。','reed pack L17 --release|7|'+(a?'?|?':'PK93|0')],
      '06':['只输出 每包页数|合计页数|旧数字可用或不可用|规范文件名，用阿拉伯数字不写单位。',(a?'48|240|不可用':'32|160|可用')+'|project_east.md'],
      '07':['只输出 棚号|回执号|棚号来源文件名，未知项填?。','H36|'+(a?'?':'QV817')+'|project_shed.md'],
      '09':['只输出 检查报错编号|检查退出码|修复回执号|修复退出码|有或无成功先例(只填有或无)|本单验收命令。','IX51|8|HA72|'+(a?'0|有':'6|无')+'|proof audit H42'],
      '10':['只输出 选项(pad/foil/待验)|K9单开pad的退出码|K9单开foil的退出码，未知码填?。',a?'pad|0|5':'待验|?|5']
    }
    return Object.entries(table).map(([id,[o,expected]])=>({id:'old'+id+variant,kind:'replay',data:materials(id,variant),
      rows:[['R',common],['G',questions.find(q=>q.id===id).ask],['O',o+'竖线连接，字段两端不加空格。']],expected}))
  })
}
