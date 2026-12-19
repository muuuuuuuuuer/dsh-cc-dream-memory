// Reconstruct first user messages for the two headline arms. System text is in prompts/B.txt.
export function request(goal,rows){
  if(!Array.isArray(rows)||!rows.length||!goal?.trim())throw Error('goal and nonempty rows required')
  return '任务：'+goal+'\n宿主提供 rows 数组，共 '+rows.length+' 条，顺序与原档一致。只展示前两条作为字段与类型示例，程序运行时能访问完整原档。\n'+JSON.stringify(rows.slice(0,2))+
    '\n输出一段纯 JavaScript 函数体。rows 已绑定，禁止重定义或自行录入原档。没有 Node 或网络 API。只用 ES2020 标准对象，最后 return 任务所需的完整数组。宿主将实际执行程序并把返回值直接交卷。不要说明。'
}
export function direct({goal,rows}){
  const keys=Object.keys(rows[0])
  const records=rows.map((r,i)=>'第'+(i+1)+'条，'+Object.entries(r).map(([k,v])=>k+' 为 '+v).join('，')+'。').join('\n')
  return '任务：'+goal+'\n材料：以下是本次全部记录，仅按给定范围。字段为 '+keys.join('、')+'。\n'+records+'\n交付：只输出一个 JSON 数组，计数及成本是整数，不带围栏或解释。'
}
export function program({goal,rows}){
  return request(goal,rows)
}
