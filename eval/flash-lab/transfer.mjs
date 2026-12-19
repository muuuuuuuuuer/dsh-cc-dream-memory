import {event} from './protocol.mjs'
// Additional measurement, set up after detecting ambiguity in the main response template.
// New stations, values, update positions and record IDs. Identical frozen policies and encoders.
export function transfer(){
  return Array.from({length:8},(_,j)=>{
    const site=j%2?'晨':'晚',name='井'+(27+j),fields=['盐度','压力','温度']
    let seed=742013+j*103
    const rand=n=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return Math.floor(seed*n/4294967296)}
    const rows=[],stacks=fields.map(()=>[])
    for(let i=1;i<=384;i++){
      const f=rand(3),s=rand(5)?site:'备用',e=rand(3)?'井'+(5+rand(15)):name
      const row=event('r'+i,s,e,fields[f],rand(6)?'=':'~',String(100+rand(850)))
      if(e===name&&s===site&&row[1][4]==='=')stacks[f].push(row[1])
      rows.push(row)
    }
    const k=(j*5)%3
    const cancel=stacks[k].at(-1)
    const now=stacks.map((a,i)=>a.at(i===k?-2:-1))
    return {id:'well'+j,kind:'relay',rows:[
      ['G','为接班人交接'+site+'班'+name+'的盐度、压力和温度各自最近两次登记数值和来源ID。接班人可能收到其中一条的撤销，不能回看原档。'],
      ['R','仅目标井和班次的登记有效，提议不算。'],...rows],
      relay:[['G','用交接和新增事件恢复'+site+'班'+name+'目前有效的盐度、压力、温度。'],
        ['R','撤销只移除所指来源并回退到该字段前一次登记。排除提议和其他井或班次。'],
        event('r385',site,name,fields[k],'-',cancel[5],cancel[0]),
        event('r386',site,name,fields[(k+1)%3],'~','911'),
        event('r387','备用',name,fields[k],'=','255'),
        ['O','按盐度、压力、温度顺序输出三段，用半角竖线连接。每段只写三位阿拉伯数字、@和来源ID，三者紧连。不得出现中文、字段名、空格或说明。']],
      expected:now.map(v=>v[5]+'@'+v[0]).join('|')}
  })
}
