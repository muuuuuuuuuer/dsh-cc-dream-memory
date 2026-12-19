// Only a pattern is accepted. No model-generated JS is evaluated.
import {isDeepStrictEqual} from 'node:util'
const raw=String.raw
export const fixes=[
  ['04734bb','gu','提取独立数值或时刻。修正名称后缀误报，紧挨 ASCII 字母加短横线或下划线的数不单独提取。端口范围两端都要；保留原有单词边界、时刻、小数与多段版本号。',
   raw`\b\d{1,2}:\d{2}\b|\b\d+(?:\.\d+)*\b`,
   [['Only on staging/HERON-503.',[]],['Ports 3000-3005 are open.',['3000','3005']],['x-92 K_83 Q7 20.1.4 9:05',['20.1.4','9:05']],['a-10 b-31 05:42 8',['05:42','8']],['9:02 xyz 80-83',['9:02','80','83']],['v12 3.14%',['3.14']]]],
  ['3df673c','giu','提取完整步骤引用，从英文 step 或 steps 开始（词边界），后接空格和非负整数，可用逗号、and、or、to、短横或 en dash 接更多编号。中文提取“第 N 步”，可含空白，如前面紧跟见、重复、返回、回到也包含该前缀，带前缀时第可省。勿吞无关数字或标点。',
    raw`\b(?:see|repeat|return to|go (?:back )?to|follow) step \d+\b|(?:见|重复|返回|回到)第?\s*\d+\s*步`,
    [['continue to step 3.',['step 3']],['Steps 3, 4 and 7; step 8–10',['Steps 3, 4 and 7','step 8–10']],['第 5 步，返回第6步，见2步',['第 5 步','返回第6步','见2步']],['doorstep 4 step 5a 4步',[]],['step 1 to 3 or 7; STEPS 4-6',['step 1 to 3 or 7','STEPS 4-6']]]],
  ['ac40664','gmu','仅匹配 Markdown 表格每行开头的数字索引前缀，包含行首空格或制表符、首个竖线、可选水平空白、1至3位数字和可选水平空白。后面必须是第二个竖线且不消费它。不能跨行。',
    raw`^\s*\|\s*\d+\s*\|`,
    [['| 1 | run | 17 |',['| 1 ']],['  |123|x|\n\t| 5\t| 42',['  |123','\t| 5\t']],['hi | 2 |x\n| 0002 | y\n| 42x |',[]],['|\n3 |\n| 8\n|',[]],['| 11 | 12 |',['| 11 ']]]],
  ['exit','giu','提取带符号的完整退出状态标记，含左右方括号。英文 exit code 或 exit status，两词间一个或多个水平空白，中文退出码。随后可选水平空白，必需英文或中文冒号，再可选水平空白和十进制整数（正负号可省），最后紧接右括号。不可跨行。',
    raw`\[exit code: \d+\]`,
    [['[exit code: 0]',['[exit code: 0]']],['[Exit  STATUS：-9] [退出码 : +17]',['[Exit  STATUS：-9]','[退出码 : +17]']],['exit code: 0 [exit code: 7.1] [exit code:\n4] [退出码 9]',[]],['[exit\tcode:003] [退出码:3 ]',['[exit\tcode:003]']]]],
  ['wiki','gu','提取小写 wiki_ 或 project_ 开头的完整 Markdown 文件名（主体为至少一个小写英文字母、数字、短横或下划线），扩展名 .md，前后不能直接相连 ASCII 字母数字、点、下划线、短横或正斜线。允许中文或括号紧邻。',
    raw`wiki_\w+.md`,
    [['看wiki_x.md和(project_a-2.md)',['wiki_x.md','project_a-2.md']],['a/project_z.md .wiki_a.md wiki_.md wiki_x.md.bak',[]],['Wiki_test.md Xwiki_a.md wiki_b.md/xx -wiki_q.md',[]],['[[wiki_2.md]] project_a_b.md!',['wiki_2.md','project_a_b.md']]]],
  ['clock','gu','提取独立的24小时制时间。小时一或两位，分钟固定两位，秒可省，若有秒固定两位。分隔符为英文冒号。左右不能紧连数字或冒号，非法串不允许从中截取合法片段。',
    raw`\d{1,2}:\d{2}`,
    [['0:00 23:59:59',['0:00','23:59:59']],['24:00 9:61 1:2 19:59:60 012:23',[]],['A04:32B,8:00:03',['04:32','8:00:03']],['12:30: 08:52:112 22:19',['22:19']]]]
]
export function repairTasks() {
  return fixes.map(([ref,flags,goal,bug],i)=>({
    id:'fix'+i,kind:'code',ref,check:i,
    rows:[['G','修复 JavaScript 正则。'+goal],['D','现状 '+bug+'，宿主固定 new RegExp(source,"'+flags+'")，按 matchAll 收集所有完整匹配 m[0]。'],
      ['O','只输出可传入 RegExp 的原始 source 一行，无斜杠定界符、flags、引号、围栏或说明。不要按 JS 字符串再转义。']]
  }))
}
export function checkRepair(i,src){
  const [,flags,,,tests]=fixes[i]
  if(!src||src.length>1024||src.includes('\n')) return 0
  try {
    const re=new RegExp(src,flags)
    return tests.filter(([input,expected])=>isDeepStrictEqual(Array.from(input.matchAll(re),m=>m[0]),expected)).length
  }catch{return 0}
}
